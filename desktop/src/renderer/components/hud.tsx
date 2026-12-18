/**
 * The companion: one surface above or beside the workspace in four forms
 * (hud-store.ts), the Pill, the Card (default), Focus and Side (docked on
 * the profile's companion side, the workspace yielding), gliding between
 * them on the layout clock (companion-motion.ts; 0 under reduced motion).
 * Floating forms center on the workspace, never on the window. Docked, the
 * inner edge drags the width (320-560 px), saved to the profile on release.
 * ⌘K opens the global search from anywhere, centered on the window;
 * picking a chat you can write in lands in it with its composer focused
 * (a thread: the thread's), once that composer renders (hud-store.ts
 * `composerFocus`), wherever focus was when ⌘K opened. A read-only pick
 * gives focus back to where it was.
 * ⌘⇧F toggles Card and Focus, ⌘B docks and floats, ⌘. takes control back
 * from an agent, Esc closes only the topmost layer (hud-store.ts). Connection trouble shows inside the card; a reconnect
 * keeps what is on screen readable.
 *
 * With no chat yet but bots on the server (onboarding State d), the card
 * opens one: with one unarchived bot it pairs on its own (`POST
 * /api/chats/pair`) and lands in the chat with the composer focused; with
 * more it shows the Bot Picker. ⌘K also lists bots without a chat (the
 * bot list is reread when ⌘K opens or the window takes focus, at most
 * every 30 s through Main's `AxeDataHub`). With
 * no bot at all the card shows first-run onboarding (`Onboarding`): wait
 * for a node, sign in to a runtime, then create the first bot, which opens
 * its chat with the composer focused.
 *
 * On a local profile (`local`), past onboarding, a server whose node has
 * no runtime that can run work shows "No runtime connected on this Mac"
 * above the chat, with "Connect runtime ↗" to the Portal's Runtimes.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useCompanionLayout, useWindowSize } from "../companion-motion";
import { clampWidth } from "../hud-store";
import { botsOf, isReadOnly, isThread, unchatted, type Chat, type NewBot } from "../../shared/api-types";
import { unwrap, useAxe } from "../api";
import { useHubBots, useHubChats, useHubRuntimes, useHubTouch } from "../hub-client";
import { runtimeReady } from "../../shared/api-types";
import { SIDE_WIDTH } from "../../shared/profiles";
import type { RcDriveView } from "../../shared/rc";
import { FRAME as FRAME_PX } from "../companion-geometry";
import { useHud, useHudStore } from "../hud-store";
import { useConnection } from "../use-connection";
import { BotPicker } from "./bot-picker";
import { botState, STATE_LABEL, StateDot, WorkingGlyph } from "./bot-status";
import { ChatListGlyph, ChatRail } from "./chat-rail";
import { chatTitle, ChatSurface } from "./chat-surface";
import { Cmdk } from "./cmdk";
import { blocking, ConnStateView } from "./conn-state";
import { Lightbox } from "./lightbox";
import { DockGlyph, FloatGlyph } from "./title-bar";
import { Onboarding } from "./onboarding";
import styles from "./hud.module.css";

/** The chat to show first: the newest the owner can write in. */
function pickDefault(chats: Chat[], me: string): number | null {
  const own = chats.filter((c) => !isThread(c) && !isReadOnly(c, me) && !c.archived_at);
  return (own[0] ?? chats.find((c) => !isThread(c)))?.id ?? null;
}

/** How often the runtime banner rereads the runtimes. */
export const RUNTIME_BANNER_POLL_MS = 30_000;

/** A local profile's chat with no runtime to run it. */
function RuntimeBanner({ nodeRunning }: { nodeRunning: boolean }) {
  const api = useAxe();
  return (
    <div className={styles.notice} role="status" data-testid="runtime-banner">
      <div>
        <strong className={styles.noticeTitle}>No runtime connected on this Mac</strong>
        <p className={styles.noticeText}>
          {nodeRunning ? "Your local node is running, but bots" : "Bots"} cannot execute until Claude Code or Codex is logged in.
        </p>
      </div>
      <button type="button" className={styles.noticeAction} onClick={() => void api.openPortal("page:runtimes")}>
        Connect runtime ↗
      </button>
    </div>
  );
}

