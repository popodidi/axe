/**
 * Which app this is: **Axe** (stable, `Axe.app`) or **Axe Edge** (edge,
 * `Axe Edge.app`). The two install side by side (Chrome and Chrome Canary)
 * and share nothing on this Mac: each has its own bundle id, `userData`,
 * Keychain item, LaunchAgents, local server port, URL scheme and update
 * feed (electron-builder.yml, electron-builder.edge.yml).
 *
 * A packaged build knows from its build info (`axeBuild.app`, stamped by
 * scripts/dist_mac.mjs); `AXE_DESKTOP_EDGE` (`1` Axe Edge, `0` Axe) sets it
 * for a development run or a test.
 *
 * Stable continuity across the rename from `Axe Desktop.app` to `Axe.app`:
 * its `userData` stays `~/Library/Application Support/Axe Desktop`, and its
 * Keychain item stays `axe-desktop Safe Storage`. Electron names that item
 * after the app's name (package.json `productName`, else `name`:
 * `axe-desktop`, electron/shell/browser/app_package.cc) when its main
 * message loop starts, after the main script ran. Axe keeps that name, so
 * every saved key still opens; a packaged Axe Edge renames itself first
 * (`keychainName`) and gets an item of its own.
 */
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import type { UpdateChannel } from "../shared/profiles";

export type AppKind = "stable" | "edge";

export type AppIdentity = {
  kind: AppKind;
  /** Shown in the window title, the menus and dialogs. */
  name: string;
  /** electron-builder `appId`. */
  bundleId: string;
  /** The `userData` folder under `~/Library/Application Support`. */
  userDataDir: string;
  /** The app name Electron's Keychain item is named after (`<name> Safe Storage`). */
  keychainName: string;
  /** The URL scheme for pairing links (`<scheme>://connect?…`). */
  scheme: string;
  /** The LaunchAgents' label prefix (`<prefix>.server`, `<prefix>.node`). */
  labelPrefix: string;
  /** A new local profile's server address. */
  listen: string;
  /** The update channel the app follows. */
  channel: UpdateChannel;
  /** The release assets' prefix (`<asset>-<version>-arm64.dmg`). */
  asset: string;
};

export const STABLE: AppIdentity = {
  kind: "stable",
  name: "Axe",
  bundleId: "io.axe-os.desktop",
  userDataDir: "Axe Desktop",
  keychainName: "axe-desktop",
  scheme: "axe-desktop",
  labelPrefix: "io.axe-os",
  listen: "127.0.0.1:8790",
  channel: "beta",
  asset: "Axe-Desktop",
};

export const EDGE: AppIdentity = {
  kind: "edge",
  name: "Axe Edge",
  bundleId: "io.axe-os.desktop.edge",
  userDataDir: "Axe Edge",
  keychainName: "Axe Edge",
  scheme: "axe-desktop-edge",
  labelPrefix: "io.axe-os.edge",
  listen: "127.0.0.1:8791",
  channel: "edge",
  asset: "Axe-Edge",
};

/** The app from `AXE_DESKTOP_EDGE` (`1` or `0`), else the build's `axeBuild.app`; Axe by default. */
export function appIdentity(o: { env?: string; build?: string | null }): AppIdentity {
  const env = o.env?.trim();
  if (env === "1") return EDGE;
  if (env === "0") return STABLE;
  return o.build === "edge" ? EDGE : STABLE;
}

export type UserDataOptions = {
  envUserData?: string;
  isPackaged: boolean;
  appDataDir: string;
  id: AppIdentity;
};

/**
 * Returns the explicit `userData` path to apply before `app.whenReady()`, or
 * `null` to keep Electron's default (unpackaged development runs).
 */
export function resolveUserDataPath(o: UserDataOptions): string | null {
  if (o.envUserData) return o.envUserData;
  if (o.isPackaged) return join(o.appDataDir, o.id.userDataDir);
  return null;
}

/**
 * The folder with the run roots of this app's profiles,
 * `~/.axe/runs/<app>/<profile id>`: outside `Application Support`, since
 * tools an agent runs may not take a path with spaces, and short, since
 * macOS limits a Unix socket's path to 104 bytes. A profile id has no
 * spaces (`PROFILE_ID`). An app on another data folder (development, a test
 * copy) may have the same profile ids, so its folder is named after that
 * data folder too.
 */
export function runRootsDir(o: { home: string; userData: string; appDataDir: string; id: AppIdentity }): string {
  const own = resolve(o.userData) === join(o.appDataDir, o.id.userDataDir);
  const app = own ? o.id.kind : `${o.id.kind}-${createHash("sha256").update(resolve(o.userData)).digest("hex").slice(0, 8)}`;
  return join(o.home, ".axe", "runs", app);
}

/**
 * Where an installed Axe (stable) keeps its bundled `axe`, for Axe Edge's
 * CLI link (src/main/cli/): the first that exists, `Axe.app` before an
 * older `Axe Desktop.app`, in `/Applications` then `~/Applications`.
 */
export function stableAxeCandidates(home: string): string[] {
  const dirs = ["/Applications", join(home, "Applications")];
  return ["Axe.app", "Axe Desktop.app"].flatMap((app) => dirs.map((d) => join(d, app, "Contents", "Resources", "bin", "axe")));
}
