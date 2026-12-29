/**
 * macOS window chrome, native fullscreen state and theme-matched background.
 *
 * Uses `titleBarStyle: "hidden"` with an explicit `trafficLightPosition`
 * instead of `hiddenInset`: `hiddenInset` attaches a dummy `NSToolbar`, which
 * causes macOS native fullscreen top-edge reveal to drop a full-width opaque
 * titlebar strip over the chrome controls. With `"hidden"`, macOS renders its
 * compact native traffic-light reveal while keeping the 40 px chrome strip's
 * traffic lights centered in windowed mode.
 */
import { colors } from "@axe-os/tokens";
import type { WindowState } from "../shared/ipc";
import type { Theme } from "../shared/profiles";

/**
 * Traffic-light origin inside the 40 px `--titlebar-height` chrome strip on
 * macOS (`x: 14, y: 13` centers the buttons vertically and stays well within
 * the 84 px `--chrome-lights` budget).
 */
export const MAC_TRAFFIC_LIGHT_POSITION = { x: 14, y: 13 } as const;

/** Shell frame surface (`--surface-nav`) in dark and light appearances. */
export const SHELL_BG_DARK = colors.dark.surfaceNav;
export const SHELL_BG_LIGHT = colors.light.surfaceNav;

export type ChromeWindowOptions = {
  backgroundColor: string;
  titleBarStyle: "hidden" | "default";
  trafficLightPosition?: { x: number; y: number };
};

export type NativeThemeLike = {
  themeSource: Theme;
  readonly shouldUseDarkColors: boolean;
};

export type ChromeWindowLike = {
  isFullScreen(): boolean;
  isDestroyed(): boolean;
  setBackgroundColor(color: string): void;
  setWindowButtonPosition?(position: { x: number; y: number } | null): void;
  on(event: "enter-full-screen" | "leave-full-screen" | "show" | "restore", listener: () => void): unknown;
  webContents: {
    on(event: "did-finish-load", listener: () => void): unknown;
  };
};

export type WindowChromeHandle = {
  getState(): WindowState;
  sync(): WindowState;
  syncTheme(shouldUseDarkColors: boolean): void;
};

export function shellBackgroundColor(shouldUseDarkColors: boolean): string {
  return shouldUseDarkColors ? SHELL_BG_DARK : SHELL_BG_LIGHT;
}

export function windowChromeOptions(platform: NodeJS.Platform, shouldUseDarkColors: boolean): ChromeWindowOptions {
  const backgroundColor = shellBackgroundColor(shouldUseDarkColors);
  if (platform === "darwin") {
    return {
      backgroundColor,
      titleBarStyle: "hidden",
      trafficLightPosition: { ...MAC_TRAFFIC_LIGHT_POSITION },
    };
  }
  return {
    backgroundColor,
    titleBarStyle: "default",
  };
}

export function computeWindowState(platform: NodeJS.Platform, fullscreen: boolean): WindowState {
  return {
    fullscreen,
    trafficLightsInset: platform === "darwin" && !fullscreen,
  };
}

export function applyNativeTheme(nativeTheme: NativeThemeLike, theme: Theme): boolean {
  if (nativeTheme.themeSource !== theme) nativeTheme.themeSource = theme;
  return nativeTheme.shouldUseDarkColors;
}

/**
 * Tracks native fullscreen transitions on `win`, restores macOS traffic-light
 * coordinates on fullscreen exit / window restore, and pushes `WindowState`
 * updates to the renderer.
 */
export function attachWindowChrome(
  win: ChromeWindowLike,
  deps: { platform: NodeJS.Platform; onChange: (state: WindowState) => void },
): WindowChromeHandle {
  const read = (): WindowState => computeWindowState(deps.platform, !win.isDestroyed() && win.isFullScreen());
  let current = read();

  const restoreTrafficLights = (state: WindowState) => {
    if (deps.platform !== "darwin" || state.fullscreen || win.isDestroyed()) return;
    win.setWindowButtonPosition?.({ ...MAC_TRAFFIC_LIGHT_POSITION });
  };

  const emit = (force = false): WindowState => {
    const next = read();
    const changed = next.fullscreen !== current.fullscreen || next.trafficLightsInset !== current.trafficLightsInset;
    current = next;
    restoreTrafficLights(next);
    if (changed || force) deps.onChange({ ...next });
    return next;
  };

  win.on("enter-full-screen", () => {
    current = computeWindowState(deps.platform, true);
    deps.onChange({ ...current });
  });
  win.on("leave-full-screen", () => {
    current = computeWindowState(deps.platform, false);
    restoreTrafficLights(current);
    deps.onChange({ ...current });
  });
  win.on("show", () => {
    emit(false);
  });
  win.on("restore", () => {
    emit(false);
  });
  win.webContents.on("did-finish-load", () => {
    emit(true);
  });

  return {
    getState: () => {
      current = read();
      return { ...current };
    },
    sync: () => emit(true),
    syncTheme: (shouldUseDarkColors: boolean) => {
      if (win.isDestroyed()) return;
      win.setBackgroundColor(shellBackgroundColor(shouldUseDarkColors));
    },
  };
}
