/**
 * HUD geometry and layers (Zustand; server data lives in TanStack Query).
 * Esc closes only the topmost layer, in this order: lightbox, ⌘K, a voice
 * recording, the thread, Expanded (back to Compact), Compact (back to the
 * Pill). Each open layer also marks itself in the DOM with `data-axe-layer`.
 */
import { createContext, useContext } from "react";
import { createStore, useStore, type StoreApi } from "zustand";

export type HudMode = "collapsed" | "compact" | "expanded";
export type Layer = "lightbox" | "cmdk" | "recording" | "thread" | "expanded" | "compact";

export type HudState = {
  mode: HudMode;
  chatId: number | null;
  threadId: number | null;
  cmdk: boolean;
  lightbox: { src: string; name: string } | null;
  recording: boolean;
  /** Bumped when Esc cancels a recording. */
  cancelRecording: number;
  open(): void;
  collapse(): void;
  toggleExpand(): void;
  setChat(id: number | null): void;
  openThread(id: number): void;
  closeThread(): void;
  setCmdk(open: boolean): void;
  setLightbox(l: { src: string; name: string } | null): void;
  setRecording(on: boolean): void;
  /** Closes the topmost layer; which one, or null at the Pill. */
  escape(): Layer | null;
};

export function createHud(init: Partial<Pick<HudState, "mode" | "chatId" | "threadId">> = {}) {
  return createStore<HudState>()((set, get) => ({
    mode: "compact",
    chatId: null,
    threadId: null,
    cmdk: false,
    lightbox: null,
    recording: false,
    cancelRecording: 0,
    ...init,
    open: () => set((s) => (s.mode === "collapsed" ? { mode: "compact" } : {})),
    collapse: () => set({ mode: "collapsed", cmdk: false, lightbox: null }),
    toggleExpand: () => set((s) => ({ mode: s.mode === "expanded" ? "compact" : "expanded" })),
    setChat: (id) => set((s) => (s.chatId === id ? {} : { chatId: id, threadId: null })),
    openThread: (id) => set({ threadId: id }),
    closeThread: () => set({ threadId: null }),
    setCmdk: (open) => set({ cmdk: open }),
    setLightbox: (lightbox) => set({ lightbox }),
    setRecording: (recording) => set({ recording }),
    escape: () => {
      const s = get();
      if (s.lightbox) return set({ lightbox: null }), "lightbox";
      if (s.cmdk) return set({ cmdk: false }), "cmdk";
      if (s.recording) return set({ recording: false, cancelRecording: s.cancelRecording + 1 }), "recording";
      if (s.mode === "collapsed") return null;
      if (s.threadId !== null) return set({ threadId: null }), "thread";
      if (s.mode === "expanded") return set({ mode: "compact" }), "expanded";
      return set({ mode: "collapsed" }), "compact";
    },
  }));
}

export type HudStore = StoreApi<HudState>;
export const HudContext = createContext<HudStore | null>(null);

export function useHud<T>(pick: (s: HudState) => T): T {
  const store = useContext(HudContext);
  if (!store) throw new Error("no HudContext");
  return useStore(store, pick);
}

export function useHudStore(): HudStore {
  const store = useContext(HudContext);
  if (!store) throw new Error("no HudContext");
  return store;
}
