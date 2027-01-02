/**
 * The companion store (Zustand; server data lives in TanStack Query): one
 * companion surface in one of three forms, `hidden` (truly hidden with no
 * floating HUD or canvas gutter), `side` (docked beside the workspace on
 * `side`, `width` px wide, first-run default) and `full` (padded rounded
 * full-area chat with left chat list), and the layers over it.
 *
 * Keys (hud.tsx & Main `before-input-event`):
 * - `Cmd+B` / `Ctrl+B`: `side | full -> hidden` (preserving `lastExpanded`),
 *   `hidden -> lastExpanded` (`side` or `full`, with composer focus).
 * - `Cmd+Shift+B` / `Ctrl+Shift+B`: `side -> full`, `full -> side`,
 *   `hidden -> full`.
 * - `Cmd+.` / `Ctrl+.`: takes control back from an agent (`takeOver`).
 * - `Esc`: closes only the topmost layer, in this order: preview modal, ⌘K, a voice
 *   recording, a title popover (`overlayLayerOpen`), then the Full chat
 *   list's thread page (`chat-rail.tsx`) or the narrow chat list overlay,
 *   then a reply being written (its quote chip), a focused thread (back
 *   beside the main chat), the thread, Full (returns to Side chat). Docked
 *   or hidden, Esc never hides chat. Below the layers Esc is a chat surface
 *   key: with the canvas focused it is the canvas's (`key-scope.ts`).
 * Each open layer also marks itself in the DOM with `data-axe-layer`.
 *
 * `composerFocus` is a chat (or thread) whose composer takes focus the
 * next time it renders for that chat: set when a chat is picked (⌘K, the
 * Bot Picker, a new bot), consumed by that `Composer`. So focus lands once
 * the chat's composer is on screen, however long the chat takes to show,
 * and after ⌘K has closed (its focus return runs first). Opening another
 * chat drops it.
 *
 * `threadDraft` is `"tour"` while the tour (tour.ts) has asked nothing yet: its
 * pane shows the tour's card alone, and the first message makes the thread.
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
 *
 * `threadFocus` (task 4197): in Full, the thread bar's focus button gives
 * the open thread the whole chat area; the main chat stays mounted under it
 * (scroll and draft kept). Pressing it again, Esc or closing the thread
 * returns to the side-by-side layout; going to another thread, of this chat
 * or another (`showChat`), keeps it. It is kept with the open thread
 * (`ui-state.ts`) and has no effect in Side, where the thread already
 * replaces the main chat.
 *
 * `railPage` (task 4236): the Full chat list's pushed thread page (a bot's
 * `All N threads` view) with its filter text and archived toggle. The list
 * only mounts in Full, so it lives here to survive Full -> Side -> Full and
 * hide -> show (⌘⇧B, ⌘B, the top-bar button); Back or Esc clears it. It is
 * kept per profile (`profileId`) and is not persisted across reloads.
 */
import { createContext, useContext } from "react";
import type { RunSource } from "@axe-os/data-hub";
import type { ChatMessage } from "../shared/api-types";
import type { NoticeInput, SEARCH_FILTERS } from "@axe-os/client-core";
import type { ChatShortcutCommand } from "../shared/shortcuts";
import { createStore, useStore, type StoreApi } from "zustand";
import { INBOX_RAIL_WIDTH, RAIL_WIDTH, SIDE_WIDTH, type CompanionSide } from "../shared/profiles";
import type { Tour } from "./tour";

type SearchFilter = (typeof SEARCH_FILTERS)[number];
export type Form = "hidden" | "full" | "side";
export type ExpandedForm = "full" | "side";
export type Layer = "preview" | "cmdk" | "recording" | "title_popover" | "reply" | "thread_focus" | "thread" | "full";
/** How a pane starts beyond its bindings: its config and UI state (a task's tab and selected run). */
export type PaneView = { config?: Record<string, unknown>; uiState?: Record<string, unknown> };
export type PreviewModalItem =
  | { kind: "doc"; path: string; version?: string; target: string }
  | { kind: "task"; taskId: number; view?: PaneView; target: string }
  | { kind: "service"; name: string; view?: PaneView; target: string }
  | { kind: "routine"; routineId: number; target: string }
  | { kind: "notice"; title?: string; notices: readonly NoticeInput[] }
  | { kind: "run"; source: RunSource; runId: number; view?: PaneView; target: string }
  | { kind: "blob"; sha256: string; name?: string; target: string }
  | { kind: "browser"; url?: string; tunnelId?: string; target: string }
  /** A store widget (`widget:<id>`), mounted live in the sandbox while the modal is open. */
  | { kind: "widget"; widgetId: string; target: string }
  | { kind: "local_image"; src: string; name: string; download?: boolean };
