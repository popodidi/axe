/**
 * electron-builder `afterPack` hook for macOS display-name localization.
 *
 * Keeps the on-disk bundle filename (`Axe Desktop.app`) and unlocalized
 * `Info.plist` `CFBundleName` (`Axe Desktop`) unchanged so:
 *   1. Dragging from the DMG into `/Applications` replaces an existing
 *      `/Applications/Axe Desktop.app` in-place (no second app).
 *   2. Electron's `GetApplicationName()` (`MainApplicationBundle().infoDictionary[@"CFBundleName"]`)
 *      stays `"Axe Desktop"`, preserving macOS `safeStorage` Keychain access
 *      (`"Axe Desktop Safe Storage"`) and `~/Library/Application Support/Axe Desktop`.
 *   3. macOS Finder, Dock, Spotlight, Launchpad, and the application menu
 *      display `"Axe"` via `LSHasLocalizedDisplayName = true` + `InfoPlist.strings`.
 */
import { mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const LOCALIZED_DISPLAY_NAME = "Axe";

export function infoPlistStringsContent(displayName = LOCALIZED_DISPLAY_NAME) {
  const escaped = displayName.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  return `"CFBundleDisplayName" = "${escaped}";\n"CFBundleName" = "${escaped}";\n`;
}

/**
 * Writes `InfoPlist.strings` into `Base.lproj`, `en.lproj`, and every existing
 * `*.lproj` directory inside a macOS app bundle's `Contents/Resources`.
 */
export function writeLocalizedDisplayName(resourcesDir, displayName = LOCALIZED_DISPLAY_NAME) {
  const content = infoPlistStringsContent(displayName);
  const targets = new Set(["Base.lproj", "en.lproj"]);
  for (const entry of readdirSync(resourcesDir)) {
    if (!entry.endsWith(".lproj")) continue;
    const full = join(resourcesDir, entry);
    if (statSync(full).isDirectory()) targets.add(entry);
  }
  const written = [];
  for (const dir of [...targets].sort()) {
    const lprojDir = join(resourcesDir, dir);
    mkdirSync(lprojDir, { recursive: true });
    const file = join(lprojDir, "InfoPlist.strings");
    writeFileSync(file, content, "utf8");
    written.push(file);
  }
  return written;
}

export default async function afterPack(context) {
  if (context.electronPlatformName !== "darwin") return;
  const appName = `${context.packager.appInfo.productFilename}.app`;
  const resourcesDir = join(context.appOutDir, appName, "Contents", "Resources");
  writeLocalizedDisplayName(resourcesDir, LOCALIZED_DISPLAY_NAME);
}
