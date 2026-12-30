/**
 * What the window reports to Main for the local activity log
 * (`telemetry.ts`): fixed names and numbers. The window looks at a control's
 * registered id, never at its text.
 */
import controls from "./telemetry-controls.json";

/** Key chords the app acts on. Any other key is never looked at. */
export const SHORTCUT_NAMES = [
  "search", "take_over", "toggle_chat_visibility", "toggle_chat_layout", "close_pane", "new_tab", "select_tab",
  "zoom_in", "zoom_out", "zoom_reset", "split_right", "split_down", "toggle_zoom", "cycle_pane", "focus_pane", "resize_pane", "focus_address", "find",
] as const;
export type ShortcutName = (typeof SHORTCUT_NAMES)[number];

/** One thing the window saw. Main checks every part again. */
export type TelemetryNote =
  /** `n`: the window's own number of the press, 0 for a click made with the keyboard. `at`: Unix ms. */
  | { k: "press"; n: number; stage: "pointer_down" | "pointer_up" | "pointer_cancel" | "click"; at: number; control: string }
  | { k: "shortcut"; shortcut: ShortcutName }
  | { k: "freeze"; ms: number }
  | { k: "slow_input"; input: "pointer" | "key" | "other"; ms: number }
  | { k: "error"; error: "error" | "rejection" | "react"; script: string; line: number; column: number };

const EXACT = new Set(controls.exact);
const PREFIXES = [...controls.prefixes].sort((a, b) => b.length - a.length);

/** The registered control `id` names, or null. An id with something of the user's in it (`sidebar-row-<name>`) gives only its fixed start. */
export function controlName(id: string | null | undefined): string | null {
  if (!id) return null;
  if (EXACT.has(id)) return id;
  const p = PREFIXES.find((x) => id.startsWith(x));
  return p ? p.slice(0, -1) : null;
}

/** Where in the app's own scripts a stack or an error event points. Nothing but the script's kind, line and column comes out. */
export function codePlace(stack: string | undefined, at?: { file?: string; line?: number; column?: number }): { script: string; line: number; column: number } {
  // The first `at` line: an error's message, which comes before, may name files too.
  const m = /^\s+at (?:.*\()?((?:file|https?):\/\/[^\s()]+):(\d+):(\d+)\)?$/m.exec(stack ?? "");
  const file = m?.[1] ?? at?.file ?? "";
  const place = { line: Number(m?.[2] ?? at?.line ?? 0), column: Number(m?.[3] ?? at?.column ?? 0) };
  const script = /\/main\/[^/]*\.js$/.test(file)
    ? "main"
    : /\/preload\/[^/]*\.c?js$/.test(file)
      ? "preload"
      : /\/assets\/index-[^/]*\.js$/.test(file)
        ? "window"
        : /\/assets\/[^/]*\.js$/.test(file)
          ? "window_part"
          : "other";
  return script === "other" ? { script, line: 0, column: 0 } : { script, ...place };
}
