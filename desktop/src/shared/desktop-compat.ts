/**
 * Which Axe a server works with, and what Desktop says when it does not
 * (docs/user/guides/desktop.md §6).
 *
 * A release server publishes `desktop_compat` on `GET /api/version`
 * (`crates/axe-core/src/version.rs` `desktop_compat`): the half-open range
 * `[min, max)` of Axe versions it works with. A `sha-<commit>` build and
 * servers before it omit it: unbounded. Axe connects to a server only
 * inside the range (and the protocol overlap, `protocol.ts` `compat`), and
 * installs only updates inside the active profile's range.
 *
 * Axe Edge follows `main`, not releases: it skips the range, and against a
 * release (stable) server it connects only when the server speaks exactly
 * its protocol ([`NODE_PROTOCOL`]); otherwise the server belongs to Axe.
 */
import { DESKTOP_MIN_SERVER_PROTOCOL, DESKTOP_PROTOCOL, NODE_PROTOCOL, compat } from "@axe-os/client-core";
import { compareVersions } from "./semver";

/** Opens (launches) Axe from Axe Edge (`main/index.ts` `takeLink`). */
export const OPEN_STABLE = "axe-desktop://open";
/** Where Axe is downloaded: the newest release. */
export const DOWNLOAD_STABLE = "https://github.com/popodidi/axe/releases/latest";
/** How to update a server (docs/user/getting-started/install.md). */
export const UPGRADE_GUIDE = "https://github.com/popodidi/axe/blob/main/docs/user/getting-started/install.md#keeping-axe-and-its-skill-current";

/** `desktop_compat` as the server sends it. */
export type DesktopRange = { min: string; max: string; recommended: string };

/** Which app is running: Axe (`stable`, releases) or Axe Edge (`edge`, `main`). */
export type AppKind = "stable" | "edge";

/** What the bridge and the probe check a server against. `version`: this
 * app's version, null in a development run (no range check). */
export type AppGate = { kind: AppKind; version: string | null };

/** `desktop_compat` when it is well formed, else null (unbounded). */
export function rangeOf(v: unknown): DesktopRange | null {
  if (!v || typeof v !== "object") return null;
  const r = v as Record<string, unknown>;
  return typeof r.min === "string" && typeof r.max === "string" && typeof r.recommended === "string" ? { min: r.min, max: r.max, recommended: r.recommended } : null;
}

/** Whether `version` lies in `[min, max)`; no range holds every version. */
export const inRange = (version: string, range: DesktopRange | null) =>
  !range || (compareVersions(version, range.min) >= 0 && compareVersions(version, range.max) < 0);

export type RangeFit = "in_range" | "app_too_old" | "server_too_old";

export function rangeFit(version: string, range: DesktopRange | null): RangeFit {
  if (!range) return "in_range";
  if (compareVersions(version, range.min) < 0) return "app_too_old";
  if (compareVersions(version, range.max) >= 0) return "server_too_old";
  return "in_range";
}

/** A release build (`v<tag>`): what Axe Edge treats as a stable server. */
export const isStableBuild = (artifact: string | undefined | null) => !!artifact && /^v\d/.test(artifact);

export type ServerFacts = {
  version: string;
  protocol?: number;
  min_protocol?: number;
  /** The same for a node; absent from a server before it has its own. */
  min_node_protocol?: number;
  build?: { artifact?: string } | null;
  desktop_compat?: unknown;
};

/** Why Desktop does not connect to a server, in the words it shows. */
export type Refusal = { status: "client_too_old" | "server_too_old" | "use_stable"; title: string; detail: string };

export const appTooOld = (host: string, need: string, have: string): Refusal => ({
  status: "client_too_old",
  title: refusalTitle("client_too_old", host),
  detail: `${host} requires Axe ${need} or newer (you have ${have}).`,
});

export const serverTooOld = (host: string, have: string, upTo: string): Refusal => ({
  status: "server_too_old",
  title: refusalTitle("server_too_old", host),
  detail: `Axe ${have} is newer than ${host} supports (up to ${upTo}). Update the server or switch profiles.`,
});

export const edgeRefusal = (host: string, version: string, protocol: number): Refusal => ({
  status: "use_stable",
  title: refusalTitle("use_stable", host),
  detail: `${host} runs stable ${version} (protocol ${protocol}); Axe Edge speaks protocol ${NODE_PROTOCOL}. Open this server in Axe, or upgrade ${host} to edge.`,
});

/** The title for a refused connection's status (the detail carries the numbers). */
export function refusalTitle(status: Refusal["status"], host: string): string {
  if (status === "client_too_old") return `Update Axe to connect to ${host}`;
  if (status === "server_too_old") return `Update server ${host} to connect`;
  return `Use Axe (stable) for ${host}`;
}

/**
 * Whether this app connects to the server: the protocol overlap first,
 * then Axe Edge's exact protocol against a stable server, then Axe's
 * `desktop_compat` range. Null: connect.
 */
export function refusal(server: ServerFacts, host: string, app: AppGate | null): Refusal | null {
  const protocol = server.protocol ?? 0;
  const c = compat(server);
  if (!c.ok && c.reason === "client_too_old")
    return { status: "client_too_old", title: refusalTitle("client_too_old", host), detail: `${host} requires protocol ${c.need} or newer (Axe speaks ${DESKTOP_PROTOCOL}).` };
  if (!c.ok)
    return {
      status: "server_too_old",
      title: refusalTitle("server_too_old", host),
      detail: `${host} runs ${server.version}, protocol ${c.have}; Axe needs ${DESKTOP_MIN_SERVER_PROTOCOL} or newer. Update the server or switch profiles.`,
    };
  if (!app) return null;
  if (app.kind === "edge") return isStableBuild(server.build?.artifact) && protocol !== NODE_PROTOCOL ? edgeRefusal(host, server.version, protocol) : null;
  const range = rangeOf(server.desktop_compat);
  if (!app.version || !range) return null;
  const fit = rangeFit(app.version, range);
  if (fit === "app_too_old") return appTooOld(host, range.min, app.version);
  if (fit === "server_too_old") return serverTooOld(host, app.version, range.max);
  return null;
}
