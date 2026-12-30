/**
 * Desktop updates as the renderer and the menu bar see them
 * (axe-desktop-app.md §3.7). `UpdateService` (src/main/updater/) owns the
 * state; nothing here carries a URL the renderer could open: "Download DMG"
 * and "Restart to install" are calls into Main.
 */
import type { DesktopRange, RangeFit } from "./desktop-compat";
import type { UpdateChannel } from "./profiles";

/**
 * - `unsigned`: checks and prompts; the user downloads the `.dmg`. Never
 *   installs in place (Squirrel.Mac needs a signed app).
 * - `signed`: checks, downloads in the background with `electron-updater`
 *   and installs on "Restart to install" (or on quit).
 * - `off`: not a packaged build (development); nothing is checked.
 */
export type UpdateMode = "unsigned" | "signed" | "off";

/**
 * - `idle`: not checked yet.
 * - `checking`: a check is running.
 * - `up_to_date`: nothing newer on the channel inside the active server's
 *   range (`capped` names a newer one that waits for the server).
 * - `available`: unsigned, a newer release: "Download DMG".
 * - `downloading`: signed, the update downloads in the background.
 * - `failed`: signed, the download failed (`failure`): "Retry", which is a
 *   check (`checkUpdates`); Axe also tries again by itself.
 * - `ready`: signed, downloaded: "Restart to install".
 * - `held`: a newer version whose database schema is older than this
 *   Mac's data: not offered.
 * - `moved`: Axe, for someone who chose Edge: nothing newer on releases,
 *   and edge builds now ship as Axe Edge (`release` is Axe Edge's newest
 *   build; "Download Axe Edge" opens its `.dmg`).
 * - `error`: the check failed (offline, GitHub's rate limit, a bad feed).
 */
export type UpdatePhase = "idle" | "checking" | "up_to_date" | "available" | "downloading" | "failed" | "ready" | "held" | "moved" | "error";

export type UpdateRelease = {
  version: string;
  /** Which feed it came from: a `v*` release (beta) or an edge prerelease. */
  channel: UpdateChannel;
  /** The GitHub release page. */
  page: string;
  /** The axe database schema it ships (`SCHEMA_VERSION`), when the feed says. */
  schema: number | null;
};

/** The local node is below its server's `min_node_protocol` (HTTP 426): it is
 * paused until Desktop updates (the node never replaces the bundled
 * `axe`). `version`: the bundled `axe` it runs. */
export type NodeSkew = { host: string; need: number; have: number; version: string };

/** A profile's server and the Axe versions it works with (`desktop_compat`). */
export type ServerRange = { profile: string; host: string; range: DesktopRange };

export type UpdateState = {
  mode: UpdateMode;
  /** The app's channel: Axe follows releases (`beta`), Axe Edge `edge`. */
  channel: UpdateChannel;
  /** This app's version. */
  current: string;
  phase: UpdatePhase;
  /** The newer release (available, downloading, failed, ready, held), or Axe Edge's build (moved). */
  release: UpdateRelease | null;
  /** `held`: the schemas that keep it back. */
  held: { local: number; remote: number } | null;
  /** The downloads that failed in a row and why the last one did, in plain
   * words; kept while the next one runs. */
  failure: { count: number; reason: string } | null;
  /** The last error of a check, in plain words (also kept beside an offer it did not replace). */
  error: string | null;
  checkedAt: string | null;
  nextCheckAt: string | null;
  /** The local node waits for this update (shown even with nothing offered). */
  nodeSkew: NodeSkew | null;
  /** Axe: the active profile's server range and where this app sits in it;
   * null when the server publishes none (unbounded) or for Axe Edge. */
  server: (ServerRange & { fit: RangeFit }) | null;
  /** A newer release than the offer (or than this app) that waits for the
   * active server: `latest` is past its range. */
  capped: { latest: string; host: string; max: string } | null;
  /** Other profiles whose server stops below the offered release: shown as
   * a footnote, they never hold the update back. */
  elsewhere: ServerRange[];
};

export const UPDATE_IDLE = (mode: UpdateMode, channel: UpdateChannel, current: string): UpdateState => ({
  mode,
  channel,
  current,
  phase: "idle",
  release: null,
  held: null,
  failure: null,
  error: null,
  checkedAt: null,
  nextCheckAt: null,
  nodeSkew: null,
  server: null,
  capped: null,
  elsewhere: [],
});

/** Whether the menu bar shows its badge: something to download, retry or
 * install. It stays on while a failed download runs again. */
export const updateBadge = (s: Pick<UpdateState, "phase"> & Partial<Pick<UpdateState, "nodeSkew" | "failure">>) =>
  s.phase === "available" || s.phase === "failed" || s.phase === "ready" || (s.phase === "downloading" && !!s.failure) || !!s.nodeSkew;

/** From the second failure in a row, Settings also links the `.dmg`. */
export const offersManualDownload = (s: Pick<UpdateState, "phase" | "failure">) => s.phase === "failed" && (s.failure?.count ?? 0) >= 2;
