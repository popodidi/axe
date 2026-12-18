import { join } from "node:path";

export const APP_DISPLAY_NAME = "Axe";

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
  if (o.isPackaged) return join(o.appDataDir, APP_DISPLAY_NAME);
  return null;
}