/** One-shot placement intent when ⌘K is opened from a canvas split trigger (`⌘D` / `⌘⇧D` / pane header). */
export type CmdkPlacementIntent = {
  anchorPaneId: string;
  position: "right" | "bottom";
  token: number;
};

/** Below this window width the full chat's list lies over the chat instead of beside it. */
export const FULL_RAIL_MIN_WIDTH = 760;
export const narrowFull = () => innerWidth < FULL_RAIL_MIN_WIDTH;

export type RailTab = "bots" | "inbox";

export const clampWidth = (w: number) => Math.round(Math.min(SIDE_WIDTH.max, Math.max(SIDE_WIDTH.min, w)));
export const clampRailWidth = (w: number, max: number = RAIL_WIDTH.max) => {
  const hi = Math.max(RAIL_WIDTH.min, Math.min(RAIL_WIDTH.max, Math.round(max)));
  return Math.round(Math.min(hi, Math.max(RAIL_WIDTH.min, w)));
};
export const clampInboxRailWidth = (w: number, max: number = INBOX_RAIL_WIDTH.max) => {
  const hi = Math.max(INBOX_RAIL_WIDTH.min, Math.min(INBOX_RAIL_WIDTH.max, Math.round(max)));
  return Math.round(Math.min(hi, Math.max(INBOX_RAIL_WIDTH.min, w)));
};

/** The Full chat list's open thread page and its filter (see `railPage` above). */
export type RailPage = {
  profileId: string | null;
  parentChatId: number;
  parentTitle: string;
  total: number;
  q: string;
  includeArchived: boolean;
};

