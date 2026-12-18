/**
 * The companion store (Zustand; server data lives in TanStack Query): one
 * companion surface in one of four forms, `pill`, `focus` (the default wide
 * floating chat), `full` (full available app content area with left chat list)
 * and `side` (docked beside the workspace on `side`, `width` px wide), and the
 * layers over it. Legacy saved `"card"` state maps safely to `"focus"`.
 *
 * Keys (hud.tsx): ⌘B docks a floating form and floats the side back to
 * `lastFloat` (Focus, or Full if it was Full); ⌘⇧F toggles Focus and
 * Full (from the Pill: Full; docked: nothing); ⌘. takes control back
 * from an agent (`takeOver`). Esc closes only the topmost layer, in this
 * order: lightbox, ⌘K, a voice recording, a reply being written (its
 * quote chip), the thread, Full (back to Focus), Focus (back to the Pill).
 * Docked, Esc closes only the reply and the thread. Each
 * open layer also marks itself in the DOM with `data-axe-layer`.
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
 *
 * `threadDraft` is a thread not created yet (task 3826): Reply in thread on
 * a message without one opens the pane on its root message with an empty
 * composer, and nothing is stored until the first send creates the thread
 * (then `openThread` takes over). Closing it, or opening another chat,
 * leaves nothing behind.
 */
import { createContext, useContext } from "react";
import type { ChatMessage } from "../shared/api-types";
import { createStore, useStore, type StoreApi } from "zustand";
import { RAIL_WIDTH, SIDE_WIDTH, type CompanionSide } from "../shared/profiles";

export type Form = "pill" | "focus" | "full" | "side";
export type FloatForm = "focus" | "full";
/** Legacy persisted or caller-supplied form names accepted for safe migration. */
export type LegacyForm = Form | "card";
export type Layer = "lightbox" | "cmdk" | "recording" | "title_popover" | "reply" | "thread" | "full" | "focus";
export type LightboxItem = { src: string; name: string; download?: boolean };
/** One-shot placement intent when ⌘K is opened from a canvas split trigger (`⌘D` / `⌘⇧D` / pane header). */
export type CmdkPlacementIntent = {
  anchorPaneId: string;
  position: "right" | "bottom";
  token: number;
};

/** Maps any form (including legacy small-modal `"card"`) safely to a current `Form`. */
export function normalizeForm(v: unknown): Form {
  if (v === "pill" || v === "focus" || v === "full" || v === "side") return v;
  return "focus";
}

/** Maps any floating form (including legacy `"card"`) safely to a current `FloatForm`. */
export function normalizeFloatForm(v: unknown): FloatForm {
  return v === "full" ? "full" : "focus";
}

export const clampWidth = (w: number) => Math.round(Math.min(SIDE_WIDTH.max, Math.max(SIDE_WIDTH.min, w)));
export const clampRailWidth = (w: number, max: number = RAIL_WIDTH.max) => {
  const hi = Math.max(RAIL_WIDTH.min, Math.min(RAIL_WIDTH.max, Math.round(max)));
  return Math.round(Math.min(hi, Math.max(RAIL_WIDTH.min, w)));
};

