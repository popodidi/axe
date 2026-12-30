/**
 * Single source of truth for Main-process `Cmd+W` (macOS) / `Ctrl+W`
 * (Linux/Windows) shortcut detection across the main window and child
 * `WebContentsView`s (`BrowserViewManager`, `WidgetViewManager`).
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

/**
 * Matches `Cmd+,` (macOS) / `Ctrl+,` (elsewhere) on `keyDown`: open Settings.
 * Shift, Alt and the other primary modifier make it no match.
 */
export function isSettingsShortcut(input: BeforeInputLike, platform: NodeJS.Platform = process.platform): boolean {
  if (input.type !== "keyDown") return false;
  if (input.shift || input.alt) return false;
  const primary = platform === "darwin" ? input.meta && !input.control : input.control && !input.meta;
  return primary && input.key === ",";
}

const ARROWS = new Set(["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"]);

/**
 * App chords that a focused child `WebContentsView` (a canvas web page, the
 * Control Plane, a generated widget) must not swallow: Main claims them
 * there and replays them in the host renderer, whose window `keydown`
 * handlers own the action (task 4282); `Cmd+,` Main acts on itself. `Cmd` on macOS, `Ctrl` elsewhere:
 * - `Cmd+K` global ⌘K search (unshifted);
 * - `Cmd+.` take over from a driving bot;
 * - `Cmd+,` Settings;
 * - `Cmd+Alt+Arrow` directional pane focus, `Cmd+Ctrl+Arrow` pane resize.
 *
 * Chords the renderer leaves to text fields (`Cmd+D`, `Cmd+[`/`]`,
 * `Cmd+Shift+Z`) stay with the page, as does every other key. `Cmd+W`,
 * `Cmd+T`, `Cmd+1..9`, `Cmd+B`/`Cmd+Shift+B` and zoom have their own
 * Main dispatch.
 */
export function isChildViewAppKey(input: BeforeInputLike, platform: NodeJS.Platform = process.platform): boolean {
  if (input.type !== "keyDown") return false;
  const mac = platform === "darwin";
  const primary = mac ? input.meta : input.control;
  if (!primary || input.shift) return false;
  // Cmd+Ctrl+Arrow (both primary modifiers) is pane resize on every platform.
  if (input.meta && input.control) return !input.alt && ARROWS.has(input.key);
  if (input.alt) return ARROWS.has(input.key);
  if (isSettingsShortcut(input, platform)) return true;
  // By `key`, as the renderer's handlers match (keyboard layouts move `code`).
  return input.key.toLowerCase() === "k" || input.key === ".";
}

/**
 * Find's keys in a focused child view, which the renderer acts on
 * (renderer/find/find.ts): `Cmd+F` always; `Cmd+G`, `Cmd+Shift+G` and `Esc`
 * only while find is open on that view (`finding`), else they are the page's.
 */
export function isFindKey(input: BeforeInputLike, finding: boolean, platform: NodeJS.Platform = process.platform): boolean {
  if (input.type !== "keyDown" || input.alt) return false;
  if (input.key === "Escape") return finding && !input.shift && !input.meta && !input.control;
  const primary = platform === "darwin" ? input.meta && !input.control : input.control && !input.meta;
  const key = input.key.toLowerCase();
  return primary && ((key === "f" && !input.shift) || (key === "g" && finding));
}

/**
 * Matches `Cmd+L` (macOS) / `Ctrl+L` (elsewhere): focus and select a web
 * pane's address field, as in a web browser (task 4282). Shift, Alt and the
 * other primary modifier make it no match.
 */
export function isFocusAddressShortcut(input: BeforeInputLike, platform: NodeJS.Platform = process.platform): boolean {
  if (input.type !== "keyDown") return false;
  if (input.shift || input.alt) return false;
  const primary = platform === "darwin" ? input.meta && !input.control : input.control && !input.meta;
  return primary && input.key.toLowerCase() === "l";
}