export type HudState = {
  form: Form;
  /** The expanded form a hidden chat opens back to (default `"side"`). */
  lastExpanded: ExpandedForm;
  side: CompanionSide;
  width: number;
  /** The side is being dragged to a new width: no glide, pointer-exact. */
  resizing: boolean;
  /** Full-area left sidebar width (px), persisted per profile. */
  railWidth: number;
  /** Full-area left sidebar width while Inbox is open (px), persisted per profile. */
  inboxRailWidth: number;
  /** Which list the Full-area left sidebar shows (`bots` or `inbox`). */
  railTab: RailTab;
  /** Highlighted group key in the Inbox list. */
  inboxSelectedGroup: string | null;
  /** Group key currently opened from the Inbox (for E archive-and-next & U mark-unread-and-close). */
  inboxOpenedGroup: string | null;
  /** Whether the Inbox panel is showing the Archived list. */
  inboxArchivedView: boolean;
  /** Group keys currently unfolded as inline stacks in the Inbox list. */
  inboxUnfoldedGroups: ReadonlySet<string>;
  /** Chat id whose automatic markRead is temporarily suppressed after marking it unread (when no other chat can take its place). */
  suppressAutoReadChatId: number | null;
  /** Item opened via remote control (`inbox.open`): stays unread until the owner uses the window. */
  pendingRcRead: { group: string; upto: number; chatId: number | null } | null;
  /** Remembered scrollTop of the Inbox list while switching tabs. */
  inboxScrollTop: number;
  /** Full-area left sidebar is being dragged: no transition, pointer-exact. */
  railResizing: boolean;
  chatId: number | null;
  threadId: number | null;
  /** The root message (in chat `chatId`) of a thread being drafted; `"tour"`:
   * the tour's, which has no message yet. */
  threadDraft: number | "tour" | null;
  /** Full: the open thread takes the whole chat area, the main chat hidden
   * (kept mounted). Ends when the thread closes or the chat changes. */
  threadFocus: boolean;
  /** Full-area wide docked left sidebar collapsed state. */
  railCollapsed: boolean;
  /** A new profile that has only its first chat (`shared/fresh-ui-state.ts`):
   * that chat greets, and the list opens by itself with the second one. */
  fresh: boolean;
  /** Full-area narrow overlay left sidebar open state. */
  narrowRailOpen: boolean;
  /** Full chat list's open thread page (null: the list's home). */
  railPage: RailPage | null;
  /** Anchored local chat/thread title popover open state. */
  titlePopoverOpen: boolean;
  cmdk: boolean;
  /** Transient one-shot split placement intent for the current ⌘K invocation (cleared on commit/dismiss/reset). */
  cmdkIntent: CmdkPlacementIntent | null;
  /** The current ⌘K invocation is a "new tab" pick (⌘T / File → New Tab / tab rail +): the
   * picked item opens in a new canvas tab, and dismissing creates nothing. */
  cmdkNewTab: boolean;
  /** What the current ⌘K was opened to look for (remote control's `search.open`). */
  cmdkQuery: { text: string; filter: SearchFilter | null; n: number } | null;
  /** The "Canvas layouts" dialog is open. */
  layouts: boolean;
  composerFocus: number | null;
  preview: PreviewModalItem | null;
  recording: boolean;
  /** The message chat `chat`'s composer replies to. */
  reply: { chat: number; message: ChatMessage } | null;
  /** Scroll chat (or thread) `chat` to a message, as remote control asked. */
  jump: { chat: number; id: number; n: number } | null;
  /** What remote control points at (components/rc-point.tsx). */
  pointer: { at: string; caption: string | null; seconds: number; n: number; own?: boolean } | null;
  /** The tour (`/onboard`, tour.ts), running or stopped; kept over a restart. */
  tour: Tour | null;
  /** Bumped when Esc cancels a recording. */
  cancelRecording: number;
  /** From `hidden`: reveal chat in `lastExpanded` (default `"side"`). Visible forms stay. */
  open(): void;
  /** Hide the companion surface completely while preserving chat/thread/draft/scroll state. */
  hide(): void;
  /** `Cmd+B` / `Ctrl+B`: `side | full -> hidden` (preserving `lastExpanded`), `hidden -> lastExpanded`. Returns the resulting form. */
  toggleChatVisibility(): Form;
  /** `Cmd+Shift+B` / `Ctrl+Shift+B`: `side -> full`, `full -> side`, `hidden -> full`. */
  toggleFull(): void;
  /** Straight to `form` (remote control's `companion.form`): `lastExpanded`
   * follows visible forms; `"hidden"` hides as `hide()` does. */
  setForm(form: Form): void;
  setSide(side: CompanionSide): void;
  setWidth(width: number): void;
  setResizing(on: boolean): void;
  setRailWidth(width: number): void;
  setInboxRailWidth(width: number): void;
  setRailTab(tab: RailTab): void;
  /** Reveals the companion if hidden, ensures the rail is visible in full mode, and switches to Inbox. */
  openInbox(): void;
  setInboxSelectedGroup(group: string | null): void;
  setInboxOpenedGroup(group: string | null): void;
  setInboxArchivedView(on: boolean): void;
  toggleInboxUnfolded(group: string): void;
  setInboxUnfolded(group: string, open: boolean): void;
  setSuppressAutoReadChatId(chatId: number | null): void;
  setPendingRcRead(pending: { group: string; upto: number; chatId: number | null } | null): void;
  setInboxScrollTop(top: number): void;
  setRailResizing(on: boolean): void;
  /** ⌘.: ends an agent's control of the window. Remote control is not
   * built yet, so there is nothing to end: false. The seam for it. */
  takeOver(): boolean;
  setChat(id: number | null): void;
  openThread(id: number): void;
  /** Shows chat `chat` with its thread `thread` open, or alone (null). From a
   * focused thread, a thread of any chat stays focused. */
  showChat(chat: number, thread: number | null): void;
  /** Opens a draft thread on message `root` of the current chat: nothing stored yet. */
  draftThread(root: number | "tour"): void;
  setTour(tour: Tour | null): void;
  closeThread(): void;
  /** Full only: the open thread takes the whole chat area (true) or sits beside the main chat. */
  setThreadFocus(on: boolean): void;
  /** Focuses chat (or thread) `id`'s composer once it renders; null drops it. */
  focusComposer(id: number | null): void;
  setCmdk(open: boolean): void;
  /** Opens ⌘K on `text`, typed for the owner, under `filter`. */
  searchFor(text: string, filter: SearchFilter | null): void;
  setLayouts(open: boolean): void;
  /** Opens global ⌘K search with a one-shot split placement intent anchored to `anchorPaneId`. */
  openCmdkForSplit(anchorPaneId: string, position: "right" | "bottom"): void;
  /** Opens global ⌘K search whose pick opens in a new canvas tab (`cmdkNewTab`). */
  openCmdkForNewTab(): void;
  /** Clears any active split or new-tab intent without toggling ⌘K visibility. */
  clearCmdkIntent(): void;
  toggleRail(narrow: boolean): void;
  setRailCollapsed(collapsed: boolean): void;
  setNarrowRailOpen(open: boolean): void;
  /** Opens (or with null closes) the Full chat list's thread page. */
  setRailPage(page: RailPage | null): void;
  /** Updates the open thread page's filter text or archived toggle. */
  patchRailPage(patch: Partial<Pick<RailPage, "q" | "includeArchived">>): void;
  setTitlePopoverOpen(open: boolean): void;
  setPreview(p: PreviewModalItem | null): void;
  setRecording(on: boolean): void;
  /** Replies to `message` in its chat `chat` (and focuses that composer); null cancels. */
  replyTo(chat: number, message: ChatMessage | null): void;
  jumpTo(chat: number, id: number): void;
  /** Points at a control for `seconds`; null ends it. `own`: the app does, not a bot. */
  pointAt(p: { at: string; caption: string | null; seconds: number; own?: boolean } | null): void;
  /** Closes the topmost layer; which one, or null when there is none. */
  escape(): Layer | null;
};

