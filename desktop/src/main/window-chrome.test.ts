/**
 * Unit tests for macOS window chrome configuration, native fullscreen state
 * transitions, traffic-light position restoration, and theme-matched shell
 * background sync (`window-chrome.ts`).
 */
import { describe, expect, it, vi } from "vitest";
import {
  MAC_TRAFFIC_LIGHT_POSITION,
  SHELL_BG_DARK,
  SHELL_BG_LIGHT,
  applyNativeTheme,
  attachWindowChrome,
  computeWindowState,
  windowChromeOptions,
  type ChromeWindowLike,
} from "./window-chrome";

function fakeWindow(initialFullScreen = false) {
  let fullscreen = initialFullScreen;
  let destroyed = false;
  const listeners = new Map<string, Set<() => void>>();
  const wcListeners = new Map<string, Set<() => void>>();
  const emit = (map: Map<string, Set<() => void>>, event: string) => {
    for (const fn of map.get(event) ?? []) fn();
  };
  const setBackgroundColor = vi.fn();
  const setWindowButtonPosition = vi.fn();
  const win: ChromeWindowLike = {
    isFullScreen: () => fullscreen,
    isDestroyed: () => destroyed,
    setBackgroundColor,
    setWindowButtonPosition,
    on: (event, fn) => {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)!.add(fn);
      return win;
    },
    webContents: {
      on: (event, fn) => {
        if (!wcListeners.has(event)) wcListeners.set(event, new Set());
        wcListeners.get(event)!.add(fn);
        return win.webContents;
      },
    },
  };
  return {
    win,
    setBackgroundColor,
    setWindowButtonPosition,
    enterFullScreen() {
      fullscreen = true;
      emit(listeners, "enter-full-screen");
    },
    leaveFullScreen() {
      fullscreen = false;
      emit(listeners, "leave-full-screen");
    },
    show() {
      emit(listeners, "show");
    },
    restore() {
      emit(listeners, "restore");
    },
    finishLoad() {
      emit(wcListeners, "did-finish-load");
    },
    destroy() {
      destroyed = true;
    },
  };
}

describe("windowChromeOptions", () => {
  it("uses hidden title bar and explicit traffic-light position on macOS", () => {
    expect(windowChromeOptions("darwin", true)).toEqual({
      backgroundColor: SHELL_BG_DARK,
      titleBarStyle: "hidden",
      trafficLightPosition: MAC_TRAFFIC_LIGHT_POSITION,
    });
    expect(windowChromeOptions("darwin", false)).toEqual({
      backgroundColor: SHELL_BG_LIGHT,
      titleBarStyle: "hidden",
      trafficLightPosition: MAC_TRAFFIC_LIGHT_POSITION,
    });
  });

  it("keeps default title bar and no traffic-light override on non-macOS", () => {
    expect(windowChromeOptions("linux", true)).toEqual({
      backgroundColor: SHELL_BG_DARK,
      titleBarStyle: "default",
    });
    expect(windowChromeOptions("win32", false)).toEqual({
      backgroundColor: SHELL_BG_LIGHT,
      titleBarStyle: "default",
    });
  });
});

describe("computeWindowState", () => {
  it("reserves traffic-light inset only in macOS windowed mode", () => {
    expect(computeWindowState("darwin", false)).toEqual({ fullscreen: false, trafficLightsInset: true });
    expect(computeWindowState("darwin", true)).toEqual({ fullscreen: true, trafficLightsInset: false });
    expect(computeWindowState("linux", false)).toEqual({ fullscreen: false, trafficLightsInset: false });
    expect(computeWindowState("linux", true)).toEqual({ fullscreen: true, trafficLightsInset: false });
    expect(computeWindowState("win32", false)).toEqual({ fullscreen: false, trafficLightsInset: false });
  });
});

describe("attachWindowChrome", () => {
  it("tracks macOS enter/leave fullscreen and restores traffic-light coordinates", () => {
    const f = fakeWindow(false);
    const changes: { fullscreen: boolean; trafficLightsInset: boolean }[] = [];
    const handle = attachWindowChrome(f.win, {
      platform: "darwin",
      onChange: (s) => changes.push(s),
    });

    expect(handle.getState()).toEqual({ fullscreen: false, trafficLightsInset: true });

    f.enterFullScreen();
    expect(handle.getState()).toEqual({ fullscreen: true, trafficLightsInset: false });
    expect(changes.at(-1)).toEqual({ fullscreen: true, trafficLightsInset: false });
    expect(f.setWindowButtonPosition).not.toHaveBeenCalled();

    // Reloading renderer while fullscreen pushes current fullscreen state without moving buttons.
    f.finishLoad();
    expect(changes.at(-1)).toEqual({ fullscreen: true, trafficLightsInset: false });
    expect(f.setWindowButtonPosition).not.toHaveBeenCalled();

    // Exiting fullscreen restores inset and re-applies macOS traffic-light coordinates.
    f.leaveFullScreen();
    expect(handle.getState()).toEqual({ fullscreen: false, trafficLightsInset: true });
    expect(changes.at(-1)).toEqual({ fullscreen: false, trafficLightsInset: true });
    expect(f.setWindowButtonPosition).toHaveBeenCalledWith(MAC_TRAFFIC_LIGHT_POSITION);

    // Show / restore while windowed re-applies traffic-light coordinates cleanly.
    f.setWindowButtonPosition.mockClear();
    f.show();
    f.restore();
    expect(f.setWindowButtonPosition).toHaveBeenCalledTimes(2);
  });

  it("never overrides traffic-light position on non-macOS platforms", () => {
    const f = fakeWindow(false);
    const changes: { fullscreen: boolean; trafficLightsInset: boolean }[] = [];
    const handle = attachWindowChrome(f.win, {
      platform: "linux",
      onChange: (s) => changes.push(s),
    });

    expect(handle.getState()).toEqual({ fullscreen: false, trafficLightsInset: false });
    f.enterFullScreen();
    expect(changes.at(-1)).toEqual({ fullscreen: true, trafficLightsInset: false });
    f.leaveFullScreen();
    expect(changes.at(-1)).toEqual({ fullscreen: false, trafficLightsInset: false });
    expect(f.setWindowButtonPosition).not.toHaveBeenCalled();
  });

  it("syncs window background color and nativeTheme without throwing on destroyed window", () => {
    const f = fakeWindow(false);
    const handle = attachWindowChrome(f.win, { platform: "darwin", onChange: () => {} });
    const nativeTheme = {
      themeSource: "system" as "system" | "dark" | "light",
      get shouldUseDarkColors() {
        return this.themeSource !== "light";
      },
    };

    expect(applyNativeTheme(nativeTheme, "light")).toBe(false);
    handle.syncTheme(false);
    expect(f.setBackgroundColor).toHaveBeenLastCalledWith(SHELL_BG_LIGHT);

    expect(applyNativeTheme(nativeTheme, "dark")).toBe(true);
    handle.syncTheme(true);
    expect(f.setBackgroundColor).toHaveBeenLastCalledWith(SHELL_BG_DARK);

    f.destroy();
    f.setBackgroundColor.mockClear();
    handle.syncTheme(false);
    expect(f.setBackgroundColor).not.toHaveBeenCalled();
  });
});
