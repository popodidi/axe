/**
 * User-visible app name and storage-path continuity across the rename from
 * `Axe Desktop` to `Axe`.
 *
 * `electron-builder.yml` sets `productName: Axe` (so the macOS bundle is
 * `Axe.app` and `CFBundleName` / `CFBundleDisplayName` are `Axe`), while
 * keeping `appId: io.axe-os.desktop`, the `axe-desktop://` URL scheme, and
 * the packaged `userData` directory at `<appData>/Axe Desktop` so existing
 * profiles, settings, local daemons, and launchd plists are never stranded.
 */
import { join } from "node:path";

export const APP_DISPLAY_NAME = "Axe";
export const LEGACY_USER_DATA_DIR = "Axe Desktop";

export type UserDataOptions = {
  envUserData?: string;
  isPackaged: boolean;
  appDataDir: string;
};

/**
 * Returns the explicit `userData` path to apply before `app.whenReady()`, or
 * `null` to keep Electron's default (unpackaged development runs).
 */
export function resolveUserDataPath(o: UserDataOptions): string | null {
  if (o.envUserData) return o.envUserData;
  if (o.isPackaged) return join(o.appDataDir, LEGACY_USER_DATA_DIR);
  return null;
}
