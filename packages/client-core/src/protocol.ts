/**
 * Protocol levels and the version handshake (wire contract: `GET /api/version`
 * returns `protocol`, `min_protocol` and `capabilities[]`). Compatibility is
 * an overlap of levels, never a binary version match: a compatible server
 * with fewer capabilities degrades the features that need them.
 */
/** The level of the HTTP and chat WebSocket API the clients speak. */
export const CLIENT_PROTOCOL = 2;
/** The protocol level of the bundled `axe` (crates/axe-core/src/version.rs
 * `PROTOCOL`; protocol.test.ts pins them): the local node speaks it, so a
 * server whose `min_node_protocol` is above it pauses the node (HTTP 426) until
 * Desktop updates. The node never replaces its own binary inside the app
 * (crates/axe-node/src/self_upgrade.rs `desktop_managed`). */
export const NODE_PROTOCOL = 6;
/** The oldest server protocol the clients talk to. */
export const MIN_SERVER_PROTOCOL = 2;
export const PROTOCOL_HEADER = "x-axe-protocol";

export const CAP = {
  chatWs: "chat_ws_user",
  /** Opt-in multiplexed `topics_changed` frames on `/api/chat/ws?topics=1`. */
  topics: "chat_ws_topics",
  /** `&node_samples=1` beside `topics=1`: CPU and memory samples come on their
   * own topic `node_samples`, and `node` only on a change to the node list. */
  nodeSamples: "node_samples_topic",
  threads: "chat_threads",
  press: "chat_press",
  voiceWebm: "chat_voice_webm",
  clientVersion: "client_version",
  /** Remote control: `?rc=1` on the chat socket, the `rc_*` frames. */
  rc: "rc",
  /** Server-side `kind` filter on `GET /api/chats?kind=direct|thread`. */
  chatKindFilter: "chat_kind_filter",
  /** Find in one chat's messages: `GET /api/chats/{id}/find`. */
  chatFind: "chat_find",
  /** Owner's grouped Inbox (`GET /api/inbox`, `POST /api/inbox/read`, topic `inbox`). */
  inbox: "inbox",
  /** Incremental socket catch-up: `boot_id`, per-topic `topic_seqs`, and `?max_missed=`. */
  sync: "chat_ws_sync",
} as const;

export type Compat =
  | { ok: true }
  | { ok: false; reason: "client_too_old"; need: number }
  | { ok: false; reason: "server_too_old"; have: number };

export function compat(server: { protocol?: number; min_protocol?: number }): Compat {
  const protocol = server.protocol ?? 0;
  const min = server.min_protocol ?? 0;
  if (CLIENT_PROTOCOL < min) return { ok: false, reason: "client_too_old", need: min };
  if (protocol < MIN_SERVER_PROTOCOL) return { ok: false, reason: "server_too_old", have: protocol };
  return { ok: true };
}

/** `max_blob_bytes`, else the `max_blob_bytes:<n>` capability. */
export function maxBlobBytes(v: { max_blob_bytes?: number; capabilities?: string[] }): number | null {
  if (typeof v.max_blob_bytes === "number" && v.max_blob_bytes > 0) return v.max_blob_bytes;
  for (const c of v.capabilities ?? []) {
    const m = /^max_blob_bytes:(\d+)$/.exec(c);
    if (m) return Number(m[1]);
  }
  return null;
}

/** A half-open semver compatibility range `[min, max)` from `/api/version` (`desktop_compat` or `mobile_compat`). */
export type CompatRange = { min: string; max: string; recommended: string };

/** Compares two dotted numeric versions (`0.18.0` vs `0.20.1`). Ignores any `-pre`/`+meta` suffix. */
export function compareSemver(a: string, b: string): number {
  const pa = a.replace(/^v/, "").split(/[-+]/)[0]!.split(".").map((n) => Number(n) || 0);
  const pb = b.replace(/^v/, "").split(/[-+]/)[0]!.split(".").map((n) => Number(n) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return 0;
}

/** Parses `desktop_compat` or `mobile_compat` when well formed, else null (unbounded). */
export function compatRangeOf(v: unknown): CompatRange | null {
  if (!v || typeof v !== "object") return null;
  const r = v as Record<string, unknown>;
  return typeof r.min === "string" && typeof r.max === "string" && typeof r.recommended === "string"
    ? { min: r.min, max: r.max, recommended: r.recommended }
    : null;
}

export type CompatFit = "in_range" | "app_too_old" | "server_too_old";

/** Whether `version` lies in `[min, max)`; no range holds every version. */
export function compatRangeFit(version: string, range: CompatRange | null): CompatFit {
  if (!range || !/^\d+\.\d+\.\d+/.test(version.replace(/^v/, ""))) return "in_range";
  if (compareSemver(version, range.min) < 0) return "app_too_old";
  if (compareSemver(version, range.max) >= 0) return "server_too_old";
  return "in_range";
}

/** Checks a server's `mobile_compat` range against `appVersion`; null means compatible (or older server without the field). */
export function mobileCompatRefusal(
  ver: { mobile_compat?: unknown },
  host: string,
  appVersion: string | null | undefined,
): { status: "client_too_old" | "server_too_old"; detail: string } | null {
  if (!appVersion) return null;
  const range = compatRangeOf(ver.mobile_compat);
  if (!range) return null;
  const fit = compatRangeFit(appVersion, range);
  if (fit === "app_too_old") {
    return {
      status: "client_too_old",
      detail: `${host} requires Axe ${range.min} or newer (you have ${appVersion}). Update the app.`,
    };
  }
  if (fit === "server_too_old") {
    return {
      status: "server_too_old",
      detail: `Axe ${appVersion} is newer than ${host} supports (up to ${range.max}). Update the server.`,
    };
  }
  return null;
}