export type HudState = {
  form: Form;
  /** The floating form ⌘B floats the side back to. */
  lastFloat: FloatForm;
  side: CompanionSide;
  width: number;
  /** The side is being dragged to a new width: no glide, pointer-exact. */
  resizing: boolean;
  /** Full-area left sidebar width (px), persisted per profile. */
  railWidth: number;
  /** Full-area left sidebar is being dragged: no transition, pointer-exact. */
  railResizing: boolean;
  chatId: number | null;
  threadId: number | null;
  /** The root message (in chat `chatId`) of a thread being drafted. */
  threadDraft: number | null;
  /** Full-area wide docked left sidebar collapsed state. */
  railCollapsed: boolean;
  /** Full-area narrow overlay left sidebar open state. */
  narrowRailOpen: boolean;
  /** Anchored local chat/thread title popover open state. */
  titlePopoverOpen: boolean;
  cmdk: boolean;
  /** Transient one-shot split placement intent for the current ⌘K invocation (cleared on commit/dismiss/reset). */
  cmdkIntent: CmdkPlacementIntent | null;
  composerFocus: number | null;
  lightbox: LightboxItem | null;
  recording: boolean;
  /** The message chat `chat`'s composer replies to. */
  reply: { chat: number; message: ChatMessage } | null;
  /** Bumped when Esc cancels a recording. */
  cancelRecording: number;
  /** From the Pill: the wide Focus view. Other forms stay. */
  open(): void;
  /** Back to the Pill. */
  collapse(): void;
  /** ⌘⇧F: Focus (wide) and Full area (the Pill opens in Full; docked: nothing). */
  toggleFocus(): void;
  /** ⌘B: dock a floating form, or float the side back to `lastFloat`. */
  toggleDock(): void;
  /** Straight to `form` (remote control's `companion.form`): as the keys
   * would get there, `lastFloat` following a floating form and the Pill
   * collapsing as Esc does. Legacy `"card"` maps safely to `"focus"`. */
  setForm(form: LegacyForm): void;
  setSide(side: CompanionSide): void;
  setWidth(width: number): void;
  setResizing(on: boolean): void;
  setRailWidth(width: number): void;
  setRailResizing(on: boolean): void;
  /** ⌘.: ends an agent's control of the window. Remote control is not
   * built yet, so there is nothing to end: false. The seam for it. */
  takeOver(): boolean;
  setChat(id: number | null): void;
  openThread(id: number): void;
  /** Opens a draft thread on message `root` of the current chat: nothing stored yet. */
  draftThread(root: number): void;
  closeThread(): void;
  /** Focuses chat (or thread) `id`'s composer once it renders; null drops it. */
  focusComposer(id: number | null): void;
  setCmdk(open: boolean): void;
  /** Opens global ⌘K search with a one-shot split placement intent anchored to `anchorPaneId`. */
  openCmdkForSplit(anchorPaneId: string, position: "right" | "bottom"): void;
  /** Clears any active split placement intent without toggling ⌘K visibility. */
  clearCmdkIntent(): void;
  toggleRail(narrow: boolean): void;
  setRailCollapsed(collapsed: boolean): void;
  setNarrowRailOpen(open: boolean): void;
  setTitlePopoverOpen(open: boolean): void;
  setLightbox(l: LightboxItem | null): void;
  setRecording(on: boolean): void;
  /** Replies to `message` in its chat `chat` (and focuses that composer); null cancels. */
  replyTo(chat: number, message: ChatMessage | null): void;
  /** Closes the topmost layer; which one, or null when there is none. */
  escape(): Layer | null;
};

export type HudInit = Partial<Omit<Pick<HudState, "side" | "width" | "railWidth" | "chatId" | "threadId">, never>> & {
  form?: LegacyForm;
  lastFloat?: FloatForm | "card";
};

