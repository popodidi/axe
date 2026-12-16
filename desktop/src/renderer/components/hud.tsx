/**
 * The floating Chat HUD over the canvas: the Collapsed Pill, the Compact
 * HUD (default) and the Expanded HUD, one card that glides between them
 * (250 ms, 0 under reduced motion). ⌘K opens the hot search from anywhere,
 * ⌘⇧F toggles Expanded, Esc closes only the topmost layer
 * (hud-store.ts). Connection trouble shows inside the card; a reconnect
 * keeps what is on screen readable.
 *
 * With no chat yet but bots on the server (onboarding State d), the card
 * opens one: with one unarchived bot it pairs on its own (`POST
 * /api/chats/pair`) and lands in the chat with the composer focused; with
 * more it shows the Bot Picker. ⌘K also lists bots without a chat.
 */
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { botsOf, isReadOnly, isThread, unchatted, type Chat } from "../../shared/api-types";
import { unwrap, useAxe } from "../api";
import { putChat, useBots, useChats } from "../chat-data";
import { useHud, useHudStore } from "../hud-store";
import { useConnection } from "../use-connection";
import { BotPicker } from "./bot-picker";
import { chatTitle, ChatSurface } from "./chat-surface";
import { Cmdk, cmdkItems } from "./cmdk";
import { blocking, ConnStateView } from "./conn-state";
import { Lightbox } from "./lightbox";
import styles from "./hud.module.css";

/** The chat to show first: the newest the owner can write in. */
function pickDefault(chats: Chat[], me: string): number | null {
  const own = chats.filter((c) => !isThread(c) && !isReadOnly(c, me) && !c.archived_at);
  return (own[0] ?? chats.find((c) => !isThread(c)))?.id ?? null;
}