export type HudInit = Partial<Omit<Pick<HudState, "side" | "width" | "railWidth" | "inboxRailWidth" | "railTab" | "chatId" | "threadId">, never>> & {
  form?: Form;
  lastExpanded?: ExpandedForm;
};

/** Chat `id` shown alone; what belonged to the last one (its reply, draft, focus) is dropped. */
const otherChat = (id: number | null) =>
  ({ chatId: id, threadId: null, threadDraft: null, threadFocus: false, composerFocus: null, reply: null, titlePopoverOpen: false }) satisfies Partial<HudState>;

export function createHud(init: HudInit = {}) {
  const form = init.form ?? "side";
  const lastExpanded: ExpandedForm = init.lastExpanded ?? (form === "hidden" ? "side" : form);
  let intentToken = 0;
  let searches = 0;
  return createStore<HudState>()((set, get) => ({
    form,
    lastExpanded,
    side: init.side ?? "right",
    width: init.width !== undefined ? clampWidth(init.width) : SIDE_WIDTH.default,
    resizing: false,
    railWidth: init.railWidth !== undefined ? clampRailWidth(init.railWidth) : RAIL_WIDTH.default,
    inboxRailWidth: init.inboxRailWidth !== undefined ? clampInboxRailWidth(init.inboxRailWidth) : INBOX_RAIL_WIDTH.default,
    railTab: init.railTab ?? "bots",
    inboxSelectedGroup: null,
    inboxOpenedGroup: null,
    inboxArchivedView: false,
    inboxUnfoldedGroups: new Set<string>(),
    suppressAutoReadChatId: null,
    pendingRcRead: null,
    inboxScrollTop: 0,
    railResizing: false,
    chatId: init.chatId ?? null,
    threadId: init.threadId ?? null,
    threadDraft: null,
    threadFocus: false,
    railCollapsed: false,
    fresh: false,
    narrowRailOpen: false,
    railPage: null,
    titlePopoverOpen: false,
    cmdk: false,
    cmdkIntent: null, cmdkNewTab: false,
    cmdkQuery: null,
    layouts: false,
    composerFocus: null,
    preview: null,
    recording: false,
    reply: null,
    jump: null,
    pointer: null,
    tour: null,
    cancelRecording: 0,
    open: () =>
      set((s) =>
        s.form === "hidden" ? { form: s.lastExpanded, titlePopoverOpen: false, narrowRailOpen: false } : {},
      ),
    hide: () =>
      set({
        form: "hidden",
        cmdk: false,
        cmdkIntent: null, cmdkNewTab: false,
        preview: null,
        titlePopoverOpen: false,
        narrowRailOpen: false,
      }),
    toggleChatVisibility: () => {
      const s = get();
      if (s.form !== "hidden") {
        s.hide();
        return "hidden";
      }
      const next = s.lastExpanded;
      set({ form: next, titlePopoverOpen: false, narrowRailOpen: false });
      return next;
    },
    toggleFull: () =>
      set((s) => {
        const next: ExpandedForm = s.form === "full" ? "side" : "full";
        return { form: next, lastExpanded: next, titlePopoverOpen: false, narrowRailOpen: false };
      }),
    setForm: (next) => {
      const s = get();
      if (s.form === next) return;
      if (next === "hidden") return s.hide();
      set({ form: next, lastExpanded: next, titlePopoverOpen: false, narrowRailOpen: false });
    },
    setSide: (side) => set({ side }),
    setWidth: (width) => set({ width: clampWidth(width) }),
    setResizing: (resizing) => set({ resizing }),
    setRailWidth: (railWidth) => set({ railWidth: clampRailWidth(railWidth) }),
    setInboxRailWidth: (inboxRailWidth) => set({ inboxRailWidth: clampInboxRailWidth(inboxRailWidth) }),
    setRailTab: (railTab) =>
      set(
        railTab === "bots"
          ? { railTab, inboxOpenedGroup: null, inboxArchivedView: false, pendingRcRead: null }
          : { railTab, titlePopoverOpen: false },
      ),
    openInbox: () =>
      set((s) => {
        const nextForm = s.form === "hidden" ? s.lastExpanded : s.form;
        return {
          form: nextForm,
          railTab: "inbox",
          titlePopoverOpen: false,
          ...(nextForm === "full" ? (narrowFull() ? { narrowRailOpen: true } : { railCollapsed: false }) : {}),
        };
      }),
    setInboxSelectedGroup: (inboxSelectedGroup) => set({ inboxSelectedGroup }),
    setInboxOpenedGroup: (inboxOpenedGroup) => set({ inboxOpenedGroup }),
    setInboxArchivedView: (inboxArchivedView) => set({ inboxArchivedView, inboxUnfoldedGroups: new Set<string>() }),
    toggleInboxUnfolded: (group) =>
      set((s) => {
        const next = new Set(s.inboxUnfoldedGroups);
        if (next.has(group)) next.delete(group);
        else next.add(group);
        return { inboxUnfoldedGroups: next };
      }),
    setInboxUnfolded: (group, open) =>
      set((s) => {
        if (s.inboxUnfoldedGroups.has(group) === open) return {};
        const next = new Set(s.inboxUnfoldedGroups);
        if (open) next.add(group);
        else next.delete(group);
        return { inboxUnfoldedGroups: next };
      }),
    setSuppressAutoReadChatId: (suppressAutoReadChatId) => set({ suppressAutoReadChatId }),
    setPendingRcRead: (pendingRcRead) => set({ pendingRcRead }),
    setInboxScrollTop: (inboxScrollTop) => set({ inboxScrollTop }),
    setRailResizing: (railResizing) => set({ railResizing }),
    takeOver: () => false,
    setChat: (id) => set((s) => (s.chatId === id ? {} : { ...otherChat(id), suppressAutoReadChatId: null })),
    openThread: (id) => set({ threadId: id, threadDraft: null, titlePopoverOpen: false }),
    showChat: (chat, thread) => {
      const s = get();
      const open = s.threadId !== null || s.threadDraft !== null;
      if (thread === null) {
        if (s.chatId !== chat) s.setChat(chat);
        else if (open) s.closeThread();
      } else if (s.chatId === chat) s.openThread(thread);
      // One update, so nothing sees the new chat without its thread.
      else set({ ...otherChat(chat), threadId: thread, threadFocus: open && s.threadFocus });
    },
    draftThread: (root) => set({ threadId: null, threadDraft: root, titlePopoverOpen: false }),
    setTour: (tour) => set({ tour }),
    closeThread: () => set((s) => ({ threadId: null, threadDraft: null, threadFocus: false, ...(s.reply && s.reply.chat === s.threadId ? { reply: null } : {}) })),
    setThreadFocus: (on) => set((s) => (on && s.threadId === null && s.threadDraft === null ? {} : { threadFocus: on })),
    focusComposer: (composerFocus) => set({ composerFocus }),
    searchFor: (text, filter) => {
      get().setCmdk(true);
      set({ cmdkQuery: { text, filter, n: ++searches } });
    },
    setLayouts: (layouts) => set({ layouts }),
    setCmdk: (open) => set((s) => ({ cmdk: open, cmdkQuery: null, cmdkIntent: null, cmdkNewTab: false, ...(open && s.titlePopoverOpen ? { titlePopoverOpen: false } : {}) })),
    openCmdkForSplit: (anchorPaneId, position) =>
      set((s) => ({
        cmdk: true,
        cmdkIntent: { anchorPaneId, position, token: ++intentToken },
        cmdkNewTab: false,
        ...(s.titlePopoverOpen ? { titlePopoverOpen: false } : {}),
      })),
    openCmdkForNewTab: () =>
      set((s) => ({
        cmdk: true,
        cmdkIntent: null,
        cmdkNewTab: true,
        ...(s.titlePopoverOpen ? { titlePopoverOpen: false } : {}),
      })),
    clearCmdkIntent: () => set({ cmdkIntent: null, cmdkNewTab: false }),
    toggleRail: (narrow) =>
      set((s) => (narrow ? { narrowRailOpen: !s.narrowRailOpen } : { railCollapsed: !s.railCollapsed })),
    setRailCollapsed: (railCollapsed) => set({ railCollapsed }),
    setNarrowRailOpen: (narrowRailOpen) => set({ narrowRailOpen }),
    setRailPage: (railPage) => set({ railPage }),
    patchRailPage: (patch) => set((s) => (s.railPage ? { railPage: { ...s.railPage, ...patch } } : {})),
    setTitlePopoverOpen: (titlePopoverOpen) => set({ titlePopoverOpen }),
    setPreview: (preview) => set((s) => ({ preview, ...(preview === null && s.inboxOpenedGroup ? { inboxOpenedGroup: null } : {}) })),
    setRecording: (recording) => set({ recording }),
    replyTo: (chat, message) => {
      if (message) set({ reply: { chat, message }, composerFocus: chat });
      else set((s) => (s.reply?.chat === chat ? { reply: null } : {}));
    },
    jumpTo: (chat, id) => set((s) => ({ jump: { chat, id, n: (s.jump?.n ?? 0) + 1 } })),
    pointAt: (p) => set((s) => ({ pointer: p && { ...p, n: (s.pointer?.n ?? 0) + 1 } })),
    escape: () => {
      const s = get();
      if (s.preview) return set({ preview: null, inboxOpenedGroup: null }), "preview";
      if (s.cmdk) return set({ cmdk: false, cmdkIntent: null, cmdkNewTab: false }), "cmdk";
      if (s.recording) return set({ recording: false, cancelRecording: s.cancelRecording + 1 }), "recording";
      if (s.titlePopoverOpen) return set({ titlePopoverOpen: false }), "title_popover";
      if (s.form === "hidden") return null;
      if (s.reply) return set({ reply: null }), "reply";
      if (s.threadFocus && s.form === "full" && (s.threadId !== null || s.threadDraft !== null))
        return set({ threadFocus: false }), "thread_focus";
      if (s.threadId !== null || s.threadDraft !== null) return s.closeThread(), "thread";
      if (s.form === "side") return null;
      return set({ form: "side", lastExpanded: "side", titlePopoverOpen: false, narrowRailOpen: false }), "full";
    },
  }));
}

