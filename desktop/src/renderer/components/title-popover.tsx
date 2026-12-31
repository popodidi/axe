/**
 * Anchored local navigation popovers:
 * 1. `LocalChatSwitcher` (Focus & Side modes): local chat & recent thread
 *    switcher under `<bot> ▾` with a `Global search… ⌘K` footer.
 * 2. `ScopedThreadPopover` (Full Area Option T1 `<bot> · N threads ▾` AND
 *    sidebar `All N threads · Filter…`): cursor-paged scoped thread browser
 *    backed by `useHubChatThreads` (`GET /api/chats?parent_chat_id=<id>&kind=thread`),
 *    with debounced search, `Include archived` toggle, and keyboard navigation.
 */
import { ago, botState, chatTitle, displayThreadTitle, noThreads, THREAD_PAGE_SIZE } from "@axe-os/client-core";
import { kindIcons } from "@axe-os/tokens";
import { IconShapes } from "@axe-os/ui";
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { botsOf, isReadOnly, isThread, renameableBot, type BotSummary, type Chat } from "../../shared/api-types";
import { useHubChatThreads } from "../hub-client";
import { itemMenu, type ItemActions } from "../link-menu";
import type { BotItem } from "./bot-actions";
import { WorkingGlyph } from "./bot-status";
import { BotMonogram } from "./bot-monogram";
import styles from "./title-popover.module.css";

const NEAR_END_PX = 120;

/** Shared outside-click dismiss hook (ignores clicks inside `containerRef` or `anchorRef`). */
function useOutsideDismiss(
  open: boolean,
  containerRef: React.RefObject<HTMLElement | null>,
  anchorRef: React.RefObject<HTMLElement | null> | undefined,
  onClose: () => void,
) {
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (containerRef.current?.contains(target)) return;
      if (anchorRef?.current?.contains(target)) return;
      onClose();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => document.removeEventListener("pointerdown", onPointerDown, true);
  }, [open, containerRef, anchorRef, onClose]);
}

/** What can be done to the bot the menu is under: the side panel's menu, as rows (a menu of its own would close this one). */
function BotRows({ name, items }: { name: string; items: readonly BotItem[] }) {
  if (items.length === 0) return null;
  const inside = (i: BotItem) => (
    <>
      <svg viewBox="0 0 16 16" className={styles.actionIcon} aria-hidden="true">
        <IconShapes icon={i.icon} />
      </svg>
      <span className={styles.rowLabel}>{i.label}</span>
      {i.note && <span className={styles.meta}>{i.note}</span>}
    </>
  );
  // Not the list's keys: Enter presses the row that has the focus.
  const own = (e: KeyboardEvent) => e.key === "Enter" && e.stopPropagation();
  return (
    <div className={styles.actions} role="group" aria-label={`Actions for ${name}`} data-testid="bot-rows">
      {items.map((i) =>
        i.id === "settings" ? (
          <button key={i.id} data-command="bot.view" data-control="bot-action" data-action={i.id} type="button" className={styles.action} onKeyDown={own} onClick={i.act}>
            {inside(i)}
          </button>
        ) : (
          <button key={i.id} data-command="bot.manage" data-control="bot-action" data-action={i.id} type="button" className={styles.action} data-danger={i.danger} disabled={i.disabled} onKeyDown={own} onClick={i.act}>
            {inside(i)}
          </button>
        ),
      )}
    </div>
  );
}

type LocalRow =
  | { kind: "chat"; id: string; chatId: number; label: string; renames: string | null; readOnly: boolean; working: boolean; unread: number; at: string | null }
  | { kind: "bot"; id: string; bot: string; label: string; working: boolean }
  | { kind: "thread"; id: string; thread: Chat; label: string; working: boolean; unread: number; at: string | null };

