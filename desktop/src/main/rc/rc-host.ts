/**
 * RcHost: Desktop as the rc server for its own UI (shared/rc.ts). The axe
 * server relays each `axe rc` call here as an `rc_req` with the caller it
 * verified; RcHost answers it, and the server passes the answer back.
 *
 * - The manifest is every `defineRc()` entry; `schema_rev` is its hash.
 * - Every body is validated against the entry's JSON Schema (Ajv) before
 *   the renderer sees it; an unknown path or action is `rc_unknown` with the
 *   nearest names, a value the schema refuses is `rc_invalid`.
 * - Only the owner's own calls are applied. A bot's or task's is
 *   `rc_denied`: per-run leases and the owner's consent come later, and
 *   until then nothing but the owner reads or changes the window.
 * - The renderer applies a change with the same store actions as a click
 *   (renderer/rc-ui.ts); with no window, `rc_unavailable`.
 */
import { createHash } from "node:crypto";
import Ajv, { type ValidateFunction } from "ajv";
import {
  nearest,
  RC_WATCH_COALESCE_MS,
  rcEntries,
  rcError,
  type RcEntry,
  type RcError,
  type RcRequest,
  type RcResult,
  type RcUiCall,
  type RcUiReply,
  type RcWatchEvent,
  type RcWatchRequest,
} from "../../shared/rc";
import "../../shared/companion-rc";

/** Who this client is, as `show` names it. */
export type RcClientInfo = { client_id: string; name: string; profile?: string; app_version: string };

export type RcTimers = {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(h: unknown): void;
};

const realTimers: RcTimers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

export type RcHostDeps = {
  /** The window's renderer, or null when there is no window to drive. */
  ui: (call: RcUiCall) => Promise<RcUiReply> | null;
  info: () => RcClientInfo;
  timers?: RcTimers;
  coalesceMs?: number;
};

type WatchEntry = {
  sid: number;
  paths: Set<string>;
  emit: (ev: RcWatchEvent) => void;
  ready: boolean;
  pending: Record<string, unknown>;
  pendingRev: number;
  timer: unknown;
};

const err = (status: number, code: string, message: string, hint?: string): RcResult => ({ ok: false, error: rcError(status, code, message, hint) });

export class RcHost {
  private readonly entries: Map<string, RcEntry>;
  private readonly checks = new Map<string, ValidateFunction>();
  private readonly timers: RcTimers;
  private readonly coalesceMs: number;
  readonly schemaRev: string;
  /** Bumped on every state change (remote `set` or local UI change). */
  private rev = 0;
  /** Last observed values of declared state paths, for diffing and avoiding double bumps. */
  private lastState: Record<string, unknown> = {};
  /** Active watch subscriptions keyed by server-assigned `sid`. */
  private watches = new Map<number, WatchEntry>();

  constructor(
    private readonly deps: RcHostDeps,
    entries: RcEntry[] = rcEntries(),
  ) {
    this.entries = new Map(entries.map((e) => [e.name, e]));
    this.timers = deps.timers ?? realTimers;
    this.coalesceMs = deps.coalesceMs ?? RC_WATCH_COALESCE_MS;
    const ajv = new Ajv({ allErrors: false, strict: true });
    for (const e of entries) this.checks.set(e.name, ajv.compile(e.schema));
    this.schemaRev = createHash("sha256").update(JSON.stringify(entries)).digest("hex").slice(0, 12);
  }

  /** Number of active watch streams (for tests and lifecycle checks). */
  get watchCount(): number {
    return this.watches.size;
  }

  /** The manifest as `show` returns it. */
  manifest(paths?: string[]): RcEntry[] {
    const all = [...this.entries.values()];
    if (!paths?.length) return all;
    return all.filter((e) => paths.some((p) => e.name === p || e.name.startsWith(`${p}.`)));
  }

