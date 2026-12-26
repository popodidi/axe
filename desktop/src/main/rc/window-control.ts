/** The app window as remote control moves it (`window.fullScreen`, `window.size`). */
import type { BrowserWindow } from "electron";
import { WINDOW_MIN } from "../../shared/app-rc";

export type WindowSize = { width: number; height: number };
export type WindowControl = {
  /** null: no window is open. */
  get(): { fullScreen: boolean; size: WindowSize } | null;
  /** Resolves once the window is there: macOS takes a moment to move it. */
  setFullScreen(on: boolean): Promise<void>;
  setSize(size: WindowSize): void;
};

/** The longest the system may take to enter or leave full screen. */
const FULL_SCREEN_MS = 2500;

type Win = Pick<BrowserWindow, "isDestroyed" | "isFullScreen" | "setFullScreen" | "isMaximized" | "unmaximize" | "getBounds" | "setBounds" | "once" | "removeListener">;

export function windowControl(window: () => Win | null, screenOf: (win: Win) => { x: number; y: number; width: number; height: number }): WindowControl {
  const open = () => {
    const w = window();
    return w && !w.isDestroyed() ? w : null;
  };
  return {
    get() {
      const w = open();
      if (!w) return null;
      const { width, height } = w.getBounds();
      return { fullScreen: w.isFullScreen(), size: { width, height } };
    },
    setFullScreen(on) {
      const w = open();
      if (!w || w.isFullScreen() === on) return Promise.resolve();
      return new Promise((resolve) => {
        const event = (on ? "enter-full-screen" : "leave-full-screen") as "enter-full-screen";
        const done = () => {
          clearTimeout(timer);
          w.removeListener(event, done);
          resolve();
        };
        const timer = setTimeout(done, FULL_SCREEN_MS);
        w.once(event, done);
        w.setFullScreen(on);
      });
    },
    setSize(size) {
      const w = open();
      if (!w) return;
      if (w.isMaximized()) w.unmaximize();
      const area = screenOf(w);
      const now = w.getBounds();
      const width = Math.max(WINDOW_MIN.width, Math.min(size.width, area.width));
      const height = Math.max(WINDOW_MIN.height, Math.min(size.height, area.height));
      // It grows from its corner, and moves only as far as it must to stay on the screen.
      const x = Math.max(area.x, Math.min(now.x, area.x + area.width - width));
      const y = Math.max(area.y, Math.min(now.y, area.y + area.height - height));
      w.setBounds({ x, y, width, height });
    },
  };
}
