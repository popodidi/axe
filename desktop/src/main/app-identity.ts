/**
 * User-visible app name and storage-path continuity across the display-name
 * rename from `Axe Desktop` to `Axe`.
 *
 * `electron-builder.yml` keeps `productName: Axe Desktop` (so the on-disk
 * macOS bundle stays `Axe Desktop.app` for in-place replacement and Electron's
 * unlocalized `infoDictionary["CFBundleName"]` stays `"Axe Desktop"` for
 * macOS `safeStorage` Keychain continuity), while `LSHasLocalizedDisplayName`
 * + `InfoPlist.strings` display `"Axe"` across Finder, Dock, Spotlight, and
 * the macOS application menu.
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
