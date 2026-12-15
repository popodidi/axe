/**
 * The floating Chat HUD over the canvas: the Collapsed Pill, the Compact
 * HUD (default) and the Expanded HUD, one card that glides between them
 * (250 ms, 0 under reduced motion). ⌘K opens the hot search from anywhere,
 * ⌘⇧F toggles Expanded, Esc closes only the topmost layer
 * (hud-store.ts). Connection trouble shows inside the card; a reconnect
 * keeps what is on screen readable.
 */
import { useEffect, useMemo, useRef } from "react";
import { botsOf, isReadOnly, isThread, type Chat } from "../../shared/api-types";
import { useChats } from "../chat-data";
import { useHud, useHudStore } from "../hud-store";
import { useConnection } from "../use-connection";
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

  const focusComposer = () =>
    (card.current?.querySelector<HTMLTextAreaElement>('[data-pane="primary"] textarea') ?? null)?.focus();

  useEffect(() => {
    if (chatId === null && list.length) store.getState().setChat(pickDefault(list, me));
  }, [chatId, list, me, store]);

  // A data load after a (re)connect.
  useEffect(() => {
    if (conn.status === "connected") void chats.refetch();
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
  else if (!chat)
    body = (
      <div className={styles.empty}>
        <p>{chats.isPending ? "Loading chats…" : "No chats yet. Message a bot with axe chat send <bot>."}</p>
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
        actions={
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
        }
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
          items={cmdkItems(list, me)}
          onPick={(i) => {
            const s = store.getState();
            s.setCmdk(false);
            s.open();
            s.setChat(i.chat);
            if (i.thread !== null) s.openThread(i.thread);
          }}
        />
      )}
      {lightbox && <Lightbox src={lightbox.src} name={lightbox.name} onClose={() => store.getState().setLightbox(null)} />}
    </div>
  );
}
