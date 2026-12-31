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
 *
 * Canvas tab shortcut behavior:
 * - `Cmd+1` ... `Cmd+8` (macOS) / `Ctrl+1` ... `Ctrl+8` (Windows/Linux) select
 *   the Nth canvas workspace tab; `Cmd+9` / `Ctrl+9` selects the last tab
 *   (browser convention). A number beyond the open tab count does nothing.
 */

export type ChatShortcutCommand = "toggle_chat_visibility" | "toggle_chat_layout";

export type ShortcutId = "search" | "find" | "settings" | "toggleChatVisibility" | "toggleChatLayout";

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
  find: {
    id: "find",
    macKeycap: "⌘F",
    otherKeycap: "Ctrl+F",
    hint: "Find in what you are in",
    ariaAction: "Find in the focused pane or preview",
  },
  settings: {
    id: "settings",
    macKeycap: "⌘,",
    otherKeycap: "Ctrl+,",
    hint: "Settings",
    ariaAction: "Open Settings",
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

/** Canvas tab number from `Cmd+1` ... `Cmd+9`: 1-8 select that tab, 9 the last. */
export type TabNumber = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9;

/** Platform-correct keycap for a canvas tab number (`⌘1` / `Ctrl+1`). */
export function tabNumberKeycap(n: TabNumber, platform?: string): string {
  return isMacPlatform(platform) ? `⌘${n}` : `Ctrl+${n}`;
}

/**
 * Matches `Cmd+1` ... `Cmd+9` (macOS) / `Ctrl+1` ... `Ctrl+9` (elsewhere),
 * by physical digit row (`code` `Digit1`..`Digit9`) or by `key` `"1"`..`"9"`.
 * Shift, Alt and the other primary modifier make it no match.
 */
export function matchTabNumberShortcut(
  input: ShortcutKeyInput,
  opts?: { platform?: string; allowEitherPrimaryMod?: boolean },
): TabNumber | null {
  if (input.alt || input.shift) return null;
  const primary = opts?.allowEitherPrimaryMod
    ? input.meta !== input.control
    : isMacPlatform(opts?.platform)
      ? input.meta && !input.control
      : input.control && !input.meta;
  if (!primary) return null;
  const m = /^Digit([1-9])$/.exec(input.code ?? "") ?? /^([1-9])$/.exec(input.key);
  return m ? (Number(m[1]) as TabNumber) : null;
}
