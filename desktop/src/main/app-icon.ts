/**
 * The Dock and ⌘Tab icon of the running app: Light or Dark Porcelain
 * (build/app-icons/, scripts/make_icons.mjs), picked in Settings →
 * Appearance; Auto follows macOS's own appearance. macOS only.
 *
 * The bundle keeps the icon it was built with (Axe light, Axe Edge dark):
 * replacing it in place breaks the code signature.
 */
import type { AppIcon } from "../shared/profiles";
import { BUILT_ICON, type IconTone } from "../shared/app-icon";
import type { AppKind } from "./app-identity";

/** Posted by macOS to every app when the user (or its own Auto) changes the appearance. */
export const APPEARANCE_CHANGED = "AppleInterfaceThemeChangedNotification";

/**
 * macOS's own appearance. Not `nativeTheme.shouldUseDarkColors`: that is
 * Axe's theme while Settings forces one (`themeSource`).
 */
export function systemDark(prefs: { getUserDefault(key: string, type: "string"): string }): boolean {
  return prefs.getUserDefault("AppleInterfaceStyle", "string") === "Dark";
}

export function iconTone(choice: AppIcon, dark: boolean): IconTone {
  if (choice !== "auto") return choice;
  return dark ? "dark" : "light";
}

/** Shows the chosen icon; `show(null)` is the bundle's own, left alone until another is chosen. */
export class DockIcon {
  private shown: IconTone;

  constructor(private readonly deps: { kind: AppKind; choice: () => AppIcon; systemDark: () => boolean; show: (tone: IconTone | null) => void }) {
    this.shown = BUILT_ICON[deps.kind];
  }

  sync(): void {
    const tone = iconTone(this.deps.choice(), this.deps.systemDark());
    if (tone === this.shown) return;
    this.deps.show(tone === BUILT_ICON[this.deps.kind] ? null : tone);
    this.shown = tone;
  }
}