export function createHud(init: HudInit = {}) {
  const form = init.form !== undefined ? normalizeForm(init.form) : "focus";
  const lastFloat =
    init.lastFloat !== undefined ? normalizeFloatForm(init.lastFloat) : form === "full" ? "full" : "focus";
  let intentToken = 0;
  return createStore<HudState>()((set, get) => ({
    form,
    lastFloat,
    side: init.side ?? "right",
    width: init.width !== undefined ? clampWidth(init.width) : SIDE_WIDTH.default,
    resizing: false,
    railWidth: init.railWidth !== undefined ? clampRailWidth(init.railWidth) : RAIL_WIDTH.default,
    railResizing: false,
    chatId: init.chatId ?? null,
    threadId: init.threadId ?? null,
    threadDraft: null,
    railCollapsed: false,
    narrowRailOpen: false,
    titlePopoverOpen: false,
    cmdk: false,
    cmdkIntent: null,
    composerFocus: null,
    lightbox: null,
    recording: false,
    reply: null,
    cancelRecording: 0,
    open: () => set((s) => (s.form === "pill" ? { form: "focus", lastFloat: "focus" } : {})),
    collapse: () => set({ form: "pill", cmdk: false, cmdkIntent: null, lightbox: null, titlePopoverOpen: false, narrowRailOpen: false }),
    toggleFocus: () =>
      set((s) => {
        if (s.form === "side") return {};
        const next: FloatForm = s.form === "full" ? "focus" : "full";
        return { form: next, lastFloat: next, titlePopoverOpen: false, narrowRailOpen: false };
      }),
    toggleDock: () =>
      set((s) =>
        s.form === "side"
          ? { form: s.lastFloat, titlePopoverOpen: false, narrowRailOpen: false }
          : { form: "side", lastFloat: s.form === "full" ? "full" : "focus", titlePopoverOpen: false, narrowRailOpen: false },
      ),
    setForm: (raw) => {
      const next = normalizeForm(raw);
      const s = get();
      if (s.form === next) return;
      if (next === "pill") return s.collapse();
      if (next === "side")
        return set({
          form: next,
          lastFloat: s.form === "full" ? "full" : s.form === "focus" ? "focus" : s.lastFloat,
          titlePopoverOpen: false,
          narrowRailOpen: false,
        });
      set({ form: next, lastFloat: next, titlePopoverOpen: false, narrowRailOpen: false });
    },
    setSide: (side) => set({ side }),
    setWidth: (width) => set({ width: clampWidth(width) }),
    setResizing: (resizing) => set({ resizing }),
    setRailWidth: (railWidth) => set({ railWidth: clampRailWidth(railWidth) }),
    setRailResizing: (railResizing) => set({ railResizing }),
    takeOver: () => false,
    setChat: (id) =>
      set((s) => (s.chatId === id ? {} : { chatId: id, threadId: null, threadDraft: null, composerFocus: null, reply: null, titlePopoverOpen: false })),
    openThread: (id) => set({ threadId: id, threadDraft: null, titlePopoverOpen: false }),
    draftThread: (root) => set({ threadId: null, threadDraft: root, titlePopoverOpen: false }),
    closeThread: () => set((s) => ({ threadId: null, threadDraft: null, ...(s.reply && s.reply.chat === s.threadId ? { reply: null } : {}) })),
    focusComposer: (composerFocus) => set({ composerFocus }),
    setCmdk: (open) => set((s) => ({ cmdk: open, cmdkIntent: null, ...(open && s.titlePopoverOpen ? { titlePopoverOpen: false } : {}) })),
    openCmdkForSplit: (anchorPaneId, position) =>
      set((s) => ({
        cmdk: true,
        cmdkIntent: { anchorPaneId, position, token: ++intentToken },
        ...(s.titlePopoverOpen ? { titlePopoverOpen: false } : {}),
      })),
    clearCmdkIntent: () => set({ cmdkIntent: null }),
    toggleRail: (narrow) =>
      set((s) => (narrow ? { narrowRailOpen: !s.narrowRailOpen } : { railCollapsed: !s.railCollapsed })),
    setRailCollapsed: (railCollapsed) => set({ railCollapsed }),
    setNarrowRailOpen: (narrowRailOpen) => set({ narrowRailOpen }),
    setTitlePopoverOpen: (titlePopoverOpen) => set({ titlePopoverOpen }),
    setLightbox: (lightbox) => set({ lightbox }),
    setRecording: (recording) => set({ recording }),
    replyTo: (chat, message) => {
      if (message) set({ reply: { chat, message }, composerFocus: chat });
      else set((s) => (s.reply?.chat === chat ? { reply: null } : {}));
    },
    escape: () => {
      const s = get();
      if (s.lightbox) return set({ lightbox: null }), "lightbox";
      if (s.cmdk) return set({ cmdk: false, cmdkIntent: null }), "cmdk";
      if (s.recording) return set({ recording: false, cancelRecording: s.cancelRecording + 1 }), "recording";
      if (s.titlePopoverOpen) return set({ titlePopoverOpen: false }), "title_popover";
      if (s.form === "pill") return null;
      if (s.reply) return set({ reply: null }), "reply";
      if (s.threadId !== null || s.threadDraft !== null) return s.closeThread(), "thread";
      if (s.form === "side") return null;
      if (s.form === "full") return set({ form: "focus", lastFloat: "focus" }), "full";
      return set({ form: "pill" }), "focus";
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
