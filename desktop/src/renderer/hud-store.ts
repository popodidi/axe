/**
 * HUD geometry and layers (Zustand; server data lives in TanStack Query).
 * Esc closes only the topmost layer, in this order: lightbox, ⌘K, a voice
 * recording, a reply being written (its quote chip), the thread, Expanded
 * (back to Compact), Compact (back to the Pill). Each open layer also
 * marks itself in the DOM with `data-axe-layer`.
 *
 * `composerFocus` is a chat (or thread) whose composer takes focus the
 * next time it renders for that chat: set when a chat is picked (⌘K, the
 * Bot Picker, a new bot), consumed by that `Composer`. So focus lands once
 * the chat's composer is on screen, however long the chat takes to show,
 * and after ⌘K has closed (its focus return runs first). Opening another
 * chat drops it.
 *
 * `reply` is the message a chat's (or thread's) composer is replying to,
 * from a message's Reply action: one at a time, dropped on send, on Esc or
 * ×, on opening another chat, and with its thread when that closes.
 */
import { createContext, useContext } from "react";
import type { ChatMessage } from "../shared/api-types";
import { createStore, useStore, type StoreApi } from "zustand";

export type HudMode = "collapsed" | "compact" | "expanded";
export type Layer = "lightbox" | "cmdk" | "recording" | "reply" | "thread" | "expanded" | "compact";

export type HudState = {
  mode: HudMode;
  chatId: number | null;
  threadId: number | null;
  cmdk: boolean;
  composerFocus: number | null;
  lightbox: { src: string; name: string } | null;
  recording: boolean;
  /** The message chat `chat`'s composer replies to. */
  reply: { chat: number; message: ChatMessage } | null;
  /** Bumped when Esc cancels a recording. */
  cancelRecording: number;
  open(): void;
  collapse(): void;
  toggleExpand(): void;
  setChat(id: number | null): void;
  openThread(id: number): void;
  closeThread(): void;
  /** Focuses chat (or thread) `id`'s composer once it renders; null drops it. */
  focusComposer(id: number | null): void;
  setCmdk(open: boolean): void;
  setLightbox(l: { src: string; name: string } | null): void;
  setRecording(on: boolean): void;
  /** Replies to `message` in its chat `chat` (and focuses that composer); null cancels. */
  replyTo(chat: number, message: ChatMessage | null): void;
  /** Closes the topmost layer; which one, or null at the Pill. */
  escape(): Layer | null;
};

export function createHud(init: Partial<Pick<HudState, "mode" | "chatId" | "threadId">> = {}) {
  return createStore<HudState>()((set, get) => ({
    mode: "compact",
    chatId: null,
    threadId: null,
    cmdk: false,
    composerFocus: null,
    lightbox: null,
    recording: false,
    reply: null,
    cancelRecording: 0,
    ...init,
    open: () => set((s) => (s.mode === "collapsed" ? { mode: "compact" } : {})),
    collapse: () => set({ mode: "collapsed", cmdk: false, lightbox: null }),
    toggleExpand: () => set((s) => ({ mode: s.mode === "expanded" ? "compact" : "expanded" })),
    setChat: (id) => set((s) => (s.chatId === id ? {} : { chatId: id, threadId: null, composerFocus: null, reply: null })),
    openThread: (id) => set({ threadId: id }),
    closeThread: () => set((s) => ({ threadId: null, ...(s.reply && s.reply.chat === s.threadId ? { reply: null } : {}) })),
    focusComposer: (composerFocus) => set({ composerFocus }),
    setCmdk: (open) => set({ cmdk: open }),
    setLightbox: (lightbox) => set({ lightbox }),
    setRecording: (recording) => set({ recording }),
    replyTo: (chat, message) => {
      if (message) set({ reply: { chat, message }, composerFocus: chat });
      else set((s) => (s.reply?.chat === chat ? { reply: null } : {}));
    },
    escape: () => {
      const s = get();
      if (s.lightbox) return set({ lightbox: null }), "lightbox";
      if (s.cmdk) return set({ cmdk: false }), "cmdk";
      if (s.recording) return set({ recording: false, cancelRecording: s.cancelRecording + 1 }), "recording";
      if (s.mode === "collapsed") return null;
      if (s.reply) return set({ reply: null }), "reply";
      if (s.threadId !== null) return s.closeThread(), "thread";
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
