/**
 * The Terminal widget's wire between a window and Main. Its two channels are
 * apart from the rest of the IPC (`main/ipc.ts`), which records calls: what a
 * shell shows and what is typed is never logged, traced or counted.
 */

export const TERMINAL_WIDGET = "axe.terminal";

/** Where a shell runs. */
export type TerminalSource = { source: "local" };

export type TerminalSize = { cols: number; rows: number };

/** How a session ended; `failed`: the shell did not start, or its connection broke. */
export type TerminalEnd = { code: number | null; signal: number | null; failed?: boolean };

/** A session as a view that joins it finds it. */
export type TerminalScreen = TerminalSize & { sessionId: string; data: Uint8Array; end: TerminalEnd | null };

/** From a window, about one pane. */
export type TerminalCall =
  /** Shows the pane's session, if there is one. Never starts a shell. */
  | { op: "attach"; size: TerminalSize | null }
  | { op: "detach" }
  /** The user asked for a shell. */
  | { op: "start"; source: TerminalSource; size: TerminalSize }
  | { op: "write"; data: Uint8Array }
  | { op: "resize"; size: TerminalSize }
  /** Bytes the view has drawn. */
  | { op: "drawn"; bytes: number }
  /** The view has the keyboard, or no longer. */
  | { op: "focus"; on: boolean };

/** To a window, about one pane. */
export type TerminalNews =
  | { type: "screen"; screen: TerminalScreen | null }
  | { type: "data"; data: Uint8Array }
  | { type: "size"; size: TerminalSize }
  | { type: "end"; end: TerminalEnd };
export type TerminalEvent = TerminalNews & { paneId: string };

/**
 * Keys that stay the app's while a shell has the keyboard. On macOS those with
 * Cmd; elsewhere, where the app and a shell both use Ctrl, only Ctrl+. (take
 * over from a bot) and Ctrl+Shift+X (leave the terminal).
 */
export function isAppKeyInTerminal(k: { key: string; meta: boolean; control: boolean; shift: boolean; alt: boolean }, mac: boolean): boolean {
  if (mac) return k.meta;
  return k.control && !k.alt && !k.meta && (k.key === "." || (k.shift && k.key.toLowerCase() === "x"));
}

const PANE = /^[\w-]{1,64}$/;
/** Far above any paste. */
const MAX_WRITE = 32 * 1024 * 1024;

const integer = (v: unknown, min: number, max: number): v is number => Number.isSafeInteger(v) && (v as number) >= min && (v as number) <= max;

function size(v: unknown): TerminalSize | null {
  const s = v as TerminalSize | null;
  return s && typeof s === "object" && integer(s.cols, 1, 1000) && integer(s.rows, 1, 1000) ? { cols: s.cols, rows: s.rows } : null;
}

/** The call as its known fields, or null. */
export function parseTerminalCall(paneId: unknown, call: unknown): { paneId: string; call: TerminalCall } | null {
  if (typeof paneId !== "string" || !PANE.test(paneId) || !call || typeof call !== "object") return null;
  const c = call as Record<string, unknown>;
  const ok = (parsed: TerminalCall) => ({ paneId, call: parsed });
  switch (c.op) {
    case "attach":
      return ok({ op: "attach", size: size(c.size) });
    case "detach":
      return ok({ op: "detach" });
    case "start": {
      const at = size(c.size);
      const from = c.source as Record<string, unknown> | null;
      if (!at || !from || typeof from !== "object" || from.source !== "local" || Object.keys(from).length !== 1) return null;
      return ok({ op: "start", source: { source: "local" }, size: at });
    }
    case "write":
      return c.data instanceof Uint8Array && c.data.byteLength <= MAX_WRITE ? ok({ op: "write", data: c.data }) : null;
    case "resize": {
      const to = size(c.size);
      return to ? ok({ op: "resize", size: to }) : null;
    }
    case "drawn":
      return integer(c.bytes, 1, Number.MAX_SAFE_INTEGER) ? ok({ op: "drawn", bytes: c.bytes }) : null;
    case "focus":
      return typeof c.on === "boolean" ? ok({ op: "focus", on: c.on }) : null;
    default:
      return null;
  }
}