export function LocalChatSwitcher({
  chats,
  fresh,
  me,
  activeChatId,
  activeThread,
  anchorRef,
  onSelectChat,
  onSelectBot,
  onSelectThread,
  onOpenCmdk,
  botItems = [],
  native,
  archived,
  onClose,
}: {
  chats: Chat[];
  fresh: BotSummary[];
  me: string;
  activeChatId: number | null;
  activeThread: Chat | null;
  anchorRef?: React.RefObject<HTMLElement | null>;
  onSelectChat: (chatId: number, readOnly: boolean) => void;
  onSelectBot: (botName: string) => void;
  onSelectThread: (thread: Chat) => void;
  onOpenCmdk: () => void;
  /** What can be done to the active chat's bot. */
  botItems?: readonly BotItem[];
  /** The same for the right-click menu of any row. */
  native?: (bot: string) => ItemActions;
  /** Bots left out once their chat is read. */
  archived?: ReadonlySet<string>;
  onClose: () => void;
}) {
  const [q, setQ] = useState("");
  const [sel, setSel] = useState(0);
  const rootRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  useOutsideDismiss(true, rootRef, anchorRef, onClose);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const scopedThreads = useHubChatThreads(activeChatId, { limit: 8, enabled: activeChatId !== null });

  const { primaryRows, threadRows, readOnlyRows, allRows } = useMemo(() => {
    const term = q.trim().toLowerCase();
    const pRows: LocalRow[] = [];
    const roRows: LocalRow[] = [];
    for (const c of chats) {
      if (c.archived_at || isThread(c)) continue;
      const label = chatTitle(c, me);
      if (term && !label.toLowerCase().includes(term)) continue;
      if (archived?.has(renameableBot(c, me) ?? "") && c.unread + (c.thread_summary?.unread ?? 0) === 0) continue;
      if (isReadOnly(c, me)) {
        if (botsOf(c).length < 2) continue;
        roRows.push({
          kind: "chat",
          id: `c${c.id}`,
          chatId: c.id,
          label,
          renames: null,
          readOnly: true,
          working: botState(c.status) === "working",
          unread: 0,
          at: c.updated_at,
        });
      } else {
        pRows.push({
          kind: "chat",
          id: `c${c.id}`,
          chatId: c.id,
          label,
          renames: renameableBot(c, me),
          readOnly: false,
          working: botState(c.status) === "working",
          unread: c.unread + (c.thread_summary?.unread ?? 0),
          at: c.updated_at,
        });
      }
    }
    for (const b of fresh) {
      if (term && !b.name.toLowerCase().includes(term)) continue;
      pRows.push({ kind: "bot", id: `b${b.name}`, bot: b.name, label: b.name, working: b.live_run !== null });
    }

    // Recent threads of active chat (unread first, then last-active descending; no selection promotion)
    const candidateThreads = new Map<number, Chat>();
    for (const t of scopedThreads.chats) {
      if (t.archived_at || t.last_message == null) continue;
      candidateThreads.set(t.id, t);
    }
    for (const c of chats) {
      if (!isThread(c) || c.parent_chat_id !== activeChatId || c.archived_at || c.last_message == null) continue;
      if (!candidateThreads.has(c.id)) candidateThreads.set(c.id, c);
    }
    const sortedThreads = [...candidateThreads.values()].sort((a, b) => {
      const aUnread = a.unread > 0 ? 1 : 0;
      const bUnread = b.unread > 0 ? 1 : 0;
      if (aUnread !== bUnread) return bUnread - aUnread;
      return b.updated_at.localeCompare(a.updated_at) || b.id - a.id;
    });
    const tRows: LocalRow[] = [];
    for (const t of sortedThreads) {
      const label = displayThreadTitle(t);
      if (term && !label.toLowerCase().includes(term)) continue;
      tRows.push({
        kind: "thread",
        id: `t${t.id}`,
        thread: t,
        label,
        working: botState(t.status) === "working",
        unread: t.unread,
        at: t.updated_at,
      });
      if (tRows.length >= 4) break;
    }

    return {
      primaryRows: pRows,
      threadRows: tRows,
      readOnlyRows: roRows,
      allRows: [...pRows, ...tRows, ...roRows],
    };
  }, [chats, fresh, me, q, activeChatId, scopedThreads.chats, archived]);

  const activeIndex = allRows.length > 0 ? Math.min(sel, allRows.length - 1) : -1;

  const activate = (row: LocalRow | undefined) => {
    if (!row) return;
    if (row.kind === "bot") onSelectBot(row.bot);
    else if (row.kind === "chat") onSelectChat(row.chatId, row.readOnly);
    else onSelectThread(row.thread);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (allRows.length) setSel((i) => Math.min(i + 1, allRows.length - 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      if (allRows.length) setSel((i) => Math.max(i - 1, 0));
    } else if (e.key === "Home") {
      e.preventDefault();
      setSel(0);
    } else if (e.key === "End") {
      e.preventDefault();
      if (allRows.length) setSel(allRows.length - 1);
    } else if (e.key === "Enter") {
      e.preventDefault();
      activate(allRows[activeIndex]);
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      onClose();
    }
  };

  const activeChat = useMemo(() => chats.find((x) => x.id === activeChatId), [chats, activeChatId]);
  const activeChatName = activeChat ? chatTitle(activeChat, me) : "";

  const renderRow = (row: LocalRow, idx: number) => {
    const highlighted = idx === activeIndex;
    const isCurrent =
      (row.kind === "chat" && row.chatId === activeChatId && !activeThread) ||
      (row.kind === "thread" && activeThread?.id === row.thread.id);
    const time = row.kind === "bot" ? "" : ago(row.at);
    const bot = row.kind === "chat" ? row.renames : row.kind === "bot" ? row.bot : null;
    const actions: ItemActions = { ...(bot !== null ? native?.(bot) : {}), open: () => activate(row) };
    return (
      <li key={row.id} ref={itemMenu(actions)} role="option" aria-selected={highlighted} className={styles.rowWrap}>
        <button data-command="chat.open"
          data-control="chat-switcher-item"
          type="button"
          className={styles.row}
          data-highlighted={highlighted || undefined}
          data-current={isCurrent || undefined}
          title={row.label}
          onMouseEnter={() => setSel(idx)}
          onClick={() => actions.open?.()}
        >
          <span className={styles.rowMain}>
            {row.kind === "thread" ? (
              <span className={styles.threadDot} data-active={isCurrent || undefined} data-unread={row.unread > 0 || undefined} aria-hidden="true" />
            ) : row.kind === "chat" && row.readOnly ? (
              <span className={styles.roGlyph} aria-hidden="true">
                <svg viewBox="0 0 16 16" className={styles.svgIcon}>
                  <IconShapes icon={kindIcons.readonly} />
                </svg>
              </span>
            ) : (
              <BotMonogram name={row.label} size="cmdk" working={row.working} selected={highlighted || isCurrent} />
            )}
            <span className={styles.rowLabel}>{row.label}</span>
          </span>
          <span className={styles.rowSide}>
            {row.working && (
              <span className={styles.working} aria-label="Working">
                <WorkingGlyph />
              </span>
            )}
            {row.kind !== "bot" && row.unread > 0 && (
              <span className={styles.unread} aria-label={`${row.unread} unread`}>
                {row.unread}
              </span>
            )}
            {row.kind === "bot" && <span className={styles.meta}>New</span>}
            {time && <time className={styles.ago}>{time}</time>}
          </span>
        </button>
      </li>
    );
  };

  let cursor = 0;
  return (
    <div data-command="chat.switcher"
      ref={rootRef}
      className={styles.popover}
      data-mode="local-chats"
      data-testid="local-chat-switcher"
      data-axe-layer="title-popover"
      data-hud-layer="title-popover"
      role="dialog"
      aria-label="Switch chat or thread"
      onKeyDown={onKeyDown}
    >
      <div className={styles.searchBox}>
        <input data-command="search.query"
          data-control="chat-switcher-filter"
          ref={inputRef}
          type="text"
          className={styles.input}
          value={q}
          onChange={(e) => {
            setQ(e.target.value);
            setSel(0);
          }}
          placeholder="Filter chats & threads…"
          aria-label="Filter chats and threads"
        />
      </div>
      <div className={styles.scroll} role="listbox" aria-label="Chats and threads">
        {allRows.length === 0 ? (
          <div className={styles.empty}>No matching chats or threads</div>
        ) : (
          <>
            {primaryRows.length > 0 && (
              <>
                <div className={styles.section}>Bots</div>
                <ul className={styles.list}>{primaryRows.map((r) => renderRow(r, cursor++))}</ul>
              </>
            )}
            {threadRows.length > 0 && (
              <>
                <div className={styles.section}>Recent threads{activeChatName ? ` in ${activeChatName}` : ""}</div>
                <ul className={styles.list}>{threadRows.map((r) => renderRow(r, cursor++))}</ul>
              </>
            )}
            {readOnlyRows.length > 0 && (
              <>
                <div className={styles.section}>Read-only</div>
                <ul className={styles.list}>{readOnlyRows.map((r) => renderRow(r, cursor++))}</ul>
              </>
            )}
          </>
        )}
      </div>
      <BotRows name={activeChatName} items={botItems} />
      <div className={styles.footer}>
        <button data-command="search.toggle"
          type="button"
          className={styles.footerAction}
          data-testid="local-switcher-global-search"
          onClick={onOpenCmdk}
        >
          <span>Global search…</span>
          <kbd className={styles.kbd}>⌘K</kbd>
        </button>
      </div>
    </div>
  );
}

export function ScopedThreadPopover({
  parentChatId,
  parentTitle,
  totalThreads,
  activeThread,
  fallbackThreads = [],
  anchorRef,
  align = "header",
  onSelectThread,
  botItems = [],
  onClose,
}: {
  parentChatId: number;
  parentTitle: string;
  totalThreads: number;
  activeThread: Chat | null;
  fallbackThreads?: Chat[];
  anchorRef?: React.RefObject<HTMLElement | null>;
  align?: "header" | "sidebar";
  onSelectThread: (thread: Chat) => void;
  /** What can be done to the chat's bot. */
  botItems?: readonly BotItem[];
  onClose: () => void;
}) {
  const [q, setQ] = useState("");
  const [includeArchived, setIncludeArchived] = useState(false);
  const [sel, setSel] = useState(0);
  const rootRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  useOutsideDismiss(true, rootRef, anchorRef, onClose);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const pages = useHubChatThreads(parentChatId, {
    q,
    archived: includeArchived,
    limit: THREAD_PAGE_SIZE,
    debounceMs: 200,
    enabled: true,
  });

  const { unreadThreads, recent, allThreads } = useMemo(() => {
    const byId = new Map<number, Chat>();
    const source = pages.chats.length > 0 || pages.loaded ? pages.chats : fallbackThreads;
    const term = q.trim().toLowerCase();
    for (const t of source) {
      if (t.parent_chat_id !== parentChatId) continue;
      if (!includeArchived && t.archived_at) continue;
      if (t.last_message == null) continue;
      if (term && !displayThreadTitle(t).toLowerCase().includes(term)) continue;
      byId.set(t.id, t);
    }

    const byRecent = (a: Chat, b: Chat) => b.updated_at.localeCompare(a.updated_at) || b.id - a.id;
    const unreadGrp: Chat[] = [];
    const recentGrp: Chat[] = [];
    for (const t of byId.values()) {
      if (t.unread > 0) unreadGrp.push(t);
      else recentGrp.push(t);
    }
    unreadGrp.sort(byRecent);
    recentGrp.sort(byRecent);
    return {
      unreadThreads: unreadGrp,
      recent: recentGrp,
      allThreads: [...unreadGrp, ...recentGrp],
    };
  }, [pages.chats, pages.loaded, fallbackThreads, parentChatId, includeArchived, q]);

  const activeIndex = allThreads.length > 0 ? Math.min(sel, allThreads.length - 1) : -1;

  const maybeLoadMore = () => {
    const el = listRef.current;
    if (!el || !pages.next || pages.loadingMore) return;
    if (el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_END_PX) {
      pages.more();
    }
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (allThreads.length) {
        const nextIdx = Math.min(activeIndex + 1, allThreads.length - 1);
        setSel(nextIdx);
        if (allThreads.length - nextIdx <= 5 && pages.next && !pages.loadingMore) pages.more();
      }
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      if (allThreads.length) setSel(Math.max(activeIndex - 1, 0));
    } else if (e.key === "Home") {
      e.preventDefault();
      setSel(0);
    } else if (e.key === "End") {
      e.preventDefault();
      if (allThreads.length) setSel(allThreads.length - 1);
    } else if (e.key === "Enter") {
      e.preventDefault();
      const picked = allThreads[activeIndex];
      if (picked) onSelectThread(picked);
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      onClose();
    }
  };

  const renderThreadRow = (t: Chat, idx: number) => {
    const highlighted = idx === activeIndex;
    const isCurrent = activeThread?.id === t.id;
    const title = displayThreadTitle(t);
    const time = ago(t.updated_at);
    const working = botState(t.status) === "working";
    const open = () => onSelectThread(t);
    return (
      <li key={t.id} ref={itemMenu({ open })} role="option" aria-selected={highlighted} className={styles.rowWrap}>
        <button data-command="chat.open"
          data-control="thread-switcher-item"
          type="button"
          className={styles.row}
          data-highlighted={highlighted || undefined}
          data-current={isCurrent || undefined}
          data-archived={t.archived_at ? "" : undefined}
          title={t.archived_at ? `${title} · Archived` : title}
          onMouseEnter={() => setSel(idx)}
          onClick={open}
        >
          <span className={styles.rowMain}>
            <span className={styles.threadDot} data-active={isCurrent || undefined} data-unread={t.unread > 0 || undefined} aria-hidden="true" />
            <span className={styles.rowLabel}>{title}</span>
          </span>
          <span className={styles.rowSide}>
            {t.archived_at && <span className={styles.meta}>Archived</span>}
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
            {time && <time className={styles.ago}>{time}</time>}
          </span>
        </button>
      </li>
    );
  };

  let cursor = 0;
  const placeholder = totalThreads > 0 ? `Filter ${totalThreads} threads in ${parentTitle}…` : `Filter threads in ${parentTitle}…`;
  return (
    <div data-command="chat.switcher"
      ref={rootRef}
      className={styles.popover}
      data-mode="scoped-threads"
      data-align={align}
      data-testid="scoped-thread-popover"
      data-axe-layer="title-popover"
      data-hud-layer="title-popover"
      role="dialog"
      aria-label={`Threads in ${parentTitle}`}
      onKeyDown={onKeyDown}
    >
      <div className={styles.searchBox}>
        <input data-command="search.query"
          data-control="thread-switcher-filter"
          ref={inputRef}
          type="text"
          className={styles.input}
          value={q}
          onChange={(e) => {
            setQ(e.target.value);
            setSel(0);
          }}
          placeholder={placeholder}
          aria-label={`Filter threads in ${parentTitle}`}
        />
      </div>
      <div ref={listRef} className={styles.scroll} role="listbox" aria-label={`Threads in ${parentTitle}`} onScroll={maybeLoadMore}>
        {pages.loading && allThreads.length === 0 ? (
          <div className={styles.empty} role="status">
            Loading threads…
          </div>
        ) : pages.error && allThreads.length === 0 ? (
          <div className={styles.empty} role="alert">
            {pages.error}
          </div>
        ) : allThreads.length === 0 ? (
          <div className={styles.empty} data-testid="scoped-threads-empty">
            {noThreads(q)}
          </div>
        ) : (
          <>
            {unreadThreads.length > 0 && (
              <>
                <div className={styles.section}>Unread</div>
                <ul className={styles.list}>{unreadThreads.map((t) => renderThreadRow(t, cursor++))}</ul>
              </>
            )}
            {recent.length > 0 && (
              <>
                <div className={styles.section}>Recent</div>
                <ul className={styles.list}>{recent.map((t) => renderThreadRow(t, cursor++))}</ul>
              </>
            )}
            {pages.next && (
              <button data-command="sidebar.threads"
                type="button"
                className={styles.loadMore}
                disabled={pages.loadingMore}
                onClick={() => pages.more()}
                data-testid="scoped-threads-load-more"
              >
                {pages.loadingMore ? "Loading more…" : "Load more threads…"}
              </button>
            )}
          </>
        )}
      </div>
      <BotRows name={parentTitle} items={botItems} />
      <div className={styles.footer}>
        <label className={styles.archiveToggle}>
          <input data-command="sidebar.threads"
            type="checkbox"
            checked={includeArchived}
            onChange={(e) => {
              setIncludeArchived(e.target.checked);
              setSel(0);
            }}
            data-testid="scoped-threads-include-archived"
          />
          <span>Include archived</span>
        </label>
        <span className={styles.footerHint}>Esc to close</span>
      </div>
    </div>
  );
}
