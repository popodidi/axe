/**
 * Single source of truth for app-scoped chat & search shortcuts, platform-correct
 * keycap labels, and key matching shared across Electron Main (`before-input-event`
 * on the host window and child `WebContentsView`s) and the renderer (`keydown`,
 * top-bar tooltips, and empty-canvas shortcut hints).
 *
 * Chat shortcut behavior:
 * - `Cmd+B` (macOS) / `Ctrl+B` (Windows/Linux):
 *     side | full -> hidden (preserving `lastExpanded`);
 *     hidden -> restore `lastExpanded` (`side` or `full`, focusing composer).
 * - `Cmd+Shift+B` (macOS) / `Ctrl+Shift+B` (Windows/Linux):
 *     side -> full; full -> side; hidden -> full.
 * - Shifted shortcut is checked before unshifted so `Cmd+Shift+B` / `Ctrl+Shift+B`
 *   never double-fires as `Cmd+B` / `Ctrl+B`.
 * - Escape in full-area mode returns to side chat rather than hiding chat.
 */

export type ChatShortcutCommand = "toggle_chat_visibility" | "toggle_chat_layout";

export type ShortcutId = "search" | "toggleChatVisibility" | "toggleChatLayout";

export type ShortcutKeyInput = {
  key: string;
  code?: string;
  meta: boolean;
  control: boolean;
  shift: boolean;
  alt: boolean;
};

export type ShortcutDefinition = {
  id: ShortcutId;
  macKeycap: string;
  otherKeycap: string;
  hint: string;
  ariaAction: string;
};

export const SHORTCUTS: Record<ShortcutId, ShortcutDefinition> = {
  search: {
    id: "search",
    macKeycap: "⌘K",
    otherKeycap: "Ctrl+K",
    hint: "Search",
    ariaAction: "Open global search",
  },
  toggleChatVisibility: {
    id: "toggleChatVisibility",
    macKeycap: "⌘B",
    otherKeycap: "Ctrl+B",
    hint: "Show / hide chat",
    ariaAction: "Show or hide chat",
  },
  toggleChatLayout: {
    id: "toggleChatLayout",
    macKeycap: "⌘⇧B",
    otherKeycap: "Ctrl+Shift+B",
    hint: "Side / full chat",
    ariaAction: "Switch between side and full chat",
  },
};

/** Detects macOS in either Electron Main (`process.platform`) or renderer (`navigator`). */
export function isMacPlatform(platform?: string): boolean {
  if (platform !== undefined) {
    return /darwin|mac/i.test(platform);
  }
  if (typeof navigator !== "undefined") {
    const raw = navigator.platform || navigator.userAgent || "";
    if (raw) return /Mac|iPhone|iPad|iPod/i.test(raw);
  }
  if (typeof process !== "undefined" && typeof process.platform === "string") {
    return process.platform === "darwin";
  }
  return true;
}

/** Platform-correct keycap label from the canonical shortcut table. */
export function shortcutKeycap(id: ShortcutId, platform?: string): string {
  const def = SHORTCUTS[id];
  return isMacPlatform(platform) ? def.macKeycap : def.otherKeycap;
}

/** Recognizes the `B` key (`code === "KeyB"` or `key` `"b"`/`"B"`). */
export function isKeyB(input: Pick<ShortcutKeyInput, "key" | "code">): boolean {
  return input.code === "KeyB" || input.key.toLowerCase() === "b";
}

/**
 * Matches app-scoped chat visibility/layout shortcuts with shifted priority so
 * `Cmd+Shift+B` / `Ctrl+Shift+B` can never double-fire as `Cmd+B` / `Ctrl+B`.
 */
export function matchChatShortcut(
  input: ShortcutKeyInput,
  opts?: { platform?: string; allowEitherPrimaryMod?: boolean },
): ChatShortcutCommand | null {
  if (input.alt) return null;
  const primary = opts?.allowEitherPrimaryMod
    ? input.meta !== input.control
    : isMacPlatform(opts?.platform)
      ? input.meta && !input.control
      : input.control && !input.meta;
  if (!primary) return null;
  if (!isKeyB(input)) return null;
  if (input.shift) return "toggle_chat_layout";
  return "toggle_chat_visibility";
}
