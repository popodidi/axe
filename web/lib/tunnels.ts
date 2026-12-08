// The Tunnels section model: tunnels (crates/axe-core/src/tunnel.rs) as
// `GET /api/tunnels` returns them, for the bot and node pages. Read-only.
import type { Tunnel, TunnelAccess } from "./api";
import { span } from "./services";
import { formatBytes } from "./store";

// A tunnel with its address, its service (`<bot>/<service>`, for a
// service's tunnel) and its use over the last day (server.rs `TunnelView`).
export type TunnelView = Tunnel & { url: string; service?: string; access?: TunnelAccess };

// What the section shows: the server's open tunnels, or `off` when the
// server has tunnels turned off (every tunnel route answers 404). `at`: when
// the rows loaded (epoch ms).
export type TunnelsState = { rows: TunnelView[] | null; off: boolean; error: string; at: number };

export const isOff = (e: unknown) => (e as { status?: number })?.status === 404;

const epoch = (at?: string | null) => {
  const t = at ? Date.parse(at) : NaN;
  return Number.isFinite(t) ? Math.floor(t / 1000) : null;
};

// Open tunnels of `owner` (`bot:<name>`), or every open one, by name.
export function openTunnels(rows: TunnelView[], owner?: string): TunnelView[] {
  return rows
    .filter((t) => t.state === "open" && (!owner || t.owner === owner))
    .sort((a, b) => label(a).localeCompare(label(b)));
}

export const label = (t: TunnelView) => t.name || t.id;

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