  /** Answers one relayed request. Never throws. */
  async handle(req: RcRequest): Promise<RcResult> {
    try {
      if (req.actor?.kind !== "owner") {
        return err(403, "rc_denied", `${req.actor?.principal ?? "this caller"} may not drive this window`, "only the owner's own calls are applied in this version");
      }
      switch (req.verb) {
        case "show":
          return await this.show(req.body);
        case "set":
          return await this.set(req.body);
        case "do":
          return await this.act(req.path ?? "", req.body);
        default:
          return err(400, "rc_unknown", `unknown verb ${String(req.verb)}`, "show, set or do");
      }
    } catch (e) {
      return err(400, "rc_error", e instanceof Error ? e.message : "failed");
    }
  }

  /** Starts a watch stream (`rc_watch`): checks owner-only access, filters
   * requested paths, sends an initial `snapshot` (or `error`), then emits
   * revisioned `patch` events coalesced at `coalesceMs` (50 ms). */
  async watch(req: RcWatchRequest, emit: (ev: RcWatchEvent) => void): Promise<void> {
    try {
      if (req.actor?.kind !== "owner") {
        emit({
          type: "error",
          error: rcError(403, "rc_denied", `${req.actor?.principal ?? "this caller"} may not watch this window`, "only the owner's own calls are applied in this version"),
        });
        return;
      }
      const requested = req.paths.length ? req.paths : undefined;
      const entries = this.manifest(requested).filter((e) => !e.action);
      if (requested && !entries.length) {
        emit({ type: "error", error: this.unknownError(requested[0], false) });
        return;
      }
      const watchPaths = entries.map((e) => e.name);
      // Replace any stale watcher on the same sid before awaiting UI.
      this.unwatch(req.sid);
      const entry: WatchEntry = {
        sid: req.sid,
        paths: new Set(watchPaths),
        emit,
        ready: false,
        pending: {},
        pendingRev: this.rev,
        timer: null,
      };
      this.watches.set(req.sid, entry);
      const state = watchPaths.length ? await this.ui({ op: "read", paths: watchPaths }) : { ok: true as const, value: {} };
      // If unwatched or reset while waiting for the window, drop silently.
      if (this.watches.get(req.sid) !== entry) return;
      if (!state.ok) {
        this.watches.delete(req.sid);
        emit({ type: "error", error: state.error });
        return;
      }
      const snapshot = (state.value && typeof state.value === "object" ? state.value : {}) as Record<string, unknown>;
      Object.assign(this.lastState, snapshot);
      entry.ready = true;
      emit({ type: "snapshot", rev: this.rev, state: snapshot });
    } catch (e) {
      this.unwatch(req.sid);
      emit({ type: "error", error: rcError(400, "rc_error", e instanceof Error ? e.message : "failed") });
    }
  }

  /** Stops one watch stream (`rc_unwatch`) and clears its coalesce timer. */
  unwatch(sid: number): void {
    const w = this.watches.get(sid);
    if (!w) return;
    if (w.timer !== null) this.timers.clearTimeout(w.timer);
    this.watches.delete(sid);
  }

  /** Stops every watch stream (disconnect, reconnect, or profile switch). */
  unwatchAll(): void {
    for (const w of this.watches.values()) {
      if (w.timer !== null) this.timers.clearTimeout(w.timer);
    }
    this.watches.clear();
  }

