/**
 * Mouse presses, stage by stage, so that a click that did nothing shows where
 * it stopped: Main sees the press reach a view, then the window reports
 * pointer down, pointer up and click, with the registered control. No
 * position is kept. A press in a web page or a store widget is only
 * `received` there.
 */
import type { TelemetryNote } from "../../shared/telemetry-note";
import type { Recorder } from "./recorder";

export type PressView = "app" | "browser" | "widget" | "unknown";
/** `at`: its last stage, Unix ms. */
type Press = { press: number; at: number; view: PressView; app_active: boolean; window_focused: boolean; button: string };

/** The window's clock for an event and Main's differ by less than this. */
const SKEW_MS = 50;
/** A report later than this belongs to no press Main still knows. */
const FORGET_MS = 10_000;

export class Presses {
  private last = 0;
  /** Presses the app's own page got and has not reported yet, oldest first. */
  private waiting: Press[] = [];
  /** By the window's number. */
  private known = new Map<number, Press>();

  constructor(private readonly recorder: Recorder, private readonly now: () => number = Date.now) {}

  /** The system gave a press to one of the window's views. */
  received(p: Omit<Press, "press" | "at">) {
    const press = { ...p, press: ++this.last, at: this.now() };
    this.see(press, "received", undefined, press.at);
    if (p.view !== "app") return;
    this.waiting = [...this.waiting.filter((w) => press.at - w.at < FORGET_MS), press];
  }

  /** The window's page got it, or made a click of it. */
  reported(n: Extract<TelemetryNote, { k: "press" }>) {
    if (n.n === 0) return this.see({ press: 0, at: n.at, view: "app", app_active: true, window_focused: true, button: "keyboard" }, n.stage, n.control, n.at);
    if (n.stage === "pointer_down") {
      // One that never got here is older than this pointer down: skipped.
      const i = this.waiting.findIndex((w) => w.at >= n.at - SKEW_MS);
      const [found] = i < 0 ? [] : this.waiting.splice(0, i + 1).slice(i);
      if (found) this.known.set(n.n, found);
      for (const [k, p] of this.known) if (this.now() - p.at > 60_000) this.known.delete(k);
    }
    const p = this.known.get(n.n);
    if (!p) return;
    // A stage is never before the last one, whatever the two clocks round to.
    p.at = Math.max(p.at, n.at);
    this.see(p, n.stage, n.control, p.at);
  }

  private see(p: Press, stage: string, control: string | undefined, at: number) {
    this.recorder.see("press", { stage, view: p.view, app_active: p.app_active, window_focused: p.window_focused, control }, { press: p.press, button: p.button }, { at });
  }
}
