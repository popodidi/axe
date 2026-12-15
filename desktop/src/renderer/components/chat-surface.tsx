/**
 * `<ChatSurface />`: one primary chat and, when open, its focused one-layer
 * thread. A container query (`@container chat-surface`, breakpoint
 * `chatWide` = 820px) decides the layout wherever it is placed (the
 * floating HUD today, a canvas pane later): wide, the thread sits on the
 * right beside the primary chat; narrow, it replaces the primary chat in
 * place with a back header. Either way the primary chat stays mounted, so
 * its scroll and draft survive. A bot-to-bot chat (the owner reads but is
 * not a member) has no composer.
 */
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { botsOf, isReadOnly, isThread, type Chat, type ChatMessage } from "../../shared/api-types";
import { CAP } from "../../shared/protocol";
import { ApiError, useAxe } from "../api";
import { threadOf, useMessages } from "../chat-data";
import { Composer } from "./composer";
import { MessageView, who } from "./message-view";
import { Markdown } from "./markdown";
import styles from "./chat-surface.module.css";

export function chatTitle(chat: Chat, me: string) {
  const bots = botsOf(chat);
  if (isReadOnly(chat, me) && bots.length >= 2) return `${bots[0]} ↔ ${bots[1]}`;
  return bots[0] ?? chat.title ?? `chat ${chat.id}`;
}

function MessageList({
  chat,
  me,
  inThread,
  readOnly,
  canThread,
  onOpenThread,
  onChat,
  empty,
}: {
  chat: Chat;
  me: string;
  inThread: boolean;
  readOnly: boolean;
  canThread: boolean;
  onOpenThread: (m: ChatMessage, opener: HTMLElement) => void;
  onChat: (id: number) => void;
  empty: ReactNode;
}) {
  const api = useAxe();
  const q = useMessages(chat.id);
  const box = useRef<HTMLDivElement>(null);
  const atEnd = useRef(true);
  const list = q.data;
  const last = list?.[list.length - 1];
  useLayoutEffect(() => {
    const el = box.current;
    if (el && atEnd.current) el.scrollTop = el.scrollHeight;
  }, [list?.length, last?.id]);
  useEffect(() => {
    if (!last || readOnly || last.sender === me) return;
    void api.markRead(chat.id, last.id);
  }, [api, chat.id, last, me, readOnly]);
  let content: ReactNode;
  if (q.isPending) content = <p className={styles.note}>Loading…</p>;
  else if (q.isError)
    content = (
      <div className={styles.note} role="alert">
        <p>{q.error instanceof Error ? q.error.message : "Could not load messages"}</p>
        <button type="button" className={styles.textButton} onClick={() => void q.refetch()}>
          Retry
        </button>
      </div>
    );
  else if (!list?.length) content = <p className={styles.note}>{empty}</p>;
  else
    content = list.map((m) => (
      <MessageView
        key={m.id}
        chat={chat}
        m={m}
        me={me}
        inThread={inThread}
        readOnly={readOnly}
        canThread={canThread}
        onOpenThread={onOpenThread}
        onChat={onChat}
      />
    ));
  return (
    <div
      ref={box}
      className={styles.stream}
      role="log"
      aria-label={inThread ? "Thread messages" : "Messages"}
      onScroll={(e) => {
        const el = e.currentTarget;
        atEnd.current = el.scrollHeight - el.scrollTop - el.clientHeight < 32;
      }}
    >
      <div className={styles.column}>{content}</div>
    </div>
  );
}

function ReadOnlyFooter({ chat }: { chat: Chat }) {
  const api = useAxe();
  const bot = botsOf(chat)[0];
  return (
    <p className={styles.readOnly}>
      Read-only view of bot-to-bot conversation ·{" "}
      <button type="button" className={styles.textButton} onClick={() => void api.openPortal(bot ? `bot:${bot}` : undefined)}>
        Open in Portal ↗
      </button>
    </p>
  );
}

export type ChatSurfaceProps = {
  chat: Chat;
  thread: Chat | null;
  me: string;
  capabilities: string[];
  /** Header controls of the host (the HUD's expand and collapse). */
  actions?: ReactNode;
  status?: ReactNode;
  onSwitcher?: () => void;
  onOpenThread: (thread: Chat, opener: HTMLElement | null) => void;
  onCloseThread: () => void;
  onChat: (id: number) => void;
};

export function ChatSurface({ chat, thread, me, capabilities, actions, status, onSwitcher, onOpenThread, onCloseThread, onChat }: ChatSurfaceProps) {
  const api = useAxe();
  const qc = useQueryClient();
  const [error, setError] = useState("");
  const readOnly = isReadOnly(chat, me);
  const canThread = capabilities.includes(CAP.threads) && !isThread(chat);
  const title = chatTitle(chat, me);
  const root = useMessages(thread ? chat.id : null).data?.find((m) => m.id === thread?.root_message_id);
  const threadReadOnly = thread ? isReadOnly(thread, me) : false;

  const openThread = async (m: ChatMessage, opener: HTMLElement) => {
    setError("");
    try {
      onOpenThread(await threadOf(api, qc, chat.id, m), opener);
    } catch (e) {
      setError(e instanceof ApiError && e.status === 403 ? "Only members can start a thread here" : e instanceof Error ? e.message : "Could not open the thread");
    }
  };

  return (
    <section className={styles.surface} data-thread={thread ? "open" : "closed"} data-testid="chat-surface">
      <div className={styles.primary} data-pane="primary">
        <header className={styles.header}>
          <div className={styles.headerLeft}>
            <button type="button" className={styles.switcher} onClick={onSwitcher} aria-label={`Switch chat (current: ${title})`}>
              {title} <span aria-hidden="true">▾</span>
            </button>
            {readOnly && <span className={styles.badge}>Read-only</span>}
            {status}
          </div>
          <div className={styles.headerRight}>{actions}</div>
        </header>
        {error && (
          <p role="alert" className={styles.banner}>
            {error}
          </p>
        )}
        <MessageList
          chat={chat}
          me={me}
          inThread={false}
          readOnly={readOnly}
          canThread={canThread}
          onOpenThread={(m, o) => void openThread(m, o)}
          onChat={onChat}
          empty={readOnly ? "No messages yet" : `Start a conversation with ${title}`}
        />
        {readOnly ? <ReadOnlyFooter chat={chat} /> : <Composer chatId={chat.id} variant="primary" placeholder={`Message ${title}…`} />}
      </div>
      {thread && (
        <div className={styles.thread} data-pane="thread" role="region" aria-label="Thread">
          <header className={styles.header}>
            <div className={styles.headerLeft}>
              <button type="button" className={styles.back} onClick={onCloseThread} aria-label={`Back to ${title}`}>
                ← {title}
              </button>
              <h2 className={styles.threadTitle}>Thread</h2>
            </div>
            <button type="button" className={styles.close} onClick={onCloseThread} aria-label="Close thread">
              ×
            </button>
          </header>
          {root && (
            <blockquote className={styles.root} aria-label="Thread root">
              <span className={styles.rootSender}>{who(root.sender, me)}</span>
              {root.text.trim() ? <Markdown text={root.text} /> : null}
            </blockquote>
          )}
          <MessageList
            chat={thread}
            me={me}
            inThread
            readOnly={threadReadOnly}
            canThread={false}
            onOpenThread={() => {}}
            onChat={onChat}
            empty="No replies yet"
          />
          {threadReadOnly ? <ReadOnlyFooter chat={thread} /> : <Composer chatId={thread.id} variant="thread" placeholder="Reply in thread…" />}
        </div>
      )}
    </section>
  );
}