  /** Records a state change from the window (local UI or `rc set`),
   * bumping `rev` once per effective change and scheduling coalesced patches
   * for matching watchers. */
  notify(patch: Record<string, unknown>): void {
    const changed: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(patch)) {
      const e = this.entries.get(k);
      if (!e || e.action) continue;
      if (k in this.lastState && Object.is(this.lastState[k], v)) continue;
      this.lastState[k] = v;
      changed[k] = v;
    }
    const keys = Object.keys(changed);
    if (!keys.length) return;
    this.rev += 1;
    for (const w of this.watches.values()) {
      if (!w.ready) continue;
      let matched = false;
      for (const k of keys) {
        if (w.paths.has(k)) {
          w.pending[k] = changed[k];
          matched = true;
        }
      }
      if (!matched) continue;
      w.pendingRev = this.rev;
      if (w.timer === null) {
        w.timer = this.timers.setTimeout(() => this.flush(w), this.coalesceMs);
      }
    }
  }

  private flush(w: WatchEntry): void {
    w.timer = null;
    if (this.watches.get(w.sid) !== w) return;
    const patch = w.pending;
    w.pending = {};
    if (!Object.keys(patch).length) return;
    w.emit({ type: "patch", rev: w.pendingRev, patch });
  }

  private unknownError(name: string, action: boolean): RcError {
    const names = [...this.entries.values()].filter((e) => !!e.action === action).map((e) => e.name);
    return rcError(404, "rc_unknown", `no ${action ? "action" : "path"} ${name}`, `nearest: ${nearest(name, names).join(", ")}`);
  }

  private unknown(name: string, action: boolean): RcResult {
    return { ok: false, error: this.unknownError(name, action) };
  }

  private invalid(name: string, value: unknown): RcResult | null {
    const check = this.checks.get(name);
    if (!check || check(value)) return null;
    const e = check.errors?.[0];
    const where = `${name}${e?.instancePath ?? ""}`;
    const allowed = e?.keyword === "enum" ? ` (${(e.params as { allowedValues: unknown[] }).allowedValues.join(", ")})` : "";
    return err(400, "rc_invalid", `${where}: ${e?.message ?? "invalid"}${allowed}`);
  }

  private async ui(call: RcUiCall): Promise<RcUiReply> {
    const pending = this.deps.ui(call);
    if (!pending) return { ok: false, error: rcError(409, "rc_unavailable", "Axe Desktop has no window open", "open the window, then retry") };
    return pending;
  }

  private async show(body: unknown): Promise<RcResult> {
    const raw = (body as { paths?: unknown } | null)?.paths;
    const paths = Array.isArray(raw) ? raw.filter((p): p is string => typeof p === "string") : undefined;
    const entries = this.manifest(paths);
    if (paths?.length && !entries.length) return this.unknown(paths[0], false);
    const readable = entries.filter((e) => !e.action).map((e) => e.name);
    const state = readable.length ? await this.ui({ op: "read", paths: readable }) : { ok: true as const, value: {} };
    if (!state.ok) return { ok: false, error: state.error };
    if (state.value && typeof state.value === "object") {
      Object.assign(this.lastState, state.value as Record<string, unknown>);
    }
    return { ok: true, body: { client: this.deps.info(), schema_rev: this.schemaRev, rev: this.rev, manifest: entries, state: state.value } };
  }

  private async set(body: unknown): Promise<RcResult> {
    if (typeof body !== "object" || body === null || Array.isArray(body) || !Object.keys(body).length) {
      return err(400, "rc_invalid", "set takes an object of path -> value");
    }
    const patch = body as Record<string, unknown>;
    for (const [name, value] of Object.entries(patch)) {
      const e = this.entries.get(name);
      if (!e || e.action) return this.unknown(name, false);
      if (e.kind === "read") return err(403, "rc_denied", `${name} is read-only`);
      const bad = this.invalid(name, value);
      if (bad) return bad;
    }
    const r = await this.ui({ op: "apply", patch });
    if (!r.ok) return { ok: false, error: r.error };
    if (r.value && typeof r.value === "object") {
      this.notify(r.value as Record<string, unknown>);
    }
    return { ok: true, body: { state: r.value, rev: this.rev } };
  }

  private async act(name: string, body: unknown): Promise<RcResult> {
    const e = this.entries.get(name);
    if (!e?.action) return this.unknown(name, true);
    const args = body ?? {};
    const bad = this.invalid(name, args);
    if (bad) return bad;
    const r = await this.ui({ op: "act", name, args: args as Record<string, unknown> });
    if (!r.ok) return { ok: false, error: r.error };
    return { ok: true, body: r.value ?? {} };
  }
}