export function Hud({ onSettings }: { onSettings?: () => void } = {}) {
  const api = useAxe();
  const qc = useQueryClient();
  const conn = useConnection();
  const me = conn.principal;
  const store = useHudStore();
  const mode = useHud((s) => s.mode);
  const chatId = useHud((s) => s.chatId);
  const threadId = useHud((s) => s.threadId);
  const cmdk = useHud((s) => s.cmdk);
  const lightbox = useHud((s) => s.lightbox);
  const connected = conn.status === "connected" || conn.status === "reconnecting";
  const chats = useChats();
  const list = useMemo(() => chats.data ?? [], [chats.data]);
  const chat = list.find((c) => c.id === chatId) ?? null;
  const thread = list.find((c) => c.id === threadId) ?? null;
  const opener = useRef<HTMLElement | null>(null);
  const pill = useRef<HTMLButtonElement>(null);
  const card = useRef<HTMLDivElement>(null);
  const unread = list.filter((c) => !isReadOnly(c, me)).reduce((n, c) => n + c.unread, 0);
  /** State (d): chats loaded, none to show. */
  const noChat = !!chats.data && pickDefault(list, me) === null;
  const bots = useBots(conn.status === "connected", noChat);
  const active = useMemo(() => (bots.data ?? []).filter((b) => !b.archived), [bots.data]);
  const fresh = useMemo(() => unchatted(bots.data ?? [], list, me), [bots.data, list, me]);
  const [pairing, setPairing] = useState<string | null>(null);
  const [pairError, setPairError] = useState<string | null>(null);
  const autoPaired = useRef<string | null>(null);
  const focusNext = useRef(false);

  const focusComposer = () =>
    (card.current?.querySelector<HTMLTextAreaElement>('[data-pane="primary"] textarea') ?? null)?.focus();

  /** Opens (or finds) the owner's chat with `name` and shows it, composer focused. */
  const openBot = useCallback(
    async (name: string) => {
      setPairing(name);
      setPairError(null);
      try {
        const c = await unwrap(api.pairChat(name));
        putChat(qc, c);
        focusNext.current = true;
        const s = store.getState();
        s.open();
        s.setChat(c.id);
      } catch (e) {
        setPairError(`Could not open a chat with ${name}: ${e instanceof Error ? e.message : String(e)}`);
      } finally {
        setPairing(null);
      }
    },
    [api, qc, store],
  );

  // One bot and no chat: pair on our own, once per bot.
  useEffect(() => {
    if (!noChat || conn.status !== "connected" || active.length !== 1) return;
    const only = active[0].name;
    if (autoPaired.current === only) return;
    autoPaired.current = only;
    void openBot(only);
  }, [noChat, conn.status, active, openBot]);

  useEffect(() => {
    if (!focusNext.current || !chat) return;
    focusNext.current = false;
    requestAnimationFrame(focusComposer);
  }, [chat]);

  useEffect(() => {
    if (chatId === null && list.length) store.getState().setChat(pickDefault(list, me));
  }, [chatId, list, me, store]);

  // A data load after a (re)connect.
  useEffect(() => {
    if (conn.status === "connected") {
      void chats.refetch();
      void bots.refetch();
    }
    // Only on the status change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conn.status]);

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
        const s = store.getState();
        if (s.mode === "collapsed") store.setState({ mode: "expanded" });
        else s.toggleExpand();
      } else if (e.key === "Escape" && !e.defaultPrevented) {
        const before = store.getState();
        const closed = before.escape();
        if (closed) e.preventDefault();
        if (closed === "thread") {
          const o = opener.current;
          requestAnimationFrame(() => (o?.isConnected ? o.focus() : focusComposer()));
        }
        if (closed === "compact") requestAnimationFrame(() => pill.current?.focus());
      }
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, [store]);

  const openFromPill = () => {
    store.getState().open();
    requestAnimationFrame(focusComposer);
  };

  const closeThread = () => {
    store.getState().closeThread();
    const o = opener.current;
    requestAnimationFrame(() => (o?.isConnected ? o.focus() : focusComposer()));
  };

  const bot = chat ? chatTitle(chat, me) : (botsOf(list[0] ?? { members: [] })[0] ?? "axe");
  const status =
    conn.status === "reconnecting" ? (
      <span className={styles.meta} data-tone="warning" role="status">
        Reconnecting…
      </span>
    ) : chat?.status === "working" ? (
      <span className={styles.meta}>
        <span className={styles.ring} aria-hidden="true" /> Working…
      </span>
    ) : null;

  const actions = (
    <>
      <button
        type="button"
        className={styles.icon}
        aria-label={mode === "expanded" ? "Compact (⌘⇧F)" : "Expand (⌘⇧F)"}
        aria-pressed={mode === "expanded"}
        onClick={() => store.getState().toggleExpand()}
      >
        {mode === "expanded" ? "⤡" : "⤢"}
      </button>
      <button
        type="button"
        className={styles.icon}
        aria-label="Collapse (Esc)"
        onClick={() => {
          store.getState().collapse();
          requestAnimationFrame(() => pill.current?.focus());
        }}
      >
        —
      </button>
    </>
  );

  let body;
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
  else if (!chat && noChat && active.length > 0)
    body = <BotPicker bots={active} host={conn.host} pairing={pairing} error={pairError} onPick={(b) => void openBot(b)} actions={actions} />;
  else if (!chat)
    body = (
      <div className={styles.empty}>
        {noChat && bots.data ? (
          <>
            <p>No bots on this server yet</p>
            <p className={styles.hint}>Create one in the Portal; it shows up here to chat with.</p>
            <button type="button" onClick={() => void api.openPortal()}>
              Open Portal
            </button>
          </>
        ) : (
          <p>Loading…</p>
        )}
      </div>
    );
  else
    body = (
      <ChatSurface
        chat={chat}
        thread={thread && !isThread(chat) && thread.parent_chat_id === chat.id ? thread : null}
        me={me}
        capabilities={conn.capabilities}
        status={status}
        onSwitcher={() => store.getState().setCmdk(true)}
        onOpenThread={(t, o) => {
          opener.current = o;
          store.getState().openThread(t.id);
        }}
        onCloseThread={closeThread}
        onChat={(id) => store.getState().setChat(id)}
        actions={actions}
      />
    );

  return (
    <div className={styles.stage} data-mode={mode} data-testid="hud">
      <button
        ref={pill}
        type="button"
        className={styles.pill}
        aria-hidden={mode !== "collapsed"}
        tabIndex={mode === "collapsed" ? 0 : -1}
        onClick={openFromPill}
        onKeyDown={(e) => {
          if (e.key.length === 1 && !e.metaKey && !e.ctrlKey) openFromPill();
        }}
        data-testid="hud-pill"
      >
        <span className={styles.dot} data-status={chat?.status} aria-hidden="true" />
        <span className={styles.pillBot}>{bot}</span>
        <span className={styles.pillPlaceholder}>Message {bot}…</span>
        {unread > 0 && (
          <span className={styles.unread} aria-label={`${unread} unread`}>
            {unread}
          </span>
        )}
      </button>
      <div
        ref={card}
        className={styles.card}
        data-testid="hud-card"
        aria-hidden={mode === "collapsed"}
        inert={mode === "collapsed"}
        role="region"
        aria-label="Chat"
      >
        {body}
      </div>
      {cmdk && (
        <Cmdk
          items={cmdkItems(list, me, fresh)}
          onPick={(i) => {
            const s = store.getState();
            s.setCmdk(false);
            s.open();
            if (i.bot !== null) return void openBot(i.bot);
            s.setChat(i.chat);
            if (i.thread !== null) s.openThread(i.thread);
          }}
        />
      )}
      {lightbox && <Lightbox src={lightbox.src} name={lightbox.name} onClose={() => store.getState().setLightbox(null)} />}
    </div>
  );
}
