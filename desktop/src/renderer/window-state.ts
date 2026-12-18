/**
 * Native window chrome state as Main reports it: whether the window is in
 * native fullscreen and whether the top chrome strip must reserve space at its
 * start for macOS traffic lights.
 */
import { useEffect, useState } from "react";
import type { WindowState } from "../shared/ipc";
import { useAxe } from "./api";

const DEFAULT_WINDOW_STATE: WindowState = { fullscreen: false, trafficLightsInset: true };

const sameWindowState = (a: WindowState, b: WindowState) =>
  a.fullscreen === b.fullscreen && a.trafficLightsInset === b.trafficLightsInset;

export function useWindowState(): WindowState {
  const api = useAxe();
  const [state, setState] = useState<WindowState>(DEFAULT_WINDOW_STATE);
  useEffect(() => {
    let live = true;
    const apply = (next: WindowState | undefined) => {
      if (!live || !next) return;
      setState((cur) => (sameWindowState(cur, next) ? cur : next));
    };
    const off = api.onWindowState?.(apply);
    void api.getWindowState?.().then(apply);
    return () => {
      live = false;
      off?.();
    };
  }, [api]);
  return state;
}
