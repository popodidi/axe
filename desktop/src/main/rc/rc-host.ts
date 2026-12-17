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
import { nearest, rcEntries, rcError, type RcEntry, type RcRequest, type RcResult, type RcUiCall, type RcUiReply } from "../../shared/rc";
import "../../shared/companion-rc";

/** Who this client is, as `show` names it. */
export type RcClientInfo = { client_id: string; name: string; profile?: string; app_version: string };

export type RcHostDeps = {
  /** The window's renderer, or null when there is no window to drive. */
  ui: (call: RcUiCall) => Promise<RcUiReply> | null;
  info: () => RcClientInfo;
};

const err = (status: number, code: string, message: string, hint?: string): RcResult => ({ ok: false, error: rcError(status, code, message, hint) });

export class RcHost {
  private readonly entries: Map<string, RcEntry>;
  private readonly checks = new Map<string, ValidateFunction>();
  readonly schemaRev: string;
  /** Bumped on every applied change (`set`'s `rev`). */
  private rev = 0;

  constructor(
    private readonly deps: RcHostDeps,
    entries: RcEntry[] = rcEntries(),
  ) {
    this.entries = new Map(entries.map((e) => [e.name, e]));
    const ajv = new Ajv({ allErrors: false, strict: true });
    for (const e of entries) this.checks.set(e.name, ajv.compile(e.schema));
    this.schemaRev = createHash("sha256").update(JSON.stringify(entries)).digest("hex").slice(0, 12);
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

  private unknown(name: string, action: boolean): RcResult {
    const names = [...this.entries.values()].filter((e) => !!e.action === action).map((e) => e.name);
    return err(404, "rc_unknown", `no ${action ? "action" : "path"} ${name}`, `nearest: ${nearest(name, names).join(", ")}`);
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
    this.rev += 1;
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
