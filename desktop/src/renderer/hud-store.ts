/**
 * The companion store (Zustand; server data lives in TanStack Query): one
 * companion surface in one of four forms, `pill`, `card`, `focus` (the
 * large floating card) and `side` (docked beside the workspace on
 * `side`, `width` px wide), and the layers over it.
 *
 * Keys (hud.tsx): ⌘B docks a floating form and floats the side back to
 * `lastFloat` (Card, or Focus if it was Focus); ⌘⇧F toggles Card and
 * Focus (from the Pill: Focus; docked: nothing); ⌘. takes control back
 * from an agent (`takeOver`). Esc closes only the topmost layer, in this
 * order: lightbox, ⌘K, a voice recording, the thread, Focus (back to
 * Card), Card (back to the Pill). Docked, Esc closes only the thread. Each
 * open layer also marks itself in the DOM with `data-axe-layer`.
 *
 * `composerFocus` is a chat (or thread) whose composer takes focus the
 * next time it renders for that chat: set when a chat is picked (⌘K, the
 * Bot Picker, a new bot), consumed by that `Composer`. So focus lands once
 * the chat's composer is on screen, however long the chat takes to show,
 * and after ⌘K has closed (its focus return runs first). Opening another
 * chat drops it.
 */
import { createContext, useContext } from "react";
import { createStore, useStore, type StoreApi } from "zustand";
import { SIDE_WIDTH, type CompanionSide } from "../shared/profiles";

export type Form = "pill" | "card" | "focus" | "side";
export type FloatForm = "card" | "focus";
export type Layer = "lightbox" | "cmdk" | "recording" | "thread" | "focus" | "card";

export const clampWidth = (w: number) => Math.round(Math.min(SIDE_WIDTH.max, Math.max(SIDE_WIDTH.min, w)));

export type HudState = {
  form: Form;
  /** The floating form ⌘B floats the side back to. */
  lastFloat: FloatForm;
  side: CompanionSide;
  width: number;
  /** The side is being dragged to a new width: no glide, pointer-exact. */
  resizing: boolean;
  chatId: number | null;
  threadId: number | null;
  cmdk: boolean;
  composerFocus: number | null;
  lightbox: { src: string; name: string } | null;
  recording: boolean;
  /** Bumped when Esc cancels a recording. */
  cancelRecording: number;
  /** From the Pill: the Card. Other forms stay. */
  open(): void;
  /** Back to the Pill. */
  collapse(): void;
  /** ⌘⇧F: Card and Focus (the Pill opens in Focus; docked: nothing). */
  toggleFocus(): void;
  /** ⌘B: dock a floating form, or float the side back to `lastFloat`. */
  toggleDock(): void;
  /** Straight to `form` (remote control's `companion.form`): as the keys
   * would get there, `lastFloat` following a floating form and the Pill
   * collapsing as Esc does. */
  setForm(form: Form): void;
  setSide(side: CompanionSide): void;
  setWidth(width: number): void;
  setResizing(on: boolean): void;
  /** ⌘.: ends an agent's control of the window. Remote control is not
   * built yet, so there is nothing to end: false. The seam for it. */
  takeOver(): boolean;
  setChat(id: number | null): void;
  openThread(id: number): void;
  closeThread(): void;
  /** Focuses chat (or thread) `id`'s composer once it renders; null drops it. */
  focusComposer(id: number | null): void;
  setCmdk(open: boolean): void;
  setLightbox(l: { src: string; name: string } | null): void;
  setRecording(on: boolean): void;
  /** Closes the topmost layer; which one, or null when there is none. */
  escape(): Layer | null;
};

export function createHud(init: Partial<Pick<HudState, "form" | "lastFloat" | "side" | "width" | "chatId" | "threadId">> = {}) {
  return createStore<HudState>()((set, get) => ({
    form: "card",
    lastFloat: "card",
    side: "right",
    width: SIDE_WIDTH.default,
    resizing: false,
    chatId: null,
    threadId: null,
    cmdk: false,
    composerFocus: null,
    lightbox: null,
    recording: false,
    cancelRecording: 0,
    ...init,
    open: () => set((s) => (s.form === "pill" ? { form: "card" } : {})),
    collapse: () => set({ form: "pill", cmdk: false, lightbox: null }),
    toggleFocus: () =>
      set((s) => {
        if (s.form === "side") return {};
        const form = s.form === "focus" ? "card" : "focus";
        return { form, lastFloat: form };
      }),
    toggleDock: () =>
      set((s) => (s.form === "side" ? { form: s.lastFloat } : { form: "side", lastFloat: s.form === "focus" ? "focus" : "card" })),
    setForm: (form) => {
      const s = get();
      if (s.form === form) return;
      if (form === "pill") return s.collapse();
      if (form === "side") return set({ form, lastFloat: s.form === "focus" ? "focus" : s.form === "card" ? "card" : s.lastFloat });
      set({ form, lastFloat: form });
    },
    setSide: (side) => set({ side }),
    setWidth: (width) => set({ width: clampWidth(width) }),
    setResizing: (resizing) => set({ resizing }),
    takeOver: () => false,
    setChat: (id) => set((s) => (s.chatId === id ? {} : { chatId: id, threadId: null, composerFocus: null })),
    openThread: (id) => set({ threadId: id }),
    closeThread: () => set({ threadId: null }),
    focusComposer: (composerFocus) => set({ composerFocus }),
    setCmdk: (open) => set({ cmdk: open }),
    setLightbox: (lightbox) => set({ lightbox }),
    setRecording: (recording) => set({ recording }),
    escape: () => {
      const s = get();
      if (s.lightbox) return set({ lightbox: null }), "lightbox";
      if (s.cmdk) return set({ cmdk: false }), "cmdk";
      if (s.recording) return set({ recording: false, cancelRecording: s.cancelRecording + 1 }), "recording";
      if (s.form === "pill") return null;
      if (s.threadId !== null) return set({ threadId: null }), "thread";
      if (s.form === "side") return null;
      if (s.form === "focus") return set({ form: "card", lastFloat: "card" }), "focus";
      return set({ form: "pill" }), "card";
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
