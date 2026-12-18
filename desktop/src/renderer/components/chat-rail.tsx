/**
 * Left chat navigation column for full-area mode: lists active direct chats,
 * unchatted bots and read-only bot-to-bot chats using existing chat/status/
 * unread primitives. Docked on the left where space permits, or shown as a
 * dismissible overlay drawer at narrow widths.
 */
import { useMemo, useRef, type KeyboardEvent } from "react";
import { botsOf, isReadOnly, isThread, type BotSummary, type Chat } from "../../shared/api-types";
import { botState, StateDot, WorkingGlyph, type BotState } from "./bot-status";
import { chatTitle } from "./chat-surface";
import { ago } from "./cmdk";
import styles from "./chat-rail.module.css";

export type ChatRailItem = {
  id: string;
  label: string;
  chatId: number | null;
  bot: string | null;
  readOnly: boolean;
  state: BotState;
  unread: number;
  at: string | null;
};

/** Writable primary chats first, then unchatted bots, then read-only bot-to-bot chats. */
export function chatRailItems(chats: Chat[], me: string, fresh: BotSummary[] = []): ChatRailItem[] {
  const writable: ChatRailItem[] = [];
  const readOnly: ChatRailItem[] = [];
  for (const c of chats) {
    if (c.archived_at || isThread(c)) continue;
    if (isReadOnly(c, me)) {
      if (botsOf(c).length < 2) continue;
      readOnly.push({
        id: `c${c.id}`,
        label: chatTitle(c, me),
        chatId: c.id,
        bot: null,
        readOnly: true,
        state: botState(c.status),
        unread: 0,
        at: c.updated_at,
      });
    } else {
      writable.push({
        id: `c${c.id}`,
        label: chatTitle(c, me),
        chatId: c.id,
        bot: null,
        readOnly: false,
        state: botState(c.status),
        unread: c.unread,
        at: c.updated_at,
      });
    }
  }
  for (const b of fresh) {
    writable.push({
      id: `b${b.name}`,
      label: b.name,
      chatId: null,
      bot: b.name,
      readOnly: false,
      state: b.live_run !== null ? "working" : "idle",
      unread: 0,
      at: null,
    });
  }
  return [...writable, ...readOnly];
}

/** Quiet sidebar-left icon for toggling the full-area chat list. */
export function ChatListGlyph() {
  return (
    <svg className={styles.glyph} viewBox="0 0 16 16" aria-hidden>
      <rect x="1.75" y="2.75" width="12.5" height="10.5" rx="2.5" />
      <path d="M6 2.75v10.5" />
      <path d="M3.4 5.75h1.2M3.4 8h1.2M3.4 10.25h1.2" />
    </svg>
  );
}

export function ChatRail({
  chats,
  fresh,
  me,
  activeChatId,
  overlay = false,
  onSelectChat,
  onSelectBot,
  onClose,
}: {
  chats: Chat[];
  fresh: BotSummary[];
  me: string;
  activeChatId: number | null;
  overlay?: boolean;
  onSelectChat: (chatId: number, readOnly: boolean) => void;
  onSelectBot: (botName: string) => void;
  onClose?: () => void;
}) {
  const items = useMemo(() => chatRailItems(chats, me, fresh), [chats, me, fresh]);
  const writable = useMemo(() => items.filter((i) => !i.readOnly), [items]);
  const readOnly = useMemo(() => items.filter((i) => i.readOnly), [items]);
  const navRef = useRef<HTMLElement>(null);

  const onListKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp" && e.key !== "Home" && e.key !== "End") return;
    const buttons = [...(navRef.current?.querySelectorAll<HTMLButtonElement>('button[data-chat-rail-item]') ?? [])];
    if (!buttons.length) return;
    const idx = buttons.indexOf(document.activeElement as HTMLButtonElement);
    e.preventDefault();
    if (e.key === "Home") buttons[0]?.focus();
    else if (e.key === "End") buttons[buttons.length - 1]?.focus();
    else if (e.key === "ArrowDown") buttons[idx < 0 ? 0 : Math.min(idx + 1, buttons.length - 1)]?.focus();
    else if (e.key === "ArrowUp") buttons[idx < 0 ? buttons.length - 1 : Math.max(idx - 1, 0)]?.focus();
  };

  const renderItem = (item: ChatRailItem) => {
    const selected = item.chatId !== null && item.chatId === activeChatId;
    const time = ago(item.at);
    return (
      <li key={item.id} className={styles.row}>
        <button
          type="button"
          className={styles.item}
          aria-current={selected ? "true" : undefined}
          data-chat-rail-item=""
          data-selected={selected || undefined}
          data-readonly={item.readOnly || undefined}
          title={item.readOnly ? `${item.label} · Read-only` : item.label}
          onClick={() => {
            if (item.bot !== null) onSelectBot(item.bot);
            else if (item.chatId !== null) onSelectChat(item.chatId, item.readOnly);
          }}
        >
          <StateDot state={item.state} />
          <span className={styles.label}>{item.label}</span>
          <span className={styles.side}>
            {item.state === "working" && (
              <span className={styles.working} aria-label="Working">
                <WorkingGlyph />
              </span>
            )}
            {item.unread > 0 && (
              <span className={styles.unread} aria-label={`${item.unread} unread`}>
                {item.unread}
              </span>
            )}
            {item.bot !== null && <span className={styles.hint}>New</span>}
            {time && (
              <time className={styles.ago} dateTime={item.at ?? undefined}>
                {time}
              </time>
            )}
          </span>
        </button>
      </li>
    );
  };

  const rail = (
    <nav
      ref={navRef}
      className={styles.rail}
      data-overlay={overlay || undefined}
      data-testid="chat-rail"
      aria-label="Chats"
      onKeyDown={onListKeyDown}
    >
      <div className={styles.header}>
        <span className={styles.title}>Chats</span>
        {overlay && onClose && (
          <button type="button" className={styles.close} aria-label="Close chat list" onClick={onClose}>
            ×
          </button>
        )}
      </div>
      <div className={styles.scroll}>
        <ul className={styles.list}>{writable.map(renderItem)}</ul>
        {readOnly.length > 0 && (
          <>
            <div className={styles.section}>Read-only</div>
            <ul className={styles.list}>{readOnly.map(renderItem)}</ul>
          </>
        )}
      </div>
    </nav>
  );

  if (!overlay) return rail;
  return (
    <div
      className={styles.scrim}
      data-testid="chat-rail-scrim"
      onMouseDown={(e) => {
        if (e.target !== e.currentTarget) return;
        e.preventDefault();
        onClose?.();
      }}
    >
      {rail}
    </div>
  );
}
