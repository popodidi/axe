/**
 * Single source of truth for Main-process `Cmd+W` (macOS) / `Ctrl+W`
 * (Linux/Windows) shortcut detection across the main window and child
 * `WebContentsView`s (`BrowserViewManager`, `ComponentViewManager`).
 */
export type BeforeInputLike = {
  type: string;
  key: string;
  code?: string;
  meta: boolean;
  control: boolean;
  shift: boolean;
  alt: boolean;
  isAutoRepeat?: boolean;
};

/**
 * Matches the primary close-pane chord (`Cmd+W` on macOS, `Ctrl+W` elsewhere)
 * on `keyDown`, excluding modified chords (`Shift+Cmd+W`, `Alt+Cmd+W`,
 * `Ctrl+Cmd+W`, and on macOS `Ctrl+W`).
 */
export function isClosePaneShortcut(
  input: BeforeInputLike,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (input.type !== "keyDown") return false;
  if (input.shift || input.alt) return false;
  const primary = platform === "darwin" ? input.meta && !input.control : input.control && !input.meta;
  return primary && input.key.toLowerCase() === "w";
}

/**
 * Matches the primary new-tab chord (`Cmd+T` on macOS, `Ctrl+T` elsewhere)
 * on `keyDown`, excluding modified chords (`Shift+Cmd+T`, `Alt+Cmd+T`,
 * `Ctrl+Cmd+T`, and on macOS `Ctrl+T`).
 */
export function isNewTabShortcut(
  input: BeforeInputLike,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (input.type !== "keyDown") return false;
  if (input.shift || input.alt) return false;
  const primary = platform === "darwin" ? input.meta && !input.control : input.control && !input.meta;
  return primary && input.key.toLowerCase() === "t";
}
