/** The thread pane's width beside the full chat, kept on this Mac (localStorage). */
import { useSyncExternalStore } from "react";
import { THREAD_WIDTH } from "../shared/thread-width";

export const { min: THREAD_MIN, max: THREAD_MAX, default: THREAD_DEFAULT } = THREAD_WIDTH;
export const THREAD_WIDTH_KEY = "axe-desktop.thread-width";

export const clampThreadWidth = (w: number) => Math.round(Math.min(THREAD_MAX, Math.max(THREAD_MIN, w)));

/** Storage off or full: the width lasts for this session only. */
let session: number | null = null;
const subs = new Set<() => void>();

export function threadWidth(): number {
  try {
    const v = Number(localStorage.getItem(THREAD_WIDTH_KEY));
    if (Number.isFinite(v) && v > 0) return clampThreadWidth(v);
  } catch {
    // Storage off.
  }
  return session ?? THREAD_DEFAULT;
}

export function setThreadWidth(w: number) {
  const width = clampThreadWidth(w);
  session = null;
  try {
    localStorage.setItem(THREAD_WIDTH_KEY, String(width));
  } catch {
    session = width;
  }
  subs.forEach((f) => f());
}

export function useThreadWidth(): number {
  return useSyncExternalStore((f) => (subs.add(f), () => subs.delete(f)), threadWidth, threadWidth);
}