/** Arrow keys move the docked width this much. */
const WIDTH_STEP = 16;
/** Minimum window width to dock the full-area left chat list beside the conversation. */
const FULL_RAIL_MIN_WIDTH = 760;

export function Hud({
  onSettings,
  onWidth,
  local = false,
  nodeRunning = false,
  drive,
  flashCompanion = false,
}: {
  onSettings?: () => void;
  onWidth?: (w: number) => void;
  local?: boolean;
  nodeRunning?: boolean;
  drive?: RcDriveView;
  flashCompanion?: boolean;
} = {}) {
  const api = useAxe();
  const touch = useHubTouch();
  const conn = useConnection();
  const me = conn.principal;
  const store = useHudStore();
  const form = useHud((s) => s.form);
  const side = useHud((s) => s.side);
  const width = useHud((s) => s.width);
  const resizing = useHud((s) => s.resizing);
  const chatId = useHud((s) => s.chatId);
  const threadId = useHud((s) => s.threadId);
  const threadDraft = useHud((s) => s.threadDraft);
  const cmdk = useHud((s) => s.cmdk);
  const lightbox = useHud((s) => s.lightbox);
  const connected = conn.status === "connected" || conn.status === "reconnecting";
  const chats = useHubChats();
  const list = useMemo(() => chats.data ?? [], [chats.data]);
  const chat = list.find((c) => c.id === chatId) ?? null;
  const thread = list.find((c) => c.id === threadId) ?? null;
  const opener = useRef<HTMLElement | null>(null);
  const pill = useRef<HTMLButtonElement>(null);
  const card = useRef<HTMLDivElement>(null);
  const frame = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const [refs] = useState(() => ({ frame, content, pill, chat: card }));
  const win = useWindowSize();
  useCompanionLayout(refs, form, side, width);
  const [chatListCollapsed, setChatListCollapsed] = useState(false);
  const [narrowChatListOpen, setNarrowChatListOpen] = useState(false);
  const isFull = form === "full";
  const isNarrowFull = win.w < FULL_RAIL_MIN_WIDTH;
  if (narrowChatListOpen && (!isFull || !isNarrowFull)) setNarrowChatListOpen(false);
  const railDocked = isFull && !isNarrowFull && !chatListCollapsed;
  const railOverlay = isFull && isNarrowFull && narrowChatListOpen;
  const railVisible = railDocked || railOverlay;
  const unread = list.filter((c) => !isReadOnly(c, me)).reduce((n, c) => n + c.unread, 0);
  /** State (d): chats loaded, none to show. */
  const noChat = !!chats.data && pickDefault(list, me) === null;
  const bots = useHubBots(conn.status === "connected", noChat);
  const active = useMemo(() => (bots.data ?? []).filter((b) => !b.archived), [bots.data]);
  const fresh = useMemo(() => unchatted(bots.data ?? [], list, me), [bots.data, list, me]);
  const [pairing, setPairing] = useState<string | null>(null);
  const [pairError, setPairError] = useState<string | null>(null);
  const autoPaired = useRef<string | null>(null);
  /** Onboarding Step 2 is creating the first bot: neither the picker nor
   * the auto-pair takes over while it does. */
  const [creating, setCreating] = useState(false);
  // A local profile in a chat: is there a runtime to run its bots?
  const runtimes = useHubRuntimes(local && conn.status === "connected" && !!chat, RUNTIME_BANNER_POLL_MS);
  const noRuntime = local && !!chat && !!runtimes.data && !runtimes.data.runtimes.some(runtimeReady);

  const focusComposer = () => {
    const s = store.getState();
    const pane = s.threadId !== null || s.threadDraft !== null ? "thread" : "primary";
    (
      card.current?.querySelector<HTMLElement>(`[data-pane="${pane}"] [data-composer-input]`) ??
      card.current?.querySelector<HTMLElement>('[data-pane="primary"] [data-composer-input]')
    )?.focus();
  };
  /** When toggling form crosses the wide/narrow thread breakpoint, the button
   * just activated can become hidden (display: none or visibility: hidden);
   * hand focus to its visible counterpart so keyboard navigation never drops
   * to document.body. */
  const handoffFocus = (action: "dock" | "focus", from: HTMLButtonElement) => {
    requestAnimationFrame(() => {
      const hidden = from.getClientRects().length === 0 || getComputedStyle(from).visibility === "hidden";
      if (!hidden) return;
      const buttons = card.current?.querySelectorAll<HTMLButtonElement>(`[data-companion-action="${action}"]`) ?? [];
      const visible = [...buttons].find((b) => b !== from && b.getClientRects().length > 0 && getComputedStyle(b).visibility !== "hidden");
      visible?.focus();
    });
  };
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
    async (name: string) => {
      setPairing(name);
      setPairError(null);
      try {
        const c = await unwrap(api.hubAction({ type: "pairChat", bot: name }));
        const s = store.getState();
        s.open();
        s.setChat(c.id);
        s.focusComposer(c.id);
      } catch (e) {
        setPairError(`Could not open a chat with ${name}: ${e instanceof Error ? e.message : String(e)}`);
      } finally {
        setPairing(null);
      }
    },
    [api, store],
  );

  /** Step 2: creates the first bot (`POST /api/bots`), then opens its
   * chat like a pick. A refused create throws for the step to show; a
   * failed pair leaves the bot in the picker with the error. */
  const createBot = useCallback(
    async (b: NewBot) => {
      setCreating(true);
      try {
        const made = await unwrap(api.hubAction({ type: "createBot", bot: b }));
        autoPaired.current = made.name;
        await openBot(made.name);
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

  useEffect(() => {
    if (chatId === null && list.length) store.getState().setChat(pickDefault(list, me));
  }, [chatId, list, me, store]);

  // Main keeps notification banners quiet for what the window shows; the
  // collapsed pill shows no chat.
  useEffect(() => {
    api.setViewing(form === "pill" ? [] : [chatId, threadId].filter((v): v is number => v !== null));
  }, [api, form, chatId, threadId]);
  // A notification clicked: its chat (a thread over its parent).
  useEffect(
    () =>
      api.onOpenChat((t) => {
        const s = store.getState();
        s.open();
        s.setChat(t.chatId);
        if (t.threadId !== null) s.openThread(t.threadId);
      }),
    [api, store],
  );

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

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // A dialog or menu outside the HUD (Settings, the profile menu) owns the keys.
      if (document.querySelector("[data-axe-layer]:not([data-hud-layer])")) return;
      const mod = e.metaKey || e.ctrlKey;
      if (mod && !e.shiftKey && e.key.toLowerCase() === "k") {
        e.preventDefault();
        const s = store.getState();
        s.setCmdk(!s.cmdk);
      } else if (mod && e.shiftKey && e.key.toLowerCase() === "f") {
        e.preventDefault();
        store.getState().toggleFocus();
      } else if (mod && !e.shiftKey && e.key.toLowerCase() === "b") {
        e.preventDefault();
        store.getState().toggleDock();
      } else if (mod && e.key === ".") {
        e.preventDefault();
        store.getState().takeOver();
      } else if (e.key === "Escape" && !e.defaultPrevented) {
        if (railOverlay) {
          e.preventDefault();
          setNarrowChatListOpen(false);
          return;
        }
        const typing = typingInThread();
        const before = store.getState();
        const closed = before.escape();
        if (closed) e.preventDefault();
        if (closed === "thread") returnFocus(typing);
        if (closed === "focus") requestAnimationFrame(() => pill.current?.focus());
      }
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, [store, returnFocus, railOverlay]);

  const openFromPill = () => {
    store.getState().open();
    requestAnimationFrame(focusComposer);
  };

  const closeThread = () => {
    const typing = typingInThread();
    store.getState().closeThread();
    returnFocus(typing);
  };

  const bot = chat ? chatTitle(chat, me) : (botsOf(list[0] ?? { members: [] })[0] ?? "axe");
  // What the bot is doing shows above the composer (and on the pill); the
  // header keeps only the connection.
  const status =
    conn.status === "reconnecting" ? (
      <span className={styles.meta} data-tone="warning" role="status">
        Reconnecting…
      </span>
    ) : null;
  const state = botState(chat?.status);

  const docked = form === "side";
  const hasThread = threadId !== null || threadDraft !== null;
  const chatListToggle = isFull ? (
    <button
      type="button"
      className={styles.icon}
      aria-label={railVisible ? "Hide chat list" : "Show chat list"}
      title={railVisible ? "Hide chat list" : "Show chat list"}
      aria-pressed={railVisible}
      onClick={() => {
        if (isNarrowFull) setNarrowChatListOpen((v) => !v);
        else setChatListCollapsed((v) => !v);
      }}
      data-testid="chat-list-toggle"
    >
      <ChatListGlyph />
    </button>
  ) : undefined;
  const actions = (
    <>
      <button
        type="button"
        className={styles.icon}
        aria-label={docked ? "Float (⌘B)" : `Dock ${side} (⌘B)`}
        title={docked ? "Float (⌘B)" : `Dock ${side} (⌘B)`}
        onClick={(e) => {
          store.getState().toggleDock();
          handoffFocus("dock", e.currentTarget);
        }}
        data-companion-action="dock"
        data-testid="companion-dock"
      >
        {docked ? <FloatGlyph /> : <DockGlyph side={side} />}
      </button>
      {!docked && (
        <button
          type="button"
          className={styles.icon}
          aria-label={isFull ? "Restore wide view (⌘⇧F)" : "Full area (⌘⇧F)"}
          title={isFull ? "Restore wide view (⌘⇧F)" : "Full area (⌘⇧F)"}
          aria-pressed={isFull}
          onClick={(e) => {
            store.getState().toggleFocus();
            handoffFocus("focus", e.currentTarget);
          }}
          data-companion-action="focus"
        >
          {isFull ? "⤡" : "⤢"}
        </button>
      )}
      <button
        type="button"
        className={styles.icon}
        aria-label={docked || isFull || hasThread ? "Collapse" : "Collapse (Esc)"}
        title={docked || isFull || hasThread ? "Collapse" : "Collapse (Esc)"}
        onClick={() => {
          store.getState().collapse();
          requestAnimationFrame(() => pill.current?.focus());
        }}
        data-companion-action="collapse"
      >
        —
      </button>
    </>
  );

  /** The docked side's inner edge: drag (pointer-exact) or arrow keys. */
  const resize = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const el = e.currentTarget;
    el.setPointerCapture?.(e.pointerId);
    const s = store.getState();
    s.setResizing(true);
    const move = (ev: PointerEvent) => {
      const st = store.getState();
      st.setWidth(st.side === "right" ? innerWidth - FRAME_PX - ev.clientX : ev.clientX - FRAME_PX);
    };
    const up = () => {
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", up);
      el.removeEventListener("pointercancel", up);
      const st = store.getState();
      st.setResizing(false);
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
    const w = clampWidth(width + (e.key === grow ? WIDTH_STEP : -WIDTH_STEP));
    store.getState().setWidth(w);
    onWidth?.(w);
  };

  let body;
  let showsChat = false;
  if (blocking(conn.status) || (!connected && !chats.data)) body = <ConnStateView state={conn} onSettings={onSettings} />;
  else if (chats.isError)
    body = (
      <div className={styles.empty} role="alert">
        <p>{chats.error instanceof Error ? chats.error.message : "Could not load chats"}</p>
        <button type="button" onClick={() => void chats.refetch()}>
          Retry
        </button>
      </div>
    );
  else if (!chat && noChat && bots.isError)
    body = (
      <div className={styles.empty} role="alert">
        <p>{bots.error instanceof Error ? bots.error.message : "Could not load bots"}</p>
        <button type="button" onClick={() => void bots.refetch()}>
          Retry
        </button>
      </div>
    );
  else if (!chat && noChat && active.length > 0 && !creating)
    body = <BotPicker bots={active} host={conn.host} pairing={pairing} error={pairError} onPick={(b) => void openBot(b)} actions={actions} />;
  else if (!chat && noChat && bots.data) body = <Onboarding actions={actions} onCreate={createBot} />;
  else if (!chat)
    body = (
      <div className={styles.empty}>
        <p>Loading…</p>
      </div>
    );
  else {
    showsChat = true;
    body = (
      <ChatSurface
        chat={chat}
        thread={thread && !isThread(chat) && thread.parent_chat_id === chat.id ? thread : null}
        me={me}
        capabilities={conn.capabilities}
        status={status}
        onSwitcher={() => store.getState().setCmdk(true)}
        draft={threadDraft}
        onOpenThread={(t, o) => {
          // A draft's first send keeps the draft's opener (and the focus).
          const s = store.getState();
          s.openThread(t.id);
          if (!o) return;
          opener.current = o;
          // Opened by a click: its composer takes focus (task 3826).
          s.focusComposer(t.id);
        }}
        onDraftThread={(root, o) => {
          opener.current = o;
          store.getState().draftThread(root);
        }}
        onCloseThread={closeThread}
        onChat={(id) => store.getState().setChat(id)}
        leading={chatListToggle}
        actions={actions}
        splitSurface={isFull}
      />
    );
  }

  const isPill = form === "pill";
  return (
    <div className={styles.stage} data-form={form} data-side={side} data-resizing={resizing || undefined} data-testid="hud">
      <div ref={frame} className={styles.frame} data-testid="companion" data-rc-flash={flashCompanion ? "companion" : undefined} aria-hidden />
      <div ref={content} className={styles.content}>
        <button
          ref={pill}
          type="button"
          className={styles.pill}
          data-on={isPill || undefined}
          aria-hidden={!isPill}
          tabIndex={isPill ? 0 : -1}
          onClick={openFromPill}
          onKeyDown={(e) => {
            if (e.key.length === 1 && !e.metaKey && !e.ctrlKey) openFromPill();
          }}
          data-testid="hud-pill"
        >
          <StateDot state={state} />
          <span className={styles.pillBot}>{bot}</span>
          <span className={styles.pillPlaceholder}>Message {bot}…</span>
          {chat && (
            <span className={styles.pillStatus} data-state={state} data-testid="pill-status">
              {STATE_LABEL[state]}
              {state === "working" && <WorkingGlyph />}
            </span>
          )}
          {unread > 0 && (
            <span className={styles.unread} aria-label={`${unread} unread`}>
              {unread}
            </span>
          )}
        </button>
        <div
          ref={card}
          className={styles.card}
          data-on={!isPill || undefined}
          data-testid="hud-card"
          aria-hidden={isPill}
          inert={isPill}
          role="region"
          aria-label="Chat"
        >
          {noRuntime && showsChat && <RuntimeBanner nodeRunning={nodeRunning} />}
          <div className={styles.body}>
            {showsChat && railVisible && (
              <ChatRail
                chats={list}
                fresh={fresh}
                me={me}
                activeChatId={chatId}
                overlay={railOverlay}
                onSelectChat={(id, readOnly) => {
                  const s = store.getState();
                  s.setChat(id);
                  if (!readOnly) s.focusComposer(id);
                  if (railOverlay) setNarrowChatListOpen(false);
                }}
                onSelectBot={(botName) => {
                  if (railOverlay) setNarrowChatListOpen(false);
                  void openBot(botName);
                }}
                onClose={() => setNarrowChatListOpen(false)}
              />
            )}
            <div className={styles.main} data-chat={showsChat || undefined}>
              {body}
            </div>
          </div>
        </div>
        {docked && (
          <div
            className={styles.resizer}
            role="separator"
            aria-orientation="vertical"
            aria-label="Companion width"
            aria-valuemin={SIDE_WIDTH.min}
            aria-valuemax={SIDE_WIDTH.max}
            aria-valuenow={width}
            tabIndex={0}
            onPointerDown={resize}
            onKeyDown={resizeKey}
            data-testid="companion-resizer"
          />
        )}
      </div>
      {cmdk && (
        <Cmdk
          me={me}
          fresh={fresh}
          activeDriver={drive?.driver ?? drive?.watcher ?? null}
          onTakeOver={() => void api.rcTakeOver()}
          onClose={() => store.getState().setCmdk(false)}
          onPick={(i) => {
            const s = store.getState();
            s.setCmdk(false);
            s.open();
            if (i.bot !== null) return void openBot(i.bot);
            s.setChat(i.chat);
            if (i.thread !== null) s.openThread(i.thread);
            // Read-only items have no composer: focus goes back where it was.
            if (i.rank === 0) s.focusComposer(i.thread ?? i.chat);
          }}
        />
      )}
      {lightbox && (
        <Lightbox
          src={lightbox.src}
          name={lightbox.name}
          download={lightbox.download}
          onClose={() => store.getState().setLightbox(null)}
        />
      )}
    </div>
  );
}
