import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { windowControl } from "./window-control";

class FakeWindow extends EventEmitter {
  full = false;
  maximized = false;
  bounds = { x: 900, y: 40, width: 1000, height: 700 };
  isDestroyed = () => false;
  isFullScreen = () => this.full;
  isMaximized = () => this.maximized;
  unmaximize = () => void (this.maximized = false);
  getBounds = () => ({ ...this.bounds });
  setBounds = (b: Partial<FakeWindow["bounds"]>) => void Object.assign(this.bounds, b);
  /** As macOS: the window is there only after its animation. */
  setFullScreen = (on: boolean) =>
    void setTimeout(() => {
      this.full = on;
      this.emit(on ? "enter-full-screen" : "leave-full-screen");
    }, 700);
}

const AREA = { x: 0, y: 25, width: 1440, height: 875 };
const control = (w: FakeWindow | null) => windowControl(() => w as never, () => AREA);

afterEach(() => vi.useRealTimers());

describe("windowControl", () => {
  it("answers once the window is full screen, not before", async () => {
    vi.useFakeTimers();
    const w = new FakeWindow();
    let done = false;
    const p = control(w).setFullScreen(true).then(() => (done = true));
    await vi.advanceTimersByTimeAsync(600);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(200);
    await p;
    expect(control(w).get()).toMatchObject({ fullScreen: true });
  });

  it("gives up on a system that never answers", async () => {
    vi.useFakeTimers();
    const w = new FakeWindow();
    w.setFullScreen = () => {};
    const p = control(w).setFullScreen(true);
    await vi.advanceTimersByTimeAsync(3000);
    await p;
    expect(w.listenerCount("enter-full-screen")).toBe(0);
  });

  it("keeps a resized window on the screen and no smaller than the smallest", () => {
    const w = new FakeWindow();
    w.maximized = true;
    control(w).setSize({ width: 1200, height: 800 });
    expect(w.maximized).toBe(false);
    expect(w.bounds).toEqual({ x: 240, y: 40, width: 1200, height: 800 });
    control(w).setSize({ width: 9000, height: 9000 });
    expect(w.bounds).toEqual(AREA);
    control(w).setSize({ width: 1, height: 1 });
    expect(w.bounds).toMatchObject({ width: 560, height: 480 });
  });

  it("has nothing to say with no window", async () => {
    expect(control(null).get()).toBeNull();
    await control(null).setFullScreen(true);
    control(null).setSize({ width: 800, height: 600 });
  });
});
