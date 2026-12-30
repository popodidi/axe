/**
 * The window's part of the local activity log (main/telemetry): one listener
 * for clicks and shortcuts, slow input and freezes, and errors nothing
 * handled. It passes on fixed names and numbers only: a control's registered
 * id (`data-control`, else `data-testid`), never its text, what is typed or
 * where the pointer was. What happens inside a web page or a store widget
 * does not reach this window.
 */
import type { AxeApi } from "../shared/ipc";
import { codePlace, controlName, type ShortcutName, type TelemetryNote } from "../shared/telemetry-note";

/** The nearest registered control around `target`. */
export function controlOf(target: EventTarget | null): string {
  // By node type: an element of the cards' window has another `Element`.
  for (let el = (target as Node | null)?.nodeType === 1 ? (target as Element) : null; el; el = el.parentElement) {
    const name = controlName(el.getAttribute("data-control")) ?? controlName(el.getAttribute("data-testid"));
    if (name) return name;
  }
  return "unknown";
}

type Chord = Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">;

/** The app's shortcuts this window handles itself (Main records its own). */
export function windowShortcut(e: Chord): ShortcutName | null {
  if (!e.metaKey && !e.ctrlKey) return null;
  if (e.key.startsWith("Arrow")) return e.altKey ? "focus_pane" : e.metaKey && e.ctrlKey ? "resize_pane" : null;
  if (e.altKey) return null;
  const key = e.key.toLowerCase();
  if (key === "d") return e.shiftKey ? "split_down" : "split_right";
  if (key === "z") return e.shiftKey ? "toggle_zoom" : null;
  if (e.shiftKey) return null;
  return key === "k" ? "search" : key === "f" ? "find" : key === "." ? "take_over" : key === "[" || key === "]" ? "cycle_pane" : null;
}

/** A long task shorter than this is not a freeze. */
const FREEZE_MS = 100;
/** What Event Timing calls slow for a person. */
const SLOW_INPUT_MS = 200;

const errorOf = (e: unknown) => (e instanceof Error ? e.stack : undefined);

/** For React's `onCaughtError`: an error a boundary kept from the page. */
export const reactErrorNote = (e: unknown): TelemetryNote => ({ k: "error", error: "react", ...codePlace(errorOf(e)) });

/** Keeps an error's own words in Main's memory for a problem report of the next hour (shared/privacy.ts). Never in the log. */
export function keepError(api: { privacy?: Pick<AxeApi["privacy"], "error"> }, e: unknown): void {
  try {
    if (e) api.privacy?.error(e instanceof Error ? e.stack || `${e.name}: ${e.message}` : String(e));
  } catch {
    // Never the window's problem.
  }
}

/** The mouse presses counted so far, over all windows. */
let presses = 0;

/** Starts it, before anything else listens on `win`. Returns the cleanup.
 * `freezes: false`: a second window of this process, whose freezes the first one reports. */
export function watchWindow(
  api: Pick<AxeApi, "telemetry"> & Partial<Pick<AxeApi, "privacy">>,
  win: Window & typeof globalThis = window,
  { freezes = true } = {},
): () => void {
  const send = (n: TelemetryNote) => {
    try {
      api.telemetry?.(n);
    } catch {
      // Never the window's problem.
    }
  };
  // Event times count from the page's start; the clock may have been set since.
  const at = (e: Event) => Math.round(Date.now() - (win.performance.now() - e.timeStamp));
  let current = 0;
  const pointer = (stage: "pointer_down" | "pointer_up" | "pointer_cancel") => (e: Event) => {
    if (!e.isTrusted || (e as PointerEvent).pointerType !== "mouse") return;
    if (stage === "pointer_down") current = ++presses;
    if (current) send({ k: "press", n: current, stage, at: at(e), control: controlOf(e.target) });
  };
  const click = (e: Event) => {
    if (!e.isTrusted) return;
    // With no press behind it (`detail` 0) the keyboard made it.
    const n = (e as MouseEvent).detail === 0 ? 0 : current;
    if (n || (e as MouseEvent).detail === 0) send({ k: "press", n, stage: "click", at: at(e), control: controlOf(e.target) });
  };
  const key = (e: Event) => {
    const k = e as KeyboardEvent;
    const shortcut = k.repeat || typeof k.key !== "string" ? null : windowShortcut(k);
    // Only when the app acted on it: its handlers run after this one.
    if (shortcut) setTimeout(() => e.defaultPrevented && send({ k: "shortcut", shortcut }));
  };
  const error = (e: Event) => {
    const { error: err, filename, lineno, colno } = e as ErrorEvent;
    // An image that did not load is an `error` event too, without a place.
    if (filename || err) send({ k: "error", error: "error", ...codePlace(errorOf(err), { file: filename, line: lineno, column: colno }) });
    if (filename || err) keepError(api, err ?? (e as ErrorEvent).message);
  };
  const rejection = (e: Event) => {
    send({ k: "error", error: "rejection", ...codePlace(errorOf((e as PromiseRejectionEvent).reason)) });
    keepError(api, (e as PromiseRejectionEvent).reason);
  };
  const listeners: [string, (e: Event) => void][] = [
    ["pointerdown", pointer("pointer_down")],
    ["pointerup", pointer("pointer_up")],
    ["pointercancel", pointer("pointer_cancel")],
    ["click", click],
    ["auxclick", click],
    ["keydown", key],
    ["error", error],
    ["unhandledrejection", rejection],
  ];
  for (const [type, fn] of listeners) win.addEventListener(type, fn, { capture: true, passive: true });

  const observers: PerformanceObserver[] = [];
  const observe = (o: PerformanceObserverInit & { durationThreshold?: number }, each: (e: PerformanceEntry) => void) => {
    if (!win.PerformanceObserver?.supportedEntryTypes?.includes(o.type!)) return;
    const ob = new win.PerformanceObserver((list) => list.getEntries().forEach(each));
    ob.observe(o);
    observers.push(ob);
  };
  if (freezes) observe({ type: "longtask", buffered: true }, (e) => e.duration >= FREEZE_MS && send({ k: "freeze", ms: e.duration }));
  // One input makes several events of the same interaction: the first says it.
  let interaction = 0;
  observe({ type: "event", durationThreshold: SLOW_INPUT_MS }, (e) => {
    const id = (e as PerformanceEntry & { interactionId?: number }).interactionId ?? 0;
    if (!id || id === interaction) return;
    interaction = id;
    send({ k: "slow_input", input: /^(pointer|mouse|click|auxclick)/.test(e.name) ? "pointer" : /^key/.test(e.name) ? "key" : "other", ms: e.duration });
  });
  return () => {
    for (const [type, fn] of listeners) win.removeEventListener(type, fn, { capture: true });
    observers.forEach((o) => o.disconnect());
  };
}
