/**
 * Remote control (`axe rc`): Desktop is the rc server for its own UI. Each
 * feature declares what it exposes with `defineRc()`, next to the state it
 * exposes; `RcHost` (main/rc/rc-host.ts) builds the manifest from them,
 * validates every request against their JSON Schemas (Ajv) and has the
 * renderer apply it through the same store actions as a click.
 *
 * The axe server only relays (capability `rc`; wire frames `rc_hello`,
 * `rc_req`, `rc_res` on the chat WebSocket with `?rc=1`): it never reads a
 * manifest or a body. A path or action is never repurposed: a breaking
 * change gets a new name.
 */

/** A JSON Schema (2020-12), the subset Ajv validates here. */
export type JsonSchema = Record<string, unknown>;

export type RcKind = "read" | "write" | "destructive";
/** `view`: what the window shows; `settings`: a saved preference;
 * `data`: the server's data (never in this version). */
export type RcScope = "view" | "settings" | "data";

export type RcEntry = {
  /** `companion.form`; an action's is its verb (`search.open`). */
  name: string;
  /** An action (`axe rc do`) rather than a state path. */
  action?: boolean;
  kind: RcKind;
  scope: RcScope;
  /** Owner-only to read. */
  private?: boolean;
  summary: string;
  /** A path's value, or an action's arguments (an object). */
  schema: JsonSchema;
};

/** The caller the server verified, as `rc_req` carries it. */
export type RcActor = { principal: string; kind: "owner" | "bot" | "task" | "other"; run?: number | null };

export type RcVerb = "show" | "set" | "do";
export type RcRequest = { rid: number; actor: RcActor; verb: RcVerb; path?: string; body: unknown };
export type RcWatchRequest = { sid: number; actor: RcActor; paths: string[] };
export type RcUnwatch = { sid: number };
export type RcWatchEvent =
  | { type: "snapshot"; rev: number; state: Record<string, unknown> }
  | { type: "patch"; rev: number; patch: Record<string, unknown> }
  | { type: "error"; error: RcError };

/** A refusal: `status` 4xx, `code` an `rc_` name, a `hint` to act on. */
export type RcError = { status: number; code: string; message: string; hint?: string };
export type RcResult = { ok: true; body: unknown } | { ok: false; error: RcError };

/** What the renderer is asked to do: read paths, apply a validated patch,
 * or run a validated action. */
export type RcUiCall =
  | { op: "read"; paths: string[] }
  | { op: "apply"; patch: Record<string, unknown> }
  | { op: "act"; name: string; args: Record<string, unknown> };
export type RcUiReply = { ok: true; value: unknown } | { ok: false; error: RcError };

/** The rc envelope level Desktop speaks (`rc_hello`'s `rc`). */
export const RC_LEVEL = 1;
/** How long the renderer has to apply a request (the server waits 5 s). */
export const RC_UI_TIMEOUT_MS = 4000;
/** Watch patch coalescing window in ms. */
export const RC_WATCH_COALESCE_MS = 50;

const registry = new Map<string, RcEntry>();

/** Declares one path or action. A name is declared once. */
export function defineRc(entry: RcEntry): RcEntry {
  if (registry.has(entry.name)) throw new Error(`rc: ${entry.name} is declared twice`);
  if (!/^[a-z][a-z0-9]*(\.[a-z][a-zA-Z0-9]*)+$/.test(entry.name)) throw new Error(`rc: bad name ${entry.name}`);
  registry.set(entry.name, entry);
  return entry;
}

/** Every declared entry, by name. */
export function rcEntries(): RcEntry[] {
  return [...registry.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export const rcError = (status: number, code: string, message: string, hint?: string): RcError => (hint ? { status, code, message, hint } : { status, code, message });

/** The declared names closest to `name`, for an `rc_unknown` hint. */
export function nearest(name: string, names: string[], n = 3): string[] {
  const d = (a: string, b: string) => {
    const row = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i++) {
      let prev = row[0];
      row[0] = i;
      for (let j = 1; j <= b.length; j++) {
        const cur = row[j];
        row[j] = Math.min(row[j] + 1, row[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
        prev = cur;
      }
    }
    return row[b.length];
  };
  return [...names].sort((a, b) => d(name, a) - d(name, b) || a.localeCompare(b)).slice(0, n);
}
