/**
 * The companion: one surface above or beside the workspace in three forms
 * (hud-store.ts), the Pill (collapsed HUD), Full (padded full-area chat,
 * default) and Side (docked on the profile's companion side, the workspace
 * yielding), gliding between them on the layout clock (companion-motion.ts;
 * 0 under reduced motion). Docked, the inner edge drags the width
 * (320-560 px), saved to the profile on release.
 * ⌘K opens the global search from anywhere, centered on the window;
 * picking a chat you can write in lands in it with its composer focused
 * (a thread: the thread's), once that composer renders (hud-store.ts
 * `composerFocus`), wherever focus was when ⌘K opened. A read-only pick
 * gives focus back to where it was.
 * ⌘⇧F toggles Full and Side (from the Pill: Full), ⌘B toggles Side and Full
 * (from the Pill: Side), ⌘. takes control back from an agent, Esc closes
 * only the topmost layer (hud-store.ts). Connection trouble shows inside
 * the card; a reconnect keeps what is on screen readable.
 *
 * With no chat yet but bots on the server (onboarding State d), the card
 * opens one: with one unarchived bot it pairs on its own (`POST
 * /api/chats/pair`) and lands in the chat with the composer focused; with
 * more it shows the Bot Picker. ⌘K also lists bots without a chat (the
 * bot list is reread when ⌘K opens or the window takes focus, at most
 * every 30 s through Main's `AxeDataHub`). With
 * no bot at all the card shows the first run (`FirstRun`): pick an AI
 * account and sign in to it; the first bot is then made and its chat opens
 * with the composer focused. A new profile's only chat greets (`fresh`);
 * the chat list opens by itself with the second one.
 *
 * On a local profile (`local`), past onboarding, a server whose node has
 * no runtime that can run work shows "No runtime connected on this Mac"
 * above the chat, with "Connect runtime ↗" to the Portal's Runtimes.
 */
import {
  CAP,
  chatNotOpened,
  chatRailItems,
  chatTitle,
  dropInboxUndo,
  INBOX_UNDO_TOAST_MS,
  popInboxUndo,
  pushInboxUndo,
  type InboxEventModel,
  type InboxOpenTarget,
  type InboxRowModel,
  type InboxUndoEntry,
} from "@axe-os/client-core";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { motionMs, useToast } from "@axe-os/ui";
import { useCompanionLayout, useWindowSize } from "../companion-motion";
import { beginResizeDrag, endResizeDrag } from "../resize-drag";
import { clampInboxRailWidth, clampRailWidth, clampWidth, executeChatCommand, FULL_RAIL_MIN_WIDTH, focusActiveChatComposer, overlayLayerOpen, type RailTab } from "../hud-store";
import { chatOwnsKey, trackKeySurface } from "../key-scope";
import { botsOf, isReadOnly, isThread, renameableBot, unchatted, type Chat, type NewBot } from "../../shared/api-types";
import type { CommandId } from "../../shared/commands";
import type { SettingsSection } from "../../shared/ipc";
import type { BotsPage, SettingsPage } from "../../shared/settings-sections";
import { matchChatShortcut } from "../../shared/shortcuts";
import { unwrap, useAxe } from "../api";
import { useLinkDispatch } from "../canvas/link-context";
import { opensInDefaultBrowser, type AppLinkOptions } from "../link-router";
import { useHubBots, useHubChats, useHubFallback, useHubInbox, useHubRuntimes, useHubTouch } from "../hub-client";
import { runtimeReady } from "../../shared/api-types";
import { INBOX_RAIL_WIDTH, RAIL_WIDTH, SIDE_WIDTH } from "../../shared/profiles";
import type { RcDriveView } from "../../shared/rc";
import { FRAME as FRAME_PX } from "../companion-geometry";
import { useHud, useHudStore } from "../hud-store";
import { useProfiles } from "../profiles";
import { useConnection, useSyncState } from "../use-connection";
import { BotPicker } from "./bot-picker";
import { useBotActions } from "./bot-actions";
import { ChatRail } from "./chat-rail";
import { ChatSurface } from "./chat-surface";
import { Cmdk } from "./cmdk";
import { ConnStateView } from "./conn-state";
import { FirstRun } from "./first-run";
import { InboxHeaderActions, InboxRail, InboxTabSwitch, type WorkingBotStripItem } from "./inbox-rail";
import { PreviewModal } from "./preview-modal";
import { LocalChatSwitcher, ScopedThreadPopover } from "./title-popover";
import { requestRuntimes } from "../settings-request";
import { canResume, newTour, tourControls } from "../tour";
import { TourCard, TourContext } from "./tour";
import styles from "./hud.module.css";

/** The chat to show first: the newest the owner can write in. */
function pickDefault(chats: Chat[], me: string): number | null {
  const own = chats.filter((c) => !isThread(c) && !isReadOnly(c, me) && !c.archived_at);
  return (own[0] ?? chats.find((c) => !isThread(c)))?.id ?? null;
}

/** A local profile's chat with no runtime to run it. */
function RuntimeBanner({ nodeRunning }: { nodeRunning: boolean }) {
  return (
    <div className={styles.notice} role="status" data-testid="runtime-banner">
      <div>
        <strong className={styles.noticeTitle}>No runtime connected on this Mac</strong>
        <p className={styles.noticeText}>
          {nodeRunning ? "Your local node is running, but bots" : "Bots"} cannot execute until a runtime is logged in.
        </p>
      </div>
      <button data-command="settings.open" data-control="notice-open-runtimes" type="button" className={styles.noticeAction} onClick={() => requestRuntimes()}>
        Connect runtime
      </button>
    </div>
  );
}

/** Arrow keys move the docked width this much. */
const WIDTH_STEP = 16;
/** Minimum width reserved for the main chat surface beside a docked full-area sidebar. */
const FULL_MAIN_MIN_WIDTH = 420;
/** Minimum breathing room kept beside a narrow overlay sidebar drawer. */
const NARROW_OVERLAY_MARGIN = 48;

