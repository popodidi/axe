/**
 * Left chat navigation column for full-area mode:
 * - Two-line primary chat rows with Option I1 typographic monogram tiles,
 *   honest metadata subtitles (from server `thread_summary` & status), and
 *   scoped `--pill-selected-*` liquid-glass selection pills.
 * - Single raised pill hierarchy: when a child thread is open, the child
 *   thread wears the raised pill and its parent wears a quiet active-ancestor
 *   tint.
 * - Bounded `K = 4` inline thread sublayer under the active or manually
 *   expanded chat (active open thread always pinned at slot 1 even if beyond
 *   page 1), with per-profile collapse persistence in localStorage and an
 *   explicit `All N threads · Filter…` cursor-paged browser backed by DataHub.
 * - Compact single-line read-only bot-to-bot rows with eye glyph.
 */
import { useCallback, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { botsOf, isReadOnly, isThread, type BotSummary, type Chat } from "../../shared/api-types";
import { useHubChatThreads } from "../hub-client";
import { botState, WorkingGlyph, type BotState } from "./bot-status";
import { BotMonogram } from "./bot-monogram";
import { chatTitle } from "./chat-surface";
import { ago } from "./cmdk";
import { displayThreadTitle, ScopedThreadPopover } from "./title-popover";
import styles from "./chat-rail.module.css";

/** Maximum inline threads shown beneath an expanded chat in the sidebar. */
export const INLINE_THREAD_LIMIT = 4;

export type ChatRailItem = {
  id: string;
  label: string;
  chatId: number | null;
  bot: string | null;
  readOnly: boolean;
  state: BotState;
  unread: number;
  threadTotal: number;
  threadUnread: number;
  threadWorking: number;
  at: string | null;
};

function pluralThreads(n: number): string {
  return n === 1 ? "1 thread" : `${n} threads`;
}

/** Honest second-line context subtitle derived strictly from real chat/thread metadata. */
export function chatSubtitle(item: ChatRailItem): string {
  if (item.bot !== null) return "Start a chat";
  const working = item.state === "working" || item.threadWorking > 0;
  if (item.threadTotal > 0) {
    if (working) return `Working… · ${pluralThreads(item.threadTotal)}`;
    if (item.threadUnread > 0) return `${pluralThreads(item.threadTotal)} · ${item.threadUnread} unread`;
    return `${pluralThreads(item.threadTotal)} · Idle`;
  }
  if (working) return "Working…";
  if (item.state === "waiting") return "Waiting to start";
  return "Idle";
}

/**
 * Ranks up to `limit` (`K = 4`) inline threads for a parent chat:
 * 1. Active open `activeThread` (if belonging to this parent) is ALWAYS pinned at slot 1,
 *    even if older than page 1.
 * 2. Working or unread non-archived, non-empty threads (`updated_at DESC, id DESC`).
 * 3. Remaining recent non-archived, non-empty threads (`updated_at DESC, id DESC`).
 */
export function rankInlineThreads(
  threads: Chat[],
  parentChatId: number,
  activeThread: Chat | null,
  limit = INLINE_THREAD_LIMIT,
): Chat[] {
  const byId = new Map<number, Chat>();
  for (const t of threads) {
    if (t.parent_chat_id !== parentChatId) continue;
    if (t.archived_at && activeThread?.id !== t.id) continue;
    if (t.last_message == null && activeThread?.id !== t.id) continue;
    byId.set(t.id, t);
  }
  const pinned = activeThread && activeThread.parent_chat_id === parentChatId ? activeThread : null;
  if (pinned) byId.delete(pinned.id);

  const rest = [...byId.values()];
  const hot: Chat[] = [];
  const cool: Chat[] = [];
  for (const t of rest) {
    if (botState(t.status) === "working" || t.unread > 0) hot.push(t);
    else cool.push(t);
  }
  const byRecent = (a: Chat, b: Chat) => b.updated_at.localeCompare(a.updated_at) || b.id - a.id;
  hot.sort(byRecent);
  cool.sort(byRecent);

  const out: Chat[] = [];
  if (pinned) out.push(pinned);
  for (const t of [...hot, ...cool]) {
    if (out.length >= limit) break;
    out.push(t);
  }
  return out;
}

/** Writable primary chats first, then unchatted bots, then read-only bot-to-bot chats. */
export function chatRailItems(chats: Chat[], me: string, fresh: BotSummary[] = []): ChatRailItem[] {
  // Fallback local rollup for older servers that don't yet emit `thread_summary`.
  const fallbackByParent = new Map<number, { total: number; unread: number; working: number }>();
  for (const c of chats) {
    if (!isThread(c) || c.archived_at || c.last_message == null || !c.parent_chat_id) continue;
    const cur = fallbackByParent.get(c.parent_chat_id) ?? { total: 0, unread: 0, working: 0 };
    cur.total += 1;
    if (!isReadOnly(c, me)) cur.unread += c.unread;
    if (botState(c.status) === "working") cur.working += 1;
    fallbackByParent.set(c.parent_chat_id, cur);
  }

  const writable: ChatRailItem[] = [];
  const readOnly: ChatRailItem[] = [];
  for (const c of chats) {
    if (c.archived_at || isThread(c)) continue;
    const rollup = c.thread_summary ?? fallbackByParent.get(c.id) ?? { total: 0, unread: 0, working: 0 };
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
        threadTotal: rollup.total,
        threadUnread: 0,
        threadWorking: rollup.working,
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
        threadTotal: rollup.total,
        threadUnread: rollup.unread,
        threadWorking: rollup.working,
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
      threadTotal: 0,
      threadUnread: 0,
      threadWorking: 0,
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

function EyeGlyph() {
  return (
    <svg className={styles.eyeGlyph} viewBox="0 0 16 16" aria-hidden="true">
      <path d="M2.5 8s2.25-3.5 5.5-3.5S13.5 8 13.5 8s-2.25 3.5-5.5 3.5S2.5 8 2.5 8Z" />
      <circle cx="8" cy="8" r="1.5" />
    </svg>
  );
}

function ChevronGlyph({ expanded }: { expanded: boolean }) {
  return (
    <svg className={styles.chevron} data-expanded={expanded || undefined} viewBox="0 0 12 12" aria-hidden="true">
      <path d="M4.25 2.75 7.75 6l-3.5 3.25" />
    </svg>
  );
}

function SearchMiniGlyph() {
  return (
    <svg className={styles.miniGlyph} viewBox="0 0 14 14" aria-hidden="true">
      <circle cx="6" cy="6" r="3.75" />
      <path d="M9 9l2.75 2.75" />
    </svg>
  );
}

function expandedStorageKey(profileId?: string): string {
  return `axe.sidebar.expanded.${profileId || "default"}`;
}

function readExpandedMap(profileId?: string): Record<string, boolean> {
  try {
    const raw = localStorage.getItem(expandedStorageKey(profileId));
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, boolean>;
  } catch {
    // ignore storage errors
  }
  return {};
}

function writeExpandedMap(profileId: string | undefined, map: Record<string, boolean>) {
  try {
    localStorage.setItem(expandedStorageKey(profileId), JSON.stringify(map));
  } catch {
    // ignore storage errors
  }
}

/**
 * Mounted ONLY for expanded chats so collapsed chats make zero thread fetches.
 * Shares DataHub's deduplicated `chat.threads` cache.
 */
function ChatThreadSublayer({
  parentChatId,
  parentTitle,
  threadTotal,
  fallbackThreads,
  activeThread,
  onSelectThread,
  onOpenAllThreads,
}: {
  parentChatId: number;
  parentTitle: string;
  threadTotal: number;
  fallbackThreads: Chat[];
  activeThread: Chat | null;
  onSelectThread: (thread: Chat) => void;
  onOpenAllThreads: (parentChatId: number, parentTitle: string, total: number) => void;
}) {
  const hubThreads = useHubChatThreads(parentChatId, { limit: 12, enabled: true });
  const source = useMemo(() => {
    const map = new Map<number, Chat>();
    for (const t of fallbackThreads) map.set(t.id, t);
    for (const t of hubThreads.chats) map.set(t.id, t);
    return [...map.values()];
  }, [fallbackThreads, hubThreads.chats]);

  const ranked = useMemo(
    () => rankInlineThreads(source, parentChatId, activeThread, INLINE_THREAD_LIMIT),
    [source, parentChatId, activeThread],
  );
  const count = Math.max(threadTotal, ranked.length);
  if (ranked.length === 0 && count === 0) return null;

  return (
    <div className={styles.sublayer} data-testid={`chat-threads-${parentChatId}`}>
      <ul className={styles.threadList}>
        {ranked.map((t) => {
          const selected = activeThread?.id === t.id;
          const title = displayThreadTitle(t);
          const working = botState(t.status) === "working";
          const time = ago(t.updated_at);
          return (
            <li key={t.id} className={styles.row}>
              <button
                type="button"
                className={styles.threadItem}
                aria-current={selected ? "true" : undefined}
                data-chat-rail-item=""
                data-thread-id={t.id}
                data-selected={selected || undefined}
                data-unread={t.unread > 0 || undefined}
                title={title}
                onClick={() => onSelectThread(t)}
              >
                <span
                  className={styles.threadDot}
                  data-selected={selected || undefined}
                  data-unread={t.unread > 0 || undefined}
                  aria-hidden="true"
                />
                <span className={styles.threadLabel}>{title}</span>
                <span className={styles.side}>
                  {working && (
                    <span className={styles.working} aria-label="Working">
                      <WorkingGlyph />
                    </span>
                  )}
                  {t.unread > 0 && (
                    <span className={styles.unread} aria-label={`${t.unread} unread`}>
                      {t.unread}
                    </span>
                  )}
                  {time && (
                    <time className={styles.ago} dateTime={t.updated_at}>
                      {time}
                    </time>
                  )}
                </span>
              </button>
            </li>
          );
        })}
      </ul>
      {count > 0 && (
        <button
          type="button"
          className={styles.allThreads}
          data-chat-rail-item=""
          data-testid={`all-threads-${parentChatId}`}
          onClick={() => onOpenAllThreads(parentChatId, parentTitle, count)}
        >
          <SearchMiniGlyph />
          <span>
            All {count} {count === 1 ? "thread" : "threads"} · Filter…
          </span>
        </button>
      )}
    </div>
  );
}

export function ChatRail({
  chats,
  fresh,
  me,
  profileId,
  activeChatId,
  activeThread = null,
  overlay = false,
  onSelectChat,
  onSelectBot,
  onSelectThread,
  onClose,
}: {
  chats: Chat[];
  fresh: BotSummary[];
  me: string;
  profileId?: string;
  activeChatId: number | null;
  activeThread?: Chat | null;
  overlay?: boolean;
  onSelectChat: (chatId: number, readOnly: boolean) => void;
  onSelectBot: (botName: string) => void;
  onSelectThread?: (thread: Chat) => void;
  onClose?: () => void;
}) {
  const items = useMemo(() => chatRailItems(chats, me, fresh), [chats, me, fresh]);
  const writable = useMemo(() => items.filter((i) => !i.readOnly), [items]);
  const readOnly = useMemo(() => items.filter((i) => i.readOnly), [items]);
  const navRef = useRef<HTMLElement>(null);

  // Per-profile expand/collapse overrides persisted in localStorage.
  const [expandedState, setExpandedState] = useState<{ profileId?: string; map: Record<string, boolean> }>(() => ({
    profileId,
    map: readExpandedMap(profileId),
  }));
  if (expandedState.profileId !== profileId) {
    setExpandedState({ profileId, map: readExpandedMap(profileId) });
  }
  const overrides = expandedState.map;

  const toggleExpanded = useCallback(
    (chatId: number, currentlyExpanded: boolean) => {
      setExpandedState((prev) => {
        const next = { ...prev.map, [String(chatId)]: !currentlyExpanded };
        writeExpandedMap(profileId, next);
        return { profileId, map: next };
      });
    },
    [profileId],
  );

  // Scoped "All N threads · Filter…" popover opened from a sidebar chat's sublayer.
  const [browser, setBrowser] = useState<{ parentChatId: number; parentTitle: string; total: number } | null>(null);

  const threadsByParent = useMemo(() => {
    const m = new Map<number, Chat[]>();
    for (const c of chats) {
      if (!isThread(c) || !c.parent_chat_id) continue;
      const arr = m.get(c.parent_chat_id);
      if (arr) arr.push(c);
      else m.set(c.parent_chat_id, [c]);
    }
    return m;
  }, [chats]);

  const onListKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    if (browser) return;
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp" && e.key !== "Home" && e.key !== "End") return;
    const buttons = [...(navRef.current?.querySelectorAll<HTMLButtonElement>("button[data-chat-rail-item]") ?? [])];
    if (!buttons.length) return;
    const idx = buttons.indexOf(document.activeElement as HTMLButtonElement);
    e.preventDefault();
    if (e.key === "Home") buttons[0]?.focus();
    else if (e.key === "End") buttons[buttons.length - 1]?.focus();
    else if (e.key === "ArrowDown") buttons[idx < 0 ? 0 : Math.min(idx + 1, buttons.length - 1)]?.focus();
    else if (e.key === "ArrowUp") buttons[idx < 0 ? buttons.length - 1 : Math.max(idx - 1, 0)]?.focus();
  };

  const renderItem = (item: ChatRailItem) => {
    const isActiveChat = item.chatId !== null && item.chatId === activeChatId;
    const hasActiveChildThread = isActiveChat && activeThread !== null && activeThread.parent_chat_id === item.chatId;
    // Single raised pill rule: parent wears active-ancestor tint when a child thread wears the raised pill.
    const selected = isActiveChat && !hasActiveChildThread;
    const activeAncestor = hasActiveChildThread;
    const time = ago(item.at);

    if (item.readOnly) {
      return (
        <li key={item.id} className={styles.row}>
          <button
            type="button"
            className={styles.roItem}
            aria-current={selected ? "true" : undefined}
            data-chat-rail-item=""
            data-selected={selected || undefined}
            data-readonly=""
            title={`${item.label} · Read-only`}
            onClick={() => {
              if (item.chatId !== null) onSelectChat(item.chatId, true);
            }}
          >
            <EyeGlyph />
            <span className={styles.label}>{item.label}</span>
            <span className={styles.side}>
              {time && (
                <time className={styles.ago} dateTime={item.at ?? undefined}>
                  {time}
                </time>
              )}
            </span>
          </button>
        </li>
      );
    }

    const hasThreads =
      item.chatId !== null && (item.threadTotal > 0 || (activeThread !== null && activeThread.parent_chat_id === item.chatId));
    const override = item.chatId !== null ? overrides[String(item.chatId)] : undefined;
    const isExpanded = hasThreads && (override !== undefined ? override : isActiveChat);
    const totalUnread = item.unread + (isExpanded ? 0 : item.threadUnread);
    const working = item.state === "working" || item.threadWorking > 0;
    const subtitle = chatSubtitle(item);

    return (
      <li key={item.id} className={styles.row}>
        <div
          className={styles.primaryWrap}
          data-selected={selected || undefined}
          data-active-ancestor={activeAncestor || undefined}
        >
          <button
            type="button"
            className={styles.item}
            aria-current={selected ? "true" : undefined}
            data-chat-rail-item=""
            data-selected={selected || undefined}
            data-active-ancestor={activeAncestor || undefined}
            data-unread={totalUnread > 0 || undefined}
            title={item.label}
            onClick={() => {
              if (item.bot !== null) onSelectBot(item.bot);
              else if (item.chatId !== null) onSelectChat(item.chatId, false);
            }}
          >
            <BotMonogram name={item.label} size="rail" working={working} selected={selected || activeAncestor} />
            <span className={styles.textCol}>
              <span className={styles.label}>{item.label}</span>
              <span className={styles.subtitle}>{subtitle}</span>
            </span>
            <span className={styles.trailCol}>
              <span className={styles.trailTop}>
                {working && (
                  <span className={styles.working} aria-label="Working">
                    <WorkingGlyph />
                  </span>
                )}
                {totalUnread > 0 && (
                  <span className={styles.unread} aria-label={`${totalUnread} unread`}>
                    {totalUnread}
                  </span>
                )}
                {item.bot !== null && <span className={styles.hint}>New</span>}
              </span>
              {time && (
                <time className={styles.ago} dateTime={item.at ?? undefined}>
                  {time}
                </time>
              )}
            </span>
          </button>
          {hasThreads && item.chatId !== null && (
            <button
              type="button"
              className={styles.expandBtn}
              aria-label={isExpanded ? `Collapse threads for ${item.label}` : `Expand threads for ${item.label}`}
              aria-expanded={isExpanded}
              data-testid={`chat-expand-${item.chatId}`}
              onClick={(e) => {
                e.stopPropagation();
                toggleExpanded(item.chatId!, isExpanded);
              }}
            >
              <ChevronGlyph expanded={isExpanded} />
            </button>
          )}
        </div>
        {isExpanded && item.chatId !== null && onSelectThread && (
          <ChatThreadSublayer
            parentChatId={item.chatId}
            parentTitle={item.label}
            threadTotal={item.threadTotal}
            fallbackThreads={threadsByParent.get(item.chatId) ?? []}
            activeThread={activeThread && activeThread.parent_chat_id === item.chatId ? activeThread : null}
            onSelectThread={onSelectThread}
            onOpenAllThreads={(parentChatId, parentTitle, total) => setBrowser({ parentChatId, parentTitle, total })}
          />
        )}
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
        <span className={styles.headerRight}>
          <span className={styles.count}>{writable.length}</span>
          {overlay && onClose && (
            <button type="button" className={styles.close} aria-label="Close chat list" onClick={onClose}>
              ×
            </button>
          )}
        </span>
      </div>
      <div className={styles.scroll}>
        <ul className={styles.list}>{writable.map(renderItem)}</ul>
        {readOnly.length > 0 && (
          <>
            <div className={styles.section}>
              <span>Read-only</span>
              <span className={styles.count}>{readOnly.length}</span>
            </div>
            <ul className={styles.list}>{readOnly.map(renderItem)}</ul>
          </>
        )}
      </div>
      {browser && onSelectThread && (
        <ScopedThreadPopover
          parentChatId={browser.parentChatId}
          parentTitle={browser.parentTitle}
          totalThreads={browser.total}
          activeThread={activeThread && activeThread.parent_chat_id === browser.parentChatId ? activeThread : null}
          fallbackThreads={threadsByParent.get(browser.parentChatId) ?? []}
          align="sidebar"
          onSelectThread={(t) => {
            setBrowser(null);
            onSelectThread(t);
          }}
          onClose={() => setBrowser(null)}
        />
      )}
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
