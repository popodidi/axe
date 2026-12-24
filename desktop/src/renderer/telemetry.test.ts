/** The window's listener: which control, which stage, which chord, and nothing that was typed. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TelemetryNote } from "../shared/telemetry-note";
import { controlOf, reactErrorNote, watchWindow, windowShortcut } from "./telemetry";

// @vitest-environment jsdom
const chord = (key: string, mods: Partial<Record<"metaKey" | "ctrlKey" | "altKey" | "shiftKey", boolean>> = {}) => ({ key, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...mods });

describe("the window's listener", () => {
  let notes: TelemetryNote[];
  let stop: () => void;
  beforeEach(() => {
    notes = [];
    stop = watchWindow({ telemetry: (n) => notes.push(n) }, window);
    document.body.innerHTML = `<div data-testid="chat-rail"><button data-control="sidebar-chat" title="MARKER"><b>MARKER</b></button><i data-testid="MARKER">MARKER</i></div><p>MARKER</p>`;
  });
  afterEach(() => stop());
  /** jsdom's own events are never trusted; the listener looks at real ones only. */
  const fire = (on: Element, type: string, init: Record<string, unknown> = {}) => {
    const e = new MouseEvent(type, { bubbles: true, cancelable: true, ...init });
    const trusted = new Proxy(e, { get: (t, k) => (k === "isTrusted" ? true : k in init ? init[k as string] : k === "target" ? on : Reflect.get(t, k, t)) });
    const add = vi.spyOn(window, "addEventListener");
    stop();
    stop = watchWindow({ telemetry: (n) => notes.push(n) }, window);
    const fns = add.mock.calls.filter(([t]) => t === type).map(([, fn]) => fn as (e: Event) => void);
    add.mockRestore();
    return { trusted: trusted as unknown as Event, run: (ev: Event) => fns.forEach((f) => f(ev)) };
  };

  it("names the nearest registered control", () => {
    expect(controlOf(document.querySelector("b"))).toBe("sidebar-chat");
    expect(controlOf(document.querySelector("i"))).toBe("chat-rail");
    expect(controlOf(document.querySelector("p"))).toBe("unknown");
    expect(controlOf(null)).toBe("unknown");
  });

  it("reports a press and a keyboard click, never scripted ones", () => {
    const b = document.querySelector("b")!;
    b.click();
    expect(notes).toEqual([]);
    const down = fire(b, "pointerdown", { pointerType: "mouse" });
    down.run(down.trusted);
    expect(notes).toEqual([expect.objectContaining({ k: "press", n: 1, stage: "pointer_down", control: "sidebar-chat" })]);
    const key = fire(b, "click", { detail: 0 });
    key.run(key.trusted);
    expect(notes[1]).toMatchObject({ n: 0, stage: "click", control: "sidebar-chat" });
    expect(JSON.stringify(notes)).not.toContain("MARKER");
  });

  it("records a chord only when the app acted on it, and no other key", async () => {
    const press = (key: string, init: KeyboardEventInit = {}) => document.body.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }));
    press("s");
    press("k", { metaKey: true });
    await new Promise((r) => setTimeout(r, 5));
    expect(notes).toEqual([]);
    const act = (e: Event) => e.preventDefault();
    window.addEventListener("keydown", act);
    press("s");
    press("s", { metaKey: true });
    press("k", { metaKey: true });
    window.removeEventListener("keydown", act);
    await new Promise((r) => setTimeout(r, 5));
    expect(notes).toEqual([{ k: "shortcut", shortcut: "search" }]);
  });

  it("knows the window's chords", () => {
    expect(windowShortcut(chord("k", { metaKey: true }))).toBe("search");
    expect(windowShortcut(chord("D", { ctrlKey: true, shiftKey: true }))).toBe("split_down");
    expect(windowShortcut(chord("ArrowLeft", { metaKey: true, altKey: true }))).toBe("focus_pane");
    expect(windowShortcut(chord("k"))).toBeNull();
    expect(windowShortcut(chord("c", { metaKey: true }))).toBeNull();
  });

  it("reports errors by place", () => {
    const err = new Error("MARKER");
    err.stack = "Error: MARKER\n    at f (file:///x/out/renderer/assets/index-a1.js:3:4)";
    window.dispatchEvent(new ErrorEvent("error", { error: err, message: "MARKER" }));
    expect(notes).toEqual([{ k: "error", error: "error", script: "window", line: 3, column: 4 }]);
    expect(reactErrorNote(err)).toEqual({ k: "error", error: "react", script: "window", line: 3, column: 4 });
  });
});