export function Hud({
  profileId,
  theme = "dark",
  previewOccluded = false,
  onSettings,
  onCommand,
  onWidth,
  onRailWidth,
  onInboxRailWidth,
  local = false,
  nodeRunning = false,
  ownNode = null,
  drive,
  flashCompanion = false,
  notice,
}: {
  profileId?: string;
  theme?: "dark" | "light";
  previewOccluded?: boolean;
  /** Opens Settings on a section, or on the one shown last. */
  onSettings?: (section?: SettingsSection, page?: SettingsPage["page"]) => void;
  /** Runs a command picked in ⌘K. */
  onCommand?: (id: CommandId, layout?: string) => void;
  onWidth?: (w: number) => void;
  onRailWidth?: (w: number) => void;
  onInboxRailWidth?: (w: number) => void;
  local?: boolean;
  nodeRunning?: boolean;
  /** The node the app enrolled for this server. */
  ownNode?: string | null;
  drive?: RcDriveView;
  flashCompanion?: boolean;
  /** Full chat: a strip under the chat's header. */
  notice?: React.ReactNode;
} = {}) {
  const api = useAxe();
  const links = useLinkDispatch();
  const toast = useToast();
  const touch = useHubTouch();
  const conn = useConnection();
  const me = conn.principal;
  const store = useHudStore();
  const form = useHud((s) => s.form);
  const side = useHud((s) => s.side);
  const resizing = useHud((s) => s.resizing);
  const railWidth = useHud((s) => s.railWidth);
  const inboxRailWidth = useHud((s) => s.inboxRailWidth);
  const railTab = useHud((s) => s.railTab);
  const inboxSelectedGroup = useHud((s) => s.inboxSelectedGroup);
  const inboxOpenedGroup = useHud((s) => s.inboxOpenedGroup);
  const inboxArchivedView = useHud((s) => s.inboxArchivedView);
  const inboxUnfoldedGroups = useHud((s) => s.inboxUnfoldedGroups);
  const inboxScrollTop = useHud((s) => s.inboxScrollTop);
  const pendingRcRead = useHud((s) => s.pendingRcRead);
  const railResizing = useHud((s) => s.railResizing);
  const sync = useSyncState();
  const chatId = useHud((s) => s.chatId);
  const threadId = useHud((s) => s.threadId);
  const threadDraft = useHud((s) => s.threadDraft);
  const threadFocus = useHud((s) => s.threadFocus);
  const railCollapsed = useHud((s) => s.railCollapsed);
  /** A new profile that has only its first chat. */
  const fresh = useHud((s) => s.fresh);
  const narrowRailOpen = useHud((s) => s.narrowRailOpen);
  const titlePopoverOpen = useHud((s) => s.titlePopoverOpen);
  const cmdk = useHud((s) => s.cmdk);
  const cmdkIntent = useHud((s) => s.cmdkIntent);
  const cmdkNewTab = useHud((s) => s.cmdkNewTab);
  const cmdkQuery = useHud((s) => s.cmdkQuery);
  const preview = useHud((s) => s.preview);
  const jump = useHud((s) => s.jump);
  const connected = conn.status === "connected" || conn.status === "reconnecting";
  const chats = useHubChats();
  const list = useMemo(() => chats.data ?? [], [chats.data]);
  const [pickedThread, setPickedThread] = useState<Chat | null>(null);
  const chat = list.find((c) => c.id === chatId) ?? null;
  const threadFromList = list.find((c) => c.id === threadId) ?? null;
  if (threadFromList && threadFromList !== pickedThread) {
    setPickedThread(threadFromList);
  }
  const thread = threadFromList ?? (pickedThread?.id === threadId ? pickedThread : null);
  const opener = useRef<HTMLElement | null>(null);
  const card = useRef<HTMLDivElement>(null);
  const frame = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const railContainerRef = useRef<HTMLDivElement>(null);
  const railResizerRef = useRef<HTMLDivElement>(null);
  const mainRef = useRef<HTMLDivElement>(null);
  const resizerRef = useRef<HTMLDivElement>(null);
  const titleTriggerRef = useRef<HTMLButtonElement>(null);
  const [refs] = useState(() => ({ frame, content, chat: card, resizer: resizerRef }));
  const win = useWindowSize();
  // The form the chat face is laid out in: hidden keeps the last shown one,
  // so the exit glides the same surface the enter brought in. What depends
  // on the chat really showing (remote-control frames) follows `form`.
  const shown = useCompanionLayout(refs, form, side, store);
  const isFull = shown === "full";
  const isNarrowFull = win.w < FULL_RAIL_MIN_WIDTH;
  useEffect(() => {
    if (narrowRailOpen && (!isFull || !isNarrowFull)) {
      store.getState().setNarrowRailOpen(false);
    }
  }, [narrowRailOpen, isFull, isNarrowFull, store]);
  const hasInboxAbility = conn.capabilities.includes(CAP.inbox);
  const inbox = useHubInbox(hasInboxAbility && connected);
  const inboxEnabled = hasInboxAbility && !(inbox.snap?.status === "ready" && inbox.snap.groups === null);
  const activeRailTab: RailTab = inboxEnabled && railTab === "inbox" ? "inbox" : "bots";
  const archivedInbox = useHubInbox(inboxEnabled && connected && activeRailTab === "inbox" && inboxArchivedView, true);
  const undoStackRef = useRef<InboxUndoEntry[]>([]);
  const undoSeqRef = useRef(0);
  const preInboxChatRef = useRef<{ chatId: number | null; threadId: number | null } | null>(null);
  useEffect(() => {
    undoStackRef.current = [];
  }, [profileId, conn.host]);
  useEffect(() => {
    if (!inboxEnabled && railTab === "inbox") {
      store.getState().setRailTab("bots");
    }
  }, [inboxEnabled, railTab, store]);

  const railDocked = isFull && !isNarrowFull && !railCollapsed;
  const railOverlay = isFull && isNarrowFull && narrowRailOpen;
  const railVisible = railDocked || railOverlay;
  const activeLimits = activeRailTab === "inbox" ? INBOX_RAIL_WIDTH : RAIL_WIDTH;
  const clampActiveRail = activeRailTab === "inbox" ? clampInboxRailWidth : clampRailWidth;
  const rawRailWidth = activeRailTab === "inbox" ? inboxRailWidth : railWidth;
  const effectiveRailMax = Math.min(activeLimits.max, Math.max(activeLimits.min, win.w - FULL_MAIN_MIN_WIDTH));
  const effectiveRailWidth = isNarrowFull
    ? clampActiveRail(rawRailWidth, Math.max(activeLimits.min, win.w - NARROW_OVERLAY_MARGIN))
    : clampActiveRail(rawRailWidth, effectiveRailMax);
  const prevTabWidthRef = useRef<{ tab: RailTab; width: number }>({ tab: activeRailTab, width: effectiveRailWidth });
  useLayoutEffect(() => {
    const railEl = railContainerRef.current;
    railEl?.style.setProperty("--chat-rail-width", `${effectiveRailWidth}px`);
    const prev = prevTabWidthRef.current;
    prevTabWidthRef.current = { tab: activeRailTab, width: effectiveRailWidth };
    if (prev.tab === activeRailTab || !railDocked || isNarrowFull || railResizing) return;
    const delta = prev.width - effectiveRailWidth;
    if (delta === 0) return;
    // Skip CSS width transition on the slot so main lays out once at its target width
    // (no frame-by-frame text reflow), then glide main & resizer on the compositor.
    railEl?.setAttribute("data-tab-switching", "");
    const ms = motionMs("--duration-layout");
    const mainEl = mainRef.current;
    const resEl = railResizerRef.current;
    if (ms <= 0 || !mainEl || typeof mainEl.animate !== "function") {
      railEl?.removeAttribute("data-tab-switching");
      return;
    }
    const easing = getComputedStyle(document.documentElement).getPropertyValue("--ease-layout").trim() || "ease";
    const frames = [{ transform: `translateX(${delta}px)` }, { transform: "none" }];
    const anims: Animation[] = [mainEl.animate(frames, { duration: ms, easing })];
    if (resEl && typeof resEl.animate === "function") {
      anims.push(resEl.animate(frames, { duration: ms, easing }));
    }
    const clear = () => railEl?.removeAttribute("data-tab-switching");
    const timer = window.setTimeout(clear, ms + 20);
    return () => {
      window.clearTimeout(timer);
      for (const a of anims) a.cancel();
      clear();
    };
  }, [effectiveRailWidth, activeRailTab, railDocked, isNarrowFull, railResizing, isFull, chats.data]);

  // Focus handoff: closing the sidebar while focus is inside it returns focus
  // to the outer Sidebar toggle button before inert hides the subtree.
  const prevRailVisible = useRef(railVisible);
  useEffect(() => {
    if (prevRailVisible.current && !railVisible) {
      if (railContainerRef.current?.contains(document.activeElement)) {
        document.querySelector<HTMLButtonElement>('[data-testid="chat-list-toggle"]')?.focus();
      }
    }
    prevRailVisible.current = railVisible;
  }, [railVisible]);
  useHubFallback();
  /** State (d): chats loaded, none to show. */
  const noChat = !!chats.data && pickDefault(list, me) === null;
  const bots = useHubBots(conn.status === "connected");
  const active = useMemo(() => (bots.data ?? []).filter((b) => !b.archived), [bots.data]);
  const archived = useMemo(() => new Set((bots.data ?? []).flatMap((b) => (b.archived ? [b.name] : []))), [bots.data]);
  const unopened = useMemo(() => unchatted(bots.data ?? [], list, me), [bots.data, list, me]);
  const [pairing, setPairing] = useState<string | null>(null);
  const [pairError, setPairError] = useState<string | null>(null);
  const autoPaired = useRef<string | null>(null);
  /** The first run is creating the first bot: neither the picker nor
   * the auto-pair takes over while it does. */
  const [creating, setCreating] = useState(false);
  const botActions = useBotActions({ profile: profileId ?? "", ...(onSettings ? { onSettings: (page: BotsPage) => onSettings("bots", page) } : {}) });
  const profiles = useProfiles();
  // A local profile in a chat: is there a runtime to run its bots?
  const runtimes = useHubRuntimes(local && conn.status === "connected" && !!chat);
  const noRuntime = local && !!chat && !!runtimes.data && !runtimes.data.runtimes.some(runtimeReady);

  const focusComposer = useCallback(() => {
    if (card.current) {
      const s = store.getState();
      if (s.form === "hidden") return;
      const pane = s.threadId !== null || s.threadDraft !== null ? "thread" : "primary";
      (
        card.current.querySelector<HTMLElement>(`[data-pane="${pane}"] [data-composer-input]`) ??
        card.current.querySelector<HTMLElement>('[data-pane="primary"] [data-composer-input]')
      )?.focus();
      return;
    }
    focusActiveChatComposer(store);
  }, [store]);
  /** Focus left the thread's composer: writing goes on in the chat's. */
  const typingInThread = () => !!document.activeElement?.matches('[data-pane="thread"] [data-composer-input]');
  /** After a thread closes: the chat's composer when one was writing in
   * the thread (task 3826: the thread's composer had taken focus on open),
   * else what opened the thread. */
  const returnFocus = useCallback((typing: boolean) => {
    const o = opener.current;
    const main = () => card.current?.querySelector<HTMLElement>('[data-pane="primary"] [data-composer-input]')?.focus();
    requestAnimationFrame(() => {
      const s = store.getState();
      if (s.threadId !== null || s.threadDraft !== null) return;
      if (!typing && o?.isConnected) o.focus();
      else main();
    });
  }, [store]);

  /** Opens (or finds) the owner's chat with `name` and shows it, composer focused. */
  const openBot = useCallback(
    async (name: string, opts?: { preserveForm?: boolean }) => {
      setPairing(name);
      setPairError(null);
      try {
        const c = await unwrap(api.hubAction({ type: "pairChat", bot: name }));
        const s = store.getState();
        if (!opts?.preserveForm) s.open();
        s.setChat(c.id);
        if (!opts?.preserveForm || store.getState().form !== "hidden") s.focusComposer(c.id);
      } catch (e) {
        setPairError(chatNotOpened(name, e instanceof Error ? e.message : String(e)));
      } finally {
        setPairing(null);
      }
    },
    [api, store],
  );

  /** Creates the first bot (`POST /api/bots`) under the name it was given,
   * then opens its chat like a pick. A refused create throws for the first run to show; a
   * failed pair leaves the bot in the picker with the error. */
  const createBot = useCallback(
    async (b: NewBot) => {
      setCreating(true);
      try {
        const { name } = await unwrap(api.hubAction({ type: "createBot", bot: b }));
        autoPaired.current = name;
        await openBot(name);
      } finally {
        setCreating(false);
      }
    },
    [api, openBot],
  );

  // One bot and no chat: pair on our own, once per bot.
  useEffect(() => {
    if (!noChat || creating || conn.status !== "connected" || active.length !== 1) return;
    const only = active[0].name;
    if (autoPaired.current === only) return;
    autoPaired.current = only;
    void openBot(only);
  }, [noChat, creating, conn.status, active, openBot]);

  // A chat or thread restored from saved view state (`ui-state.ts`) that is
  // gone by the first chat list: the default chat, or the chat without it.
  const checkedRestored = useRef(false);
  useEffect(() => {
    if (checkedRestored.current || !chats.isReady || !chats.data) return;
    checkedRestored.current = true;
    const s = store.getState();
    if (s.chatId !== null && !chats.data.some((c) => c.id === s.chatId && !isThread(c))) {
      s.setChat(null);
    } else if (s.threadId !== null && !chats.data.some((c) => c.id === s.threadId && c.parent_chat_id === s.chatId)) {
      s.closeThread();
    }
  }, [chats.isReady, chats.data, store]);

  useEffect(() => {
    if (chatId === null && list.length) store.getState().setChat(pickDefault(list, me));
  }, [chatId, list, me, store]);

  const second = list.filter((c) => !isReadOnly(c, me) && !c.archived_at && (!isThread(c) || c.last_message != null)).length > 1;
  const tour = useHud((s) => s.tour);
  const touring = !!tour?.on;
  // The tour is a thread, so a second one: the list waits until it is over.
  useEffect(() => {
    if (fresh && second && !touring) store.setState({ fresh: false, railCollapsed: false });
  }, [fresh, second, touring, store]);

  const tourBot = chat && !isThread(chat) && !chat.archived_at && !isReadOnly(chat, me) && botsOf(chat).length === 1 ? botsOf(chat)[0] : null;
  /** Show me around, `/onboard` and Continue: the owner's press, which also
   * lets the bot control the window (Main keeps that, `rcTour`). */
  const startTour = () => {
    const s = store.getState();
    if (!tourBot || s.chatId === null) return;
    const next = canResume(s.tour, s.chatId, list) ? { ...s.tour, on: true } : newTour(s.chatId);
    if (tourControls(next)) void api.rcTour(tourBot);
    s.setTitlePopoverOpen(false);
    store.setState({ tour: next, threadId: next.thread, threadDraft: next.thread === null ? "tour" : null, threadFocus: s.form === "full" });
  };
  // The permission ends with the four steps, on stop, and with this window's
  // state (a reload, another profile): nothing has it that shows no tour.
  const controls = tourControls(tour);
  useEffect(() => {
    if (!controls) void api.rcTour(null);
  }, [api, controls]);
  useEffect(() => () => void api.rcTour(null), [api]);
  // Out of sight (its thread closed, another chat), the tour pauses.
  const tourShows = !!tour && tour.chat === chatId && (tour.thread === null ? threadDraft === "tour" : threadId === tour.thread);
  useEffect(() => {
    if (tour?.on && !tourShows) store.getState().setTour({ ...tour, on: false });
  }, [tour, tourShows, store]);

  // Main keeps notification banners quiet for what the window shows; hidden
  // chat and side-chat Inbox show no chat.
  const sideInboxActive = !isFull && inboxEnabled && activeRailTab === "inbox";
  useEffect(() => {
    api.setViewing(form === "hidden" || sideInboxActive ? [] : [chatId, threadId].filter((v): v is number => v !== null));
  }, [api, form, sideInboxActive, chatId, threadId]);

  // Remote control `inbox.open` leaves the opened item unread until the owner uses the window.
  useEffect(() => {
    if (!pendingRcRead) return;
    const consume = (e: Event) => {
      if (!e.isTrusted) return;
      const cur = store.getState().pendingRcRead;
      if (!cur) return;
      store.getState().setPendingRcRead(null);
      if (cur.chatId !== null && store.getState().suppressAutoReadChatId === cur.chatId) {
        store.getState().setSuppressAutoReadChatId(null);
      }
      if (cur.upto > 0) {
        void api.hubAction({ type: "readInbox", group: cur.group, upto: cur.upto });
      }
    };
    window.addEventListener("pointerdown", consume, true);
    window.addEventListener("keydown", consume, true);
    return () => {
      window.removeEventListener("pointerdown", consume, true);
      window.removeEventListener("keydown", consume, true);
    };
  }, [api, pendingRcRead, store]);

  // A data load after a (re)connect; the bot list through the shared freshness gate.
  useEffect(() => {
    if (conn.status === "connected") {
      void chats.refetch();
      touch("bots");
    }
    // Only on the status change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conn.status]);

  // A bot made elsewhere (the CLI, the Portal, another client) sends no
  // chat event: ⌘K opening and the window taking focus reread the bot
  // list in the background through Main's hub freshness/debounce gate.
  useEffect(() => {
    if (cmdk && conn.status === "connected") touch("bots");
  }, [cmdk, conn.status, touch]);
  useEffect(() => {
    const onFocus = () => {
      if (conn.status === "connected") touch("subscribed");
    };
    addEventListener("focus", onFocus);
    return () => removeEventListener("focus", onFocus);
  }, [conn.status, touch]);

  const runChatShortcut = useCallback(
    (command: "toggle_chat_visibility" | "toggle_chat_layout") => {
      if (document.querySelector("[data-axe-layer]:not([data-hud-layer])")) return;
      executeChatCommand(command, store, {
        focusComposer,
        focusHost: () => api.focusHost?.(),
      });
    },
    [api, focusComposer, store],
  );

  // Main-dispatched app-scoped chat shortcuts (host window & focused child WebContentsViews).
  useEffect(() => {
    return api.onChatShortcut?.((ev) => {
      runChatShortcut(ev.command);
    });
  }, [api, runChatShortcut]);

  useEffect(() => trackKeySurface(), []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // A dialog outside the HUD (Settings, Pairing, RC consent) owns the keys.
      if (document.querySelector("[data-axe-layer]:not([data-hud-layer])")) return;
      const chatCmd = matchChatShortcut(
        {
          key: e.key,
          code: e.code,
          meta: e.metaKey,
          control: e.ctrlKey,
          shift: e.shiftKey,
          alt: e.altKey,
        },
        { allowEitherPrimaryMod: true },
      );
      if (chatCmd) {
        e.preventDefault();
        if (!e.repeat) runChatShortcut(chatCmd);
        return;
      }
      const mod = e.metaKey || e.ctrlKey;
      if (mod && !e.shiftKey && e.key.toLowerCase() === "k") {
        e.preventDefault();
        const s = store.getState();
        s.setCmdk(!s.cmdk);
      } else if (mod && e.key === ".") {
        e.preventDefault();
        store.getState().takeOver();
      } else if (e.key === "Escape" && !e.defaultPrevented) {
        // Layer first (preview modal, ⌘K, recording, title popover); below
        // that Esc is a chat surface key: with focus on the canvas (a pane,
        // its web page or address bar) it never changes chat state.
        const layer = overlayLayerOpen(store.getState());
        if (!layer && !chatOwnsKey(e, store.getState().form)) return;
        // The narrow chat list closes after any layer drawn over it.
        if (railOverlay && !layer) {
          e.preventDefault();
          store.getState().setNarrowRailOpen(false);
          requestAnimationFrame(() => document.querySelector<HTMLButtonElement>('[data-testid="chat-list-toggle"]')?.focus());
          return;
        }
        // When Inbox is open in the docked rail and focus is not inside a composer/input,
        // Esc returns the panel to Bots without disturbing the chat or thread.
        const targetEl = e.target instanceof HTMLElement ? e.target : document.activeElement instanceof HTMLElement ? document.activeElement : null;
        const inEditable = Boolean(targetEl && (targetEl.isContentEditable || targetEl.closest("[contenteditable='true'], [data-composer-input], input, textarea, select")));
        if (!layer && railDocked && store.getState().railTab === "inbox" && !inEditable) {
          e.preventDefault();
          if (store.getState().inboxArchivedView) {
            store.getState().setInboxArchivedView(false);
          } else {
            store.getState().setRailTab("bots");
          }
          return;
        }
        const typing = typingInThread();
        // Focus only shows side by side: narrow, the thread already covers
        // the chat, so Esc closes it rather than leaving an unseen focus.
        const focusBtn = card.current?.querySelector<HTMLElement>('[data-testid="thread-focus-btn"]');
        if (store.getState().threadFocus && (!focusBtn || getComputedStyle(focusBtn).display === "none")) store.getState().setThreadFocus(false);
        const before = store.getState();
        const closed = before.escape();
        if (closed) e.preventDefault();
        if (closed === "title_popover") requestAnimationFrame(() => titleTriggerRef.current?.focus());
        if (closed === "thread") returnFocus(typing);
      }
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, [store, returnFocus, railOverlay, railDocked, runChatShortcut]);

  const closeThread = useCallback(() => {
    const typing = typingInThread();
    store.getState().closeThread();
    returnFocus(typing);
  }, [returnFocus, store]);
  const setThreadFocus = useCallback((on: boolean) => store.getState().setThreadFocus(on), [store]);
  const handleOpenThread = useCallback(
    (t: Chat, o: HTMLElement | null) => {
      setPickedThread(t);
      // A draft's first send keeps the draft's opener (and the focus).
      const s = store.getState();
      s.openThread(t.id);
      if (!o) return;
      opener.current = o;
      // Opened by a click: its composer takes focus (task 3826).
      s.focusComposer(t.id);
    },
    [store],
  );
  const handleDraftThread = useCallback(
    (root: number, o: HTMLElement) => {
      opener.current = o;
      store.getState().draftThread(root);
    },
    [store],
  );

  // Connection state lives beside the server name in the top-right bar, not in the chat header.
  const status = null;

  const docked = form === "side";
  const closeTitlePopover = useCallback(
    (returnTriggerFocus = false) => {
      store.getState().setTitlePopoverOpen(false);
      if (returnTriggerFocus) requestAnimationFrame(() => titleTriggerRef.current?.focus());
    },
    [store],
  );
  const selectThread = useCallback(
    (t: Chat) => {
      setPickedThread(t);
      const s = store.getState();
      if (t.parent_chat_id) s.showChat(t.parent_chat_id, t.id);
      else s.openThread(t.id);
      if (!isReadOnly(t, me)) s.focusComposer(t.id);
      if (railOverlay) s.setNarrowRailOpen(false);
    },
    [store, me, railOverlay],
  );

  /** The docked side's inner edge: drag (frame-coalesced, pointer-exact) or arrow keys. */
  const resize = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const el = e.currentTarget;
    el.setPointerCapture?.(e.pointerId);
    const s = store.getState();
    s.setResizing(true);
    beginResizeDrag();
    let rafId = 0;
    let pendingX: number | null = null;
    const apply = (clientX: number) => {
      const st = store.getState();
      st.setWidth(st.side === "right" ? innerWidth - FRAME_PX - clientX : clientX - FRAME_PX);
    };
    const flush = () => {
      rafId = 0;
      if (pendingX === null) return;
      const x = pendingX;
      pendingX = null;
      apply(x);
    };
    const move = (ev: PointerEvent) => {
      pendingX = ev.clientX;
      if (typeof requestAnimationFrame !== "function") {
        flush();
      } else if (!rafId) {
        rafId = requestAnimationFrame(flush);
      }
    };
    const up = (ev: PointerEvent) => {
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", up);
      el.removeEventListener("pointercancel", up);
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      if (pendingX !== null) {
        const x = pendingX;
        pendingX = null;
        apply(x);
      }
      try {
        el.releasePointerCapture?.(ev.pointerId);
      } catch {
        // Already released by the browser on pointerup/pointercancel.
      }
      const st = store.getState();
      st.setResizing(false);
      endResizeDrag();
      onWidth?.(st.width);
    };
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
    el.addEventListener("pointercancel", up);
  };
  const resizeKey = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const grow = side === "right" ? "ArrowLeft" : "ArrowRight";
    const shrink = side === "right" ? "ArrowRight" : "ArrowLeft";
    if (e.key !== grow && e.key !== shrink) return;
    e.preventDefault();
    const w = clampWidth(store.getState().width + (e.key === grow ? WIDTH_STEP : -WIDTH_STEP));
    store.getState().setWidth(w);
    onWidth?.(w);
  };

  /** Full-area left sidebar resizer: drag (frame-coalesced, pointer-exact), arrow/Home/End keys, double-click reset. */
  const resizeRail = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const el = e.currentTarget;
    el.setPointerCapture?.(e.pointerId);
    const startX = e.clientX;
    const startW = effectiveRailWidth;
    const maxW = effectiveRailMax;
    const forInbox = activeRailTab === "inbox";
    const clamp = forInbox ? clampInboxRailWidth : clampRailWidth;
    store.getState().setRailResizing(true);
    beginResizeDrag();
    let rafId = 0;
    let pendingX: number | null = null;
    const apply = (clientX: number) => {
      const next = clamp(startW + (clientX - startX), maxW);
      if (forInbox) store.getState().setInboxRailWidth(next);
      else store.getState().setRailWidth(next);
    };
    const flush = () => {
      rafId = 0;
      if (pendingX === null) return;
      const x = pendingX;
      pendingX = null;
      apply(x);
    };
    const move = (ev: PointerEvent) => {
      pendingX = ev.clientX;
      if (typeof requestAnimationFrame !== "function") {
        flush();
      } else if (!rafId) {
        rafId = requestAnimationFrame(flush);
      }
    };
    const up = (ev: PointerEvent) => {
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", up);
      el.removeEventListener("pointercancel", up);
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      if (pendingX !== null) {
        const x = pendingX;
        pendingX = null;
        apply(x);
      }
      try {
        el.releasePointerCapture?.(ev.pointerId);
      } catch {
        // Already released by the browser on pointerup/pointercancel.
      }
      const st = store.getState();
      st.setRailResizing(false);
      endResizeDrag();
      if (forInbox) onInboxRailWidth?.(clampInboxRailWidth(st.inboxRailWidth, maxW));
      else onRailWidth?.(clampRailWidth(st.railWidth, maxW));
    };
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
    el.addEventListener("pointercancel", up);
  };
  const resizeRailKey = (e: React.KeyboardEvent<HTMLDivElement>) => {
    let next: number | null = null;
    if (e.key === "ArrowRight") next = clampActiveRail(effectiveRailWidth + WIDTH_STEP, effectiveRailMax);
    else if (e.key === "ArrowLeft") next = clampActiveRail(effectiveRailWidth - WIDTH_STEP, effectiveRailMax);
    else if (e.key === "Home") next = activeLimits.min;
    else if (e.key === "End") next = effectiveRailMax;
    if (next === null) return;
    e.preventDefault();
    if (activeRailTab === "inbox") {
      store.getState().setInboxRailWidth(next);
      onInboxRailWidth?.(next);
    } else {
      store.getState().setRailWidth(next);
      onRailWidth?.(next);
    }
  };
  const resetRailWidth = () => {
    const next = clampActiveRail(activeLimits.default, effectiveRailMax);
    if (activeRailTab === "inbox") {
      store.getState().setInboxRailWidth(next);
      onInboxRailWidth?.(next);
    } else {
      store.getState().setRailWidth(next);
      onRailWidth?.(next);
    }
  };

  const openInboxTarget = useCallback(
    (row: InboxRowModel, target: InboxOpenTarget, mod: { metaKey: boolean; ctrlKey: boolean; shiftKey: boolean }) => {
      const s = store.getState();
      const pane = mod.metaKey || mod.ctrlKey;
      const newTab = pane && mod.shiftKey;

      if (!pane && s.inboxOpenedGroup === null) {
        preInboxChatRef.current = { chatId: s.chatId, threadId: s.threadId };
      }

      const isWritableChat = target.kind === "chat" && !target.readOnly;
      const isThreadTarget = target.kind === "thread";
      const alreadyViewing =
        (isWritableChat && s.chatId === target.chatId && s.threadId === null) ||
        (isThreadTarget && s.threadId === target.chatId);

      // Non-chat items, read-only bot-to-bot chats, and already-open chats mark read at once;
      // opening a different writable chat/thread lets ChatSurface mark it read under today's rule.
      if (row.isUnread && row.latestEventId > 0 && ((!isWritableChat && !isThreadTarget) || alreadyViewing)) {
        void api.hubAction({ type: "readInbox", group: row.group, upto: row.latestEventId });
      }

      if (target.kind === "thread") {
        if (s.preview) s.setPreview(null);
        if (s.suppressAutoReadChatId === target.chatId) s.setSuppressAutoReadChatId(null);
        if (s.pendingRcRead) s.setPendingRcRead(null);
        const parentId = target.parentChatId ?? list.find((c) => c.id === target.chatId)?.parent_chat_id ?? null;
        if (parentId !== null) {
          s.showChat(parentId, target.chatId);
        } else {
          s.setChat(target.chatId);
        }
        if (target.messageId) s.jumpTo(target.chatId, target.messageId);
        if (!pane) {
          s.setInboxOpenedGroup(row.group);
          if (!isFull) s.setRailTab("bots");
        }
        if (railOverlay) s.setNarrowRailOpen(false);
        return;
      }
      if (target.kind === "chat") {
        if (s.preview) s.setPreview(null);
        if (s.suppressAutoReadChatId === target.chatId) s.setSuppressAutoReadChatId(null);
        if (s.pendingRcRead) s.setPendingRcRead(null);
        s.setChat(target.chatId);
        if (target.messageId) s.jumpTo(target.chatId, target.messageId);
        if (!pane) {
          s.setInboxOpenedGroup(row.group);
          if (!isFull) s.setRailTab("bots");
        }
        if (railOverlay) s.setNarrowRailOpen(false);
        return;
      }
      if (target.kind === "ref") {
        if (s.pendingRcRead) s.setPendingRcRead(null);
        void links?.openLink(target.ref, { pane, newTab, ...(target.view ? { view: target.view } : {}) });
        if (!pane) s.setInboxOpenedGroup(row.group);
        if (railOverlay) s.setNarrowRailOpen(false);
        return;
      }
      if (s.pendingRcRead) s.setPendingRcRead(null);
      s.setPreview({ kind: "notice", title: row.title, notices: target.notices });
      if (!pane) s.setInboxOpenedGroup(row.group);
      if (railOverlay) s.setNarrowRailOpen(false);
    },
    [api, isFull, links, list, railOverlay, store],
  );

  const handleOpenInboxRow = useCallback(
    (row: InboxRowModel, mod: { metaKey: boolean; ctrlKey: boolean; shiftKey: boolean }) => {
      openInboxTarget(row, row.openTarget, mod);
    },
    [openInboxTarget],
  );

  const handleOpenInboxEvent = useCallback(
    (row: InboxRowModel, ev: InboxEventModel, mod: { metaKey: boolean; ctrlKey: boolean; shiftKey: boolean }) => {
      openInboxTarget(row, ev.openTarget, mod);
    },
    [openInboxTarget],
  );

  const handleLoadMoreInboxEvents = useCallback(
    (group: string, before: number, archived: boolean) =>
      api.hubAction({ type: "listInboxEvents", group, before, archived }),
    [api],
  );

  const isInboxRowCurrentlyOpen = useCallback(
    (row: InboxRowModel): boolean => {
      const s = store.getState();
      if (s.inboxOpenedGroup !== row.group) return false;
      const target = row.openTarget;
      if (target.kind === "chat") return s.preview === null && s.chatId === target.chatId && s.threadId === null;
      if (target.kind === "thread") return s.preview === null && s.threadId === target.chatId;
      return s.preview !== null;
    },
    [store],
  );

  const closeInboxRowIfOpen = useCallback(
    (row: InboxRowModel) => {
      const s = store.getState();
      const target = row.openTarget;
      if (target.kind === "thread" && s.threadId === target.chatId) {
        s.closeThread();
      } else if (target.kind === "chat" && s.chatId === target.chatId) {
        const prev = preInboxChatRef.current;
        const prevValid =
          prev?.chatId != null &&
          prev.chatId !== target.chatId &&
          list.some((c) => c.id === prev.chatId && !isThread(c) && !c.archived_at);
        const fallback = prevValid
          ? prev!.chatId!
          : (list.find((c) => c.id !== target.chatId && !isThread(c) && !c.archived_at && !isReadOnly(c, me))?.id ?? null);
        if (fallback !== null) {
          s.setChat(fallback);
        } else {
          // Only one chat in the workspace: keep it mounted without immediately re-marking it read.
          s.setSuppressAutoReadChatId(target.chatId);
        }
      } else if ((target.kind === "ref" || target.kind === "server") && s.preview !== null && s.inboxOpenedGroup === row.group) {
        s.setPreview(null);
      }
      if (s.inboxOpenedGroup === row.group) {
        s.setInboxOpenedGroup(null);
      }
    },
    [list, me, store],
  );

  const handleUndoInboxArchive = useCallback(async () => {
    const { entry, rest } = popInboxUndo(undoStackRef.current);
    if (!entry) return;
    undoStackRef.current = rest;
    toast.dismiss("inbox-archive-undo");
    const receipt = entry.receipt ?? (entry.pending ? await entry.pending : null);
    if (!receipt) return;
    const res = await api.hubAction({ type: "unarchiveInbox", body: receipt });
    if (!res.ok) {
      toast.error(`Could not undo archive for ${entry.title}`, res.error);
      return;
    }
    store.getState().setInboxSelectedGroup(entry.group);
  }, [api, store, toast]);

  const handleArchiveInboxRow = useCallback(
    (row: InboxRowModel, nextRow: InboxRowModel | null) => {
      const s = store.getState();
      const wasOpen = isInboxRowCurrentlyOpen(row);
      s.setInboxUnfolded(row.group, false);
      s.setInboxSelectedGroup(nextRow?.group ?? null);
      if (wasOpen) {
        if (nextRow) {
          handleOpenInboxRow(nextRow, { metaKey: false, ctrlKey: false, shiftKey: false });
        } else {
          closeInboxRowIfOpen(row);
        }
      }

      if (row.latestEventId <= 0) return;
      const entryId = ++undoSeqRef.current;
      const entry: InboxUndoEntry = {
        id: entryId,
        group: row.group,
        title: row.title,
        receipt: null,
        pending: null,
      };
      const req = api.hubAction({ type: "archiveInbox", group: row.group, upto: row.latestEventId }).then((res) => {
        if (!res.ok) {
          undoStackRef.current = dropInboxUndo(undoStackRef.current, entryId);
          toast.dismiss("inbox-archive-undo");
          toast.error(`Could not archive ${row.title}`, res.error);
          return null;
        }
        entry.receipt = res.value;
        entry.pending = null;
        return res.value;
      });
      entry.pending = req;
      undoStackRef.current = pushInboxUndo(undoStackRef.current, entry);
      toast.info(`Archived ${row.title}`, undefined, {
        id: "inbox-archive-undo",
        timeout: INBOX_UNDO_TOAST_MS,
        action: {
          label: "Undo",
          onClick: () => {
            void handleUndoInboxArchive();
          },
        },
      });
    },
    [api, closeInboxRowIfOpen, handleOpenInboxRow, handleUndoInboxArchive, isInboxRowCurrentlyOpen, store, toast],
  );

  const handleUnarchiveInboxRow = useCallback(
    (row: InboxRowModel) => {
      void api.hubAction({ type: "unarchiveInbox", body: { group: row.group } }).then((res) => {
        if (!res.ok) {
          toast.error(`Could not move ${row.title} to Inbox`, res.error);
        } else {
          toast.info(`Moved ${row.title} to Inbox`);
        }
      });
    },
    [api, toast],
  );

  const handleReadInboxRow = useCallback(
    (row: InboxRowModel) => {
      if (row.latestEventId <= 0) return;
      void api.hubAction({ type: "readInbox", group: row.group, upto: row.latestEventId }).then((res) => {
        if (!res.ok) toast.error(`Could not mark ${row.title} read`, res.error);
      });
    },
    [api, toast],
  );

  const handleUnreadInboxRow = useCallback(
    (row: InboxRowModel) => {
      closeInboxRowIfOpen(row);
      void api.hubAction({ type: "unreadInbox", group: row.group }).then((res) => {
        if (!res.ok) toast.error(`Could not mark ${row.title} unread`, res.error);
      });
    },
    [api, closeInboxRowIfOpen, toast],
  );

  const sideWorkingBots: WorkingBotStripItem[] = useMemo(() => {
    if (!sideInboxActive) return [];
    return chatRailItems(list, me, unopened)
      .filter((item) => !item.readOnly && item.chatId !== null && (item.state === "working" || item.threadWorking > 0))
      .map((item) => ({ chatId: item.chatId!, name: item.label }));
  }, [sideInboxActive, list, unopened, me]);

  const handleMarkAllInboxRead = useCallback(() => {
    const groups = inbox.groups;
    if (!groups || groups.length === 0) return;
    let maxId = 0;
    for (const g of groups) {
      const id = g.events[0]?.id ?? 0;
      if (id > maxId) maxId = id;
    }
    if (maxId > 0) {
      void api.hubAction({ type: "readInbox", all: true, upto: maxId });
    }
  }, [api, inbox.groups]);

  let body;
  let showsChat = false;
  const blocked =
    conn.status === "unauthorized" ||
    conn.status === "client_too_old" ||
    conn.status === "server_too_old" ||
    conn.status === "use_stable";
  if (blocked || (conn.status === "offline" && !chats.data) || (!connected && !chats.data))
    body = <ConnStateView state={conn} onSettings={onSettings && (() => onSettings())} />;
  else if (chats.isError)
    body = (
      <div className={styles.empty} role="alert">
        <p>{chats.error instanceof Error ? chats.error.message : "Could not load chats"}</p>
        <button data-command="chat.expand" type="button" onClick={() => void chats.refetch()}>
          Retry
        </button>
      </div>
    );
  else if (!chat && noChat && bots.isError)
    body = (
      <div className={styles.empty} role="alert">
        <p>{bots.error instanceof Error ? bots.error.message : "Could not load bots"}</p>
        <button data-command="chat.expand" type="button" onClick={() => void bots.refetch()}>
          Retry
        </button>
      </div>
    );
  else if (!chat && noChat && active.length > 0 && !creating)
    body = <BotPicker data-command="bot.start" bots={active} host={conn.host} pairing={pairing} error={pairError} onPick={(b) => void openBot(b)} />;
  else if (!chat && noChat && bots.data) body = profiles && <FirstRun state={profiles} embedded onCreate={createBot} />;
  else if (!chat)
    body = (
      <div className={styles.empty}>
        <p>Loading…</p>
      </div>
    );
  else {
    showsChat = true;
    const activeThreadCount =
      chat.thread_summary?.total ??
      list.filter((c) => isThread(c) && c.parent_chat_id === chat.id && !c.archived_at && c.last_message != null).length;
    const activeThreadObj = thread && !isThread(chat) && thread.parent_chat_id === chat.id ? thread : null;
    const bot = renameableBot(chat, me);
    const about = bot === null ? undefined : bots.data?.find((b) => b.name === bot);
    // The title's menu closes before what it opens.
    const botItems = about ? botActions.items(about, "menu").map((i) => ({ ...i, act: () => (closeTitlePopover(false), i.act()) })) : [];
    const native = (name: string) => {
      const b = bots.data?.find((x) => x.name === name);
      return b ? botActions.native(b) : {};
    };
    const titlePopover = titlePopoverOpen ? (
      isFull ? (
        <ScopedThreadPopover
          parentChatId={chat.id}
          parentTitle={chatTitle(chat, me)}
          totalThreads={activeThreadCount}
          activeThread={activeThreadObj}
          fallbackThreads={list.filter((c) => isThread(c) && c.parent_chat_id === chat.id)}
          anchorRef={titleTriggerRef}
          onSelectThread={(t) => {
            closeTitlePopover(false);
            selectThread(t);
          }}
          botItems={botItems}
          onClose={() => closeTitlePopover(true)}
        />
      ) : (
        <LocalChatSwitcher
          chats={list}
          archived={archived}
          fresh={unopened}
          me={me}
          activeChatId={chatId}
          activeThread={activeThreadObj}
          anchorRef={titleTriggerRef}
          onSelectChat={(id, readOnly) => {
            closeTitlePopover(false);
            const s = store.getState();
            s.setChat(id);
            if (!readOnly) s.focusComposer(id);
          }}
          onSelectBot={(botName) => {
            closeTitlePopover(false);
            void openBot(botName);
          }}
          onSelectThread={(t) => {
            closeTitlePopover(false);
            selectThread(t);
          }}
          onOpenCmdk={() => {
            closeTitlePopover(false);
            store.getState().setCmdk(true);
          }}
          botItems={botItems}
          native={(name) => {
            const all = native(name);
            return Object.fromEntries(Object.entries(all).map(([k, act]) => [k, () => (closeTitlePopover(false), (act as () => void)())]));
          }}
          onClose={() => closeTitlePopover(true)}
        />
      )
    ) : null;
    body = (
      <ChatSurface
        chat={chat}
        thread={activeThreadObj}
        me={me}
        capabilities={conn.capabilities}
        status={status}
        leading={
          !isFull && inboxEnabled && !sideInboxActive ? (
            <InboxTabSwitch
              activeTab="bots"
              count={inbox.count}
              onTabChange={(t) => store.getState().setRailTab(t)}
            />
          ) : undefined
        }
        onSwitcher={() => store.getState().setTitlePopoverOpen(!store.getState().titlePopoverOpen)}
        switcherMeta={isFull && activeThreadCount > 0 ? `${activeThreadCount} ${activeThreadCount === 1 ? "thread" : "threads"}` : undefined}
        switcherOpen={titlePopoverOpen}
        switcherRef={titleTriggerRef}
        botActions={about ? botActions.native(about) : undefined}
        titlePopover={titlePopover}
        draft={threadDraft}
        onOpenThread={handleOpenThread}
        onDraftThread={handleDraftThread}
        onCloseThread={closeThread}
        splitSurface={isFull}
        threadFocus={isFull && threadFocus}
        onThreadFocus={isFull ? setThreadFocus : undefined}
        jumpTo={jump}
        greet={fresh && !second && bot ? (local ? "local" : "remote") : undefined}
        notice={isFull ? notice : undefined}
        tour={
          tour && tourBot && tour.chat === chat.id
            ? {
                thread: tour.thread,
                card: (
                  <TourCard
                    key={tourBot}
                    tour={tour}
                    chat={chat}
                    thread={activeThreadObj?.id === tour.thread ? activeThreadObj : null}
                    bot={tourBot}
                    local={local}
                    drive={drive}
                    onThread={(t, next) => {
                      setPickedThread(t);
                      const s = store.getState();
                      // Shown still: its thread takes the pane. Closed meanwhile: it stays closed.
                      store.setState({ tour: next, ...(s.threadDraft === "tour" ? { threadId: t.id, threadDraft: null } : {}) });
                    }}
                    onContinue={startTour}
                    onSettings={onSettings}
                  />
                ),
              }
            : undefined
        }
      />
    );
  }

  const isHidden = form === "hidden";
  return (
    <div
      className={styles.stage}
      data-form={form}
      data-shown={shown}
      data-side={side}
      data-resizing={resizing || undefined}
      data-rail-resizing={railResizing || undefined}
      data-testid="hud"
    >
      <div ref={frame} className={styles.frame} data-testid="companion" aria-hidden />
      <div ref={content} className={styles.content}>
        <div
          ref={card}
          className={styles.card}
          data-on={!isHidden || undefined}
          data-testid="hud-card"
          data-rc-flash={flashCompanion ? "companion" : undefined}
          aria-hidden={isHidden}
          inert={isHidden}
          role="region"
          aria-label="Chat"
        >
          {noRuntime && showsChat && <RuntimeBanner nodeRunning={nodeRunning} />}
          <div className={styles.body}>
            {showsChat && isFull && (
              <>
                <div
                  ref={railContainerRef}
                  className={isNarrowFull ? styles.railOverlayWrap : styles.railSlot}
                  data-open={railVisible || undefined}
                  data-testid="chat-rail-slot"
                  aria-hidden={!railVisible}
                  inert={!railVisible}
                >
                  <ChatRail
                    chats={list}
                    fresh={unopened}
                    me={me}
                    profileId={profileId}
                    activeChatId={chatId}
                    activeThread={thread && thread.parent_chat_id === chatId ? thread : null}
                    overlay={isNarrowFull}
                    onSelectChat={(id, readOnly) => {
                      const s = store.getState();
                      s.setChat(id);
                      if (!readOnly) s.focusComposer(id);
                      if (railOverlay) s.setNarrowRailOpen(false);
                    }}
                    onSelectBot={(botName) => {
                      if (railOverlay) store.getState().setNarrowRailOpen(false);
                      void openBot(botName);
                    }}
                    onSelectThread={selectThread}
                    bots={bots.data}
                    botActions={botActions}
                    onNewBot={onSettings && (() => onSettings("bots", { k: "new" }))}
                    onClose={() => store.getState().setNarrowRailOpen(false)}
                    inbox={
                      inboxEnabled
                        ? {
                            enabled: true,
                            tab: activeRailTab,
                            count: inbox.count,
                            groups: inboxArchivedView ? archivedInbox.groups : inbox.groups,
                            isPending: inboxArchivedView ? archivedInbox.isPending : inbox.isPending,
                            isError: inboxArchivedView ? archivedInbox.isError : inbox.isError,
                            error: inboxArchivedView ? archivedInbox.error : inbox.error,
                            selectedGroup: inboxSelectedGroup,
                            openedGroup: inboxOpenedGroup,
                            archivedView: inboxArchivedView,
                            unfoldedGroups: inboxUnfoldedGroups,
                            scrollTop: inboxScrollTop,
                            keysActive: railVisible && !overlayLayerOpen(store.getState()),
                            previewKeysActive:
                              railVisible &&
                              preview !== null &&
                              inboxOpenedGroup !== null &&
                              !cmdk &&
                              !titlePopoverOpen &&
                              !store.getState().recording,
                            onTabChange: (t) => store.getState().setRailTab(t),
                            onSelectGroup: (g) => store.getState().setInboxSelectedGroup(g),
                            onToggleUnfolded: (g) => store.getState().toggleInboxUnfolded(g),
                            onSetUnfolded: (g, open) => store.getState().setInboxUnfolded(g, open),
                            onScrollTop: (top) => store.getState().setInboxScrollTop(top),
                            onOpenRow: handleOpenInboxRow,
                            onOpenEvent: handleOpenInboxEvent,
                            onLoadMoreEvents: handleLoadMoreInboxEvents,
                            onArchiveRow: handleArchiveInboxRow,
                            onUnarchiveRow: handleUnarchiveInboxRow,
                            onReadRow: handleReadInboxRow,
                            onUnreadRow: handleUnreadInboxRow,
                            onUndoArchive: () => void handleUndoInboxArchive(),
                            onToggleArchivedView: () => store.getState().setInboxArchivedView(!store.getState().inboxArchivedView),
                            onExitArchivedView: () => store.getState().setInboxArchivedView(false),
                            onMarkAllRead: handleMarkAllInboxRead,
                            onRetry: inboxArchivedView ? archivedInbox.refetch : inbox.refetch,
                          }
                        : undefined
                    }
                  />
                </div>
                {railDocked && (
                  <div data-command="sidebar.width"
                    ref={railResizerRef}
                    className={styles.railResizer}
                    role="separator"
                    aria-orientation="vertical"
                    aria-label="Sidebar width"
                    aria-valuemin={activeLimits.min}
                    aria-valuemax={effectiveRailMax}
                    aria-valuenow={effectiveRailWidth}
                    tabIndex={0}
                    onPointerDown={resizeRail}
                    onKeyDown={resizeRailKey}
                    onDoubleClick={resetRailWidth}
                    data-testid="chat-rail-resizer"
                  />
                )}
              </>
            )}
            <div ref={mainRef} className={styles.main} data-chat={showsChat || undefined}>
              <div
                className={styles.sideChatWrap}
                data-covered={(showsChat && sideInboxActive) || undefined}
                aria-hidden={showsChat && sideInboxActive ? true : undefined}
                inert={showsChat && sideInboxActive ? true : undefined}
              >
                <TourContext.Provider value={tourBot ? startTour : null}>{body}</TourContext.Provider>
              </div>
              {showsChat && sideInboxActive && (
                <section className={styles.sideInbox} aria-label="Inbox">
                  <header className={styles.sideInboxHeader}>
                    <InboxTabSwitch
                      activeTab="inbox"
                      count={inbox.count}
                      onTabChange={(t) => store.getState().setRailTab(t)}
                    />
                    <div className={styles.sideInboxHeaderRight}>
                      <InboxHeaderActions
                        count={inbox.count}
                        archivedView={inboxArchivedView}
                        onMarkAllRead={handleMarkAllInboxRead}
                        onToggleArchivedView={() => store.getState().setInboxArchivedView(!store.getState().inboxArchivedView)}
                      />
                    </div>
                  </header>
                  <InboxRail
                    groups={inboxArchivedView ? archivedInbox.groups : inbox.groups}
                    isPending={inboxArchivedView ? archivedInbox.isPending : inbox.isPending}
                    isError={inboxArchivedView ? archivedInbox.isError : inbox.isError}
                    error={inboxArchivedView ? archivedInbox.error : inbox.error}
                    offline={sync.phase === "offline"}
                    selectedGroup={inboxSelectedGroup}
                    openedGroup={inboxOpenedGroup}
                    archivedView={inboxArchivedView}
                    unfoldedGroups={inboxUnfoldedGroups}
                    scrollTop={inboxScrollTop}
                    workingBots={sideWorkingBots}
                    keysActive={!isHidden && !overlayLayerOpen(store.getState())}
                    previewKeysActive={
                      !isHidden &&
                      preview !== null &&
                      inboxOpenedGroup !== null &&
                      !cmdk &&
                      !titlePopoverOpen &&
                      !store.getState().recording
                    }
                    onSelectGroup={(g) => store.getState().setInboxSelectedGroup(g)}
                    onToggleUnfolded={(g) => store.getState().toggleInboxUnfolded(g)}
                    onSetUnfolded={(g, open) => store.getState().setInboxUnfolded(g, open)}
                    onScrollTop={(top) => store.getState().setInboxScrollTop(top)}
                    onOpenRow={handleOpenInboxRow}
                    onOpenEvent={handleOpenInboxEvent}
                    onLoadMoreEvents={handleLoadMoreInboxEvents}
                    onArchiveRow={handleArchiveInboxRow}
                    onUnarchiveRow={handleUnarchiveInboxRow}
                    onReadRow={handleReadInboxRow}
                    onUnreadRow={handleUnreadInboxRow}
                    onUndoArchive={() => void handleUndoInboxArchive()}
                    onExitArchived={() => store.getState().setInboxArchivedView(false)}
                    onRetry={inboxArchivedView ? archivedInbox.refetch : inbox.refetch}
                    onEscape={() => store.getState().setRailTab("bots")}
                    onOpenWorkingBot={(botChatId) => {
                      const s = store.getState();
                      s.setChat(botChatId);
                      s.setRailTab("bots");
                      s.focusComposer(botChatId);
                    }}
                  />
                </section>
              )}
            </div>
          </div>
        </div>
        {docked && (
          <div data-command="chat.width"
            ref={resizerRef}
            className={styles.resizer}
            role="separator"
            aria-orientation="vertical"
            aria-label="Companion width"
            aria-valuemin={SIDE_WIDTH.min}
            aria-valuemax={SIDE_WIDTH.max}
            aria-valuenow={store.getState().width}
            tabIndex={0}
            onPointerDown={resize}
            onKeyDown={resizeKey}
            data-testid="companion-resizer"
          />
        )}
      </div>
      {botActions.dialogs}
      {cmdk && (
        <Cmdk data-command="search.pick"
          me={me}
          fresh={unopened}
          activeDriver={drive?.driver ?? drive?.watcher ?? null}
          splitIntent={cmdkIntent ? { position: cmdkIntent.position } : null}
          newTabIntent={!cmdkIntent && cmdkNewTab}
          query={cmdkQuery}
          onCommand={onCommand}
          onTakeOver={() => void api.rcTakeOver()}
          onSettings={onSettings}
          ownNode={ownNode}
          inboxEnabled={inboxEnabled}
          inboxCount={inbox.count}
          onClose={() => store.getState().setCmdk(false)}
          onPick={(i, place) => {
            const s = store.getState();
            const intent = s.cmdkIntent;
            // ⌘T / File → New Tab / tab rail + open ⌘K in new-tab mode: the pick takes the ⌘⇧↵ path.
            const openInNewTab = !intent && (!!place.newTab || s.cmdkNewTab);
            s.setCmdk(false);

            const isChatDestination = !i.url && !i.resource && !i.action && !i.controlPlane && !i.overview;
            // A pick follows the click rule (link-router.ts), but:
            // 1. The split picker (`intent`) always splits the target pane (including chat), and
            //    the new-tab picker always opens a new canvas tab.
            // 2. Views, the Control Plane and widgets are workspaces: a plain pick is a pane.
            // 3. A plain chat/thread/bot pick navigates the main chat, revealed if hidden, and
            //    focuses its composer.
            if (isChatDestination && !intent && !openInNewTab && !place.pane) {
              if (i.bot !== null) {
                void openBot(i.bot);
                return;
              }
              if (s.form === "hidden") s.open();
              s.showChat(i.chat, i.thread);
              if (!i.readonly) s.focusComposer(i.thread ?? i.chat);
              return;
            }

            if (i.overview) {
              if (!links) return;
              const res = links.openOverview(
                i.overview,
                intent
                  ? { splitPlacement: { anchorPaneId: intent.anchorPaneId, position: intent.position } }
                  : openInNewTab
                    ? { newTab: true }
                    : {},
              );
              if (!res.ok && res.message) toast.error(`Could not open ${i.label}`, res.message);
              return;
            }

            if (i.controlPlane) {
              if (links) {
                void links
                  .openControlPlane({
                    ...(intent
                      ? {
                          splitPlacement: {
                            anchorPaneId: intent.anchorPaneId,
                            position: intent.position,
                          },
                        }
                      : openInNewTab
                        ? { newTab: true }
                        : {}),
                  })
                  .then((res) => {
                    if (!res.ok && res.message) {
                      toast.error("Could not open Control Plane", res.message);
                    }
                  });
              } else {
                void api.openPortal();
              }
              return;
            }

            if (links) {
              const opts: AppLinkOptions = { userGesture: place.userGesture, altKey: place.altKey };
              if (intent) {
                opts.splitPlacement = {
                  anchorPaneId: intent.anchorPaneId,
                  position: intent.position,
                };
              } else if (openInNewTab) {
                opts.newTab = true;
              } else if (place.pane || i.kind === "widget") {
                opts.pane = true;
              }
              let target: string;
              if (i.url) {
                target = i.url;
              } else if (i.resource) {
                target = i.resource.ref;
                if (i.resource.kind === "blob" && i.resource.name) {
                  opts.name = i.resource.name;
                }
              } else if (i.bot !== null) {
                target = `bot:${i.bot}`;
              } else {
                target = `chat:${i.chat}`;
                if (i.thread !== null) opts.threadId = i.thread;
              }
              void links.openLink(target, opts).then((res) => {
                if (!res.ok && res.reason !== "external_refused" && res.message) {
                  toast.error("Could not open item", res.message);
                }
              });
              return;
            }
            if (i.url) {
              void api.openExternal(i.url);
              return;
            }
            if (i.resource) {
              void api.openPortal(i.resource.ref);
              return;
            }
            if (s.form === "hidden") s.open();
            s.showChat(i.chat, i.thread);
            if (!i.readonly) s.focusComposer(i.thread ?? i.chat);
          }}
        />
      )}
      {preview && (
        <PreviewModal
          item={preview}
          theme={theme}
          occluded={previewOccluded || cmdk}
          onClose={() => store.getState().setPreview(null)}
          onPromotePane={(target, opts) => {
            if (!opts.altKey || !opensInDefaultBrowser(target)) store.getState().setPreview(null);
            if (links) {
              void links.openLink(target, { pane: true, ...opts }).then((res) => {
                if (!res.ok && res.reason !== "external_refused" && res.message) toast.error("Could not open in pane", res.message);
              });
            }
          }}
          onPromoteNewTab={(target, opts) => {
            if (!opts.altKey || !opensInDefaultBrowser(target)) store.getState().setPreview(null);
            if (links) {
              void links.openLink(target, { newTab: true, ...opts }).then((res) => {
                if (!res.ok && res.reason !== "external_refused" && res.message) toast.error("Could not open in new tab", res.message);
              });
            }
          }}
        />
      )}
    </div>
  );
}
