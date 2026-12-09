// The Tunnels model: tunnels (crates/axe-core/src/tunnel.rs) as
// `GET /api/tunnels` and `GET /api/tunnels/<id>` return them, for the
// Tunnels view and the bot page's section. Read-only.
import type { Tunnel, TunnelAccess, TunnelRequest } from "./api";
import { span } from "./services";
import { formatBytes } from "./store";

// A tunnel with its address, its service (its name, for a service's
// tunnel) and its use over the last day (server.rs `TunnelView`).
export type TunnelView = Tunnel & { url: string; service?: string; access?: TunnelAccess };

// One tunnel with its recent access log, oldest first (server.rs
// `GET /api/tunnels/<id>`; its events are not shown).
export type TunnelDetail = TunnelView & { requests: TunnelRequest[] };

// What the section shows: the server's open tunnels, or `off` when the
// server has tunnels turned off (every tunnel route answers 404). `at`: when
// the rows loaded (epoch ms).
export type TunnelsState = { rows: TunnelView[] | null; off: boolean; error: string; at: number };

export const isOff = (e: unknown) => (e as { status?: number })?.status === 404;

const epoch = (at?: string | null) => {
  const t = at ? Date.parse(at) : NaN;
  return Number.isFinite(t) ? Math.floor(t / 1000) : null;
};

// Open tunnels of `owner` (`bot:<name>`), or every open one, by name; `q`
// (lowercase) keeps those whose name, id, owner, target or service has it.
export function openTunnels(rows: TunnelView[], owner?: string, q = ""): TunnelView[] {
  return rows
    .filter(
      (t) =>
        t.state === "open" &&
        (!owner || t.owner === owner) &&
        `${t.name || ""} ${t.id} ${t.owner} ${ownerText(t.owner)} ${t.target} ${t.service || ""}`
          .toLowerCase()
          .includes(q),
    )
    .sort((a, b) => label(a).localeCompare(label(b)));
}

export const label = (t: TunnelView) => t.name || t.id;

// A service tunnel's service name: names are unique on the server (a server
// from before sends `<bot>/<service>`).
export const serviceName = (t: Pick<TunnelView, "service">): string =>
  t.service?.split("/").pop() || "";

// `bot ops`, `task #12`: who a tunnel belongs to.
export function ownerText(owner: string): string {
  if (owner.startsWith("bot:")) return `bot ${owner.slice(4)}`;
  if (owner.startsWith("task:")) return `task #${owner.slice(5)}`;
  return owner;
}

// The target without its scheme: `127.0.0.1:5173`.
export const targetText = (t: TunnelView) => t.target.replace(/^https?:\/\//, "");

// When it closes: a service's tunnel lives with its service (the server
// renews it); any other closes at its expiry. `now` is epoch seconds.
export function expiryText(t: TunnelView, now: number): string {
  if (t.service) return "with service";
  const exp = epoch(t.expires_at);
  if (exp === null) return "—";
  return exp > now ? `in ${span(exp - now)}` : "expired";
}

// The last day's use: `3 requests · last 5m ago`, or `No requests today`.
export function accessText(t: TunnelView, now: number): string {
  const a = t.access;
  if (!a || !a.requests) return "No requests today";
  const last = epoch(a.last_at);
  const n = `${a.requests} request${a.requests === 1 ? "" : "s"}`;
  return last === null ? n : `${n} · last ${span(now - last)} ago`;
}

// Bytes over its life: `1.2 MiB out · 3.4 KiB in`.
export const bytesText = (t: TunnelView) =>
  `${formatBytes(t.bytes_out)} out · ${formatBytes(t.bytes_in)} in`;

// The tunnel's address without its scheme: `t-k3x9q2m7pa.axe.lan`.
export const hostText = (t: TunnelView) => t.url.replace(/^https?:\/\//, "").replace(/\/$/, "");

// One access log line's request: `GET /app.js`, `WS /?token=…` for a
// WebSocket (the path has no query).
export const requestText = (r: TunnelRequest) => `${r.websocket ? "WS" : r.method} ${r.path}`;

// Its duration: `85 ms`, `2.4 s`, `3m` (a WebSocket's whole life).
export function durationText(ms: number): string {
  if (ms < 1000) return `${ms} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  return span(Math.round(ms / 1000));
}