/**
 * A layer drawn over the chat and its sidebar is open (preview modal, ⌘K, a
 * voice recording, a title popover): Esc belongs to it (`escape()`) before
 * the sidebar thread page or the narrow chat list underneath.
 */
export function overlayLayerOpen(s: Pick<HudState, "preview" | "cmdk" | "recording" | "titlePopoverOpen">): boolean {
  return !!s.preview || s.cmdk || s.recording || s.titlePopoverOpen;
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

/** Focuses the active chat/thread composer in the companion card when visible. */
export function focusActiveChatComposer(store: HudStore, root: ParentNode = document) {
  const s = store.getState();
  if (s.form === "hidden") return;
  const pane = s.threadId !== null || s.threadDraft !== null ? "thread" : "primary";
  (
    root.querySelector<HTMLElement>(`[data-testid="hud-card"] [data-pane="${pane}"] [data-composer-input]`) ??
    root.querySelector<HTMLElement>('[data-testid="hud-card"] [data-pane="primary"] [data-composer-input]')
  )?.focus();
}

/**
 * Canonical execution for app-scoped chat visibility/layout commands shared by
 * keyboard shortcuts, Electron Main IPC, top-bar buttons, and empty-canvas hints.
 */
export function executeChatCommand(
  command: ChatShortcutCommand,
  store: HudStore,
  opts?: { focusComposer?: () => void; focusHost?: () => void },
): Form {
  const s = store.getState();
  const prev = s.form;
  if (command === "toggle_chat_visibility") {
    const next = s.toggleChatVisibility();
    if (prev === "hidden" && next !== "hidden") {
      opts?.focusHost?.();
      const target = s.threadId ?? s.chatId;
      if (target !== null) s.focusComposer(target);
      requestAnimationFrame(() => {
        if (store.getState().form === "hidden") return;
        if (opts?.focusComposer) opts.focusComposer();
        else focusActiveChatComposer(store);
      });
    }
    return next;
  }
  s.toggleFull();
  const next = store.getState().form;
  if (prev === "hidden" || next === "full") {
    opts?.focusHost?.();
  }
  return next;
}
