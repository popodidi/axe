/**
 * Layered key routing for the renderer: which surface a keystroke belongs to.
 *
 * Order, topmost first:
 * 1. Layer: an open modal or popover (preview modal, ⌘K, title popover, a
 *    dialog outside the HUD) takes Esc and its own keys first.
 * 2. Surface: keys that act on a surface (Esc, arrows, Enter, Backspace) go
 *    only to the surface that has focus, the chat (`[data-testid="hud"]`) or
 *    the canvas (`[data-testid="workspace"]`, including its native web and
 *    widget views, which report their focus through Main).
 * 3. Global: app shortcuts (⌘K, ⌘B, ⌘⇧B, ⌘., ⌘T, ⌘W) act from any surface.
 *
 * Keys typed inside a native child view (a web pane) never reach the
 * renderer: the page gets them, except the global app chords Main claims
 * there (`isChildViewAppKey`: ⌘K, ⌘., pane focus and resize), which come
 * back as `AppKeyEvent`s and replay as a window keydown (`replayAppKey`).
 * When one does reach the renderer with no
 * element focused (the host took focus back after the view hid, or the
 * address bar blurred on Esc), it belongs to the surface the user last
 * engaged, so Esc after browsing never acts on the chat.
 */

import type { AppKeyEvent } from "../shared/ipc";

export type KeySurface = "chat" | "canvas";

const CHAT_SELECTOR = '[data-testid="hud"]';
const CANVAS_SELECTOR = '[data-testid="workspace"]';

let lastSurface: KeySurface | null = null;

/** The surface containing `node`, or null (body, title bar, a portal). */
export function surfaceOf(node: EventTarget | null): KeySurface | null {
  if (!node || !(node instanceof Element)) return null;
  if (node.closest(CHAT_SELECTOR)) return "chat";
  if (node.closest(CANVAS_SELECTOR)) return "canvas";
  return null;
}

/**
 * A native canvas child view (web or widget pane) took keyboard focus:
 * the canvas owns keys from now on, and the renderer drops its stale focused
 * element so keys never land on a chat composer the user left.
 */
export function noteChildViewFocus(doc: Document = document): void {
  lastSurface = "canvas";
  const active = doc.activeElement;
  if (active instanceof HTMLElement && active !== doc.body && surfaceOf(active) === "chat") active.blur();
}

/** The surface the user last engaged. */
export function lastKeySurface(): KeySurface | null {
  return lastSurface;
}

/** For a modal over either surface: the returned function gives keys back to the surface engaged now. */
export function holdKeySurface(): () => void {
  const held = lastSurface;
  return () => void (lastSurface = held);
}

/**
 * ⌘↵ and ⌘⇧↵ on a focused button or link act as a click with those modifiers
 * (the click rule, link-router.ts): macOS sends no key press with ⌘ held, so
 * the browser makes no click of its own. Returns the cleanup.
 */
export function clickOnModifiedEnter(win: Window = window): () => void {
  const onKey = (e: KeyboardEvent) => {
    if (e.key !== "Enter" || !(e.metaKey || e.ctrlKey) || e.repeat || e.defaultPrevented) return;
    const el = e.target instanceof Element ? e.target.closest("a[href], button") : null;
    if (!el || el !== e.target || !surfaceOf(el)) return;
    e.preventDefault();
    const { metaKey, ctrlKey, shiftKey, altKey } = e;
    el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, metaKey, ctrlKey, shiftKey, altKey }));
  };
  win.addEventListener("keydown", onKey);
  return () => win.removeEventListener("keydown", onKey);
}

/** The surface a key event belongs to: its target's, else the last engaged one. */
export function keySurface(e: Pick<Event, "target">): KeySurface | null {
  return surfaceOf(e.target) ?? lastSurface;
}

/**
 * Whether a surface key (Esc and friends) belongs to the chat. Full chat
 * covers the canvas, so there it always does; otherwise the canvas owns it
 * when focus is (or was last) there. With nothing engaged yet, the chat
 * keeps today's behaviour.
 */
export function chatOwnsKey(e: Pick<Event, "target">, form: string): boolean {
  if (form === "full") return true;
  return keySurface(e) !== "canvas";
}

/** Tracks the engaged surface from clicks and focus moves; returns the cleanup. */
export function trackKeySurface(win: Window = window): () => void {
  const note = (e: Event) => {
    const s = surfaceOf(e.target);
    if (s) lastSurface = s;
  };
  win.addEventListener("pointerdown", note, true);
  win.addEventListener("focusin", note, true);
  return () => {
    win.removeEventListener("pointerdown", note, true);
    win.removeEventListener("focusin", note, true);
  };
}

/**
 * Replays an app chord Main claimed from a focused child view as a window
 * `keydown`, so the global handlers (⌘K, ⌘., canvas focus/resize) act as
 * they do for a key typed in the host (task 4282). Its target is the
 * window: no text field, the canvas surface (the view reported its focus).
 */
export function replayAppKey(ev: AppKeyEvent, win: Window = window): void {
  lastSurface = "canvas";
  win.dispatchEvent(
    new KeyboardEvent("keydown", {
      key: ev.key,
      code: ev.code,
      metaKey: ev.meta,
      ctrlKey: ev.control,
      shiftKey: ev.shift,
      altKey: ev.alt,
      repeat: ev.repeat,
      bubbles: true,
      cancelable: true,
    }),
  );
}

/** Test hook: forget the engaged surface. */
export function resetKeySurface(): void {
  lastSurface = null;
}
