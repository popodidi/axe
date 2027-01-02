/**
 * Inbox list inside `ChatRail`: New & waiting first, Earlier below in grey,
 * 3 lines for waiting task questions and 2 for everything else, hover/focus
 * action buttons, native right-click menu, Archived view, keyboard navigation
 * (arrows, J/K, Enter, E archive-and-next, U unread-and-close, Cmd+Z undo,
 * Esc), and a quiet bottom working-bots strip.
 */
import {
  describeInboxEvent,
  describeInboxGroup,
  mergeInboxEvents,
  moreInboxEventsLabel,
  nextInboxGroupAfterRemoval,
  splitInboxGroups,
  type InboxEventModel,
  type InboxKind,
  type InboxRowModel,
} from "@axe-os/client-core";
import type { InboxEvents, InboxGroup, InboxNotification, Result } from "@axe-os/api-types";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { itemMenu, type ItemActions } from "../link-menu";
import { BotMonogram } from "./bot-monogram";
import styles from "./inbox-rail.module.css";

export type WorkingBotStripItem = {
  chatId: number;
  name: string;
};

/** Shared `Bots | Inbox N` segmented switch used in both the Full rail header and the Side chat header. */
export function InboxTabSwitch({
  activeTab,
  count,
  onTabChange,
}: {
  activeTab: "bots" | "inbox";
  count: number;
  onTabChange: (tab: "bots" | "inbox") => void;
}) {
  return (
    <div className={styles.tabSwitch} role="tablist" aria-label="Sidebar view" data-testid="rail-tab-switch">
      <button
        data-command="chat.expand"
        type="button"
        role="tab"
        className={styles.tabBtn}
        aria-selected={activeTab === "bots"}
        aria-label="Bots"
        data-testid="rail-tab-bots"
        onClick={() => onTabChange("bots")}
      >
        Bots
      </button>
      <button
        data-command="inbox.open"
        type="button"
        role="tab"
        className={styles.tabBtn}
        aria-selected={activeTab === "inbox"}
        aria-label={count > 0 ? `Inbox, ${count} new` : "Inbox"}
        data-testid="rail-tab-inbox"
        onClick={() => onTabChange("inbox")}
      >
        <span>Inbox</span>
        {count > 0 && (
          <span className={styles.tabBadge} data-testid="rail-inbox-count" aria-hidden="true">
            {count}
          </span>
        )}
      </button>
    </div>
  );
}

/** Shared Inbox header actions: Mark all read and Archived toggle. */
export function InboxHeaderActions({
  count,
  archivedView,
  onMarkAllRead,
  onToggleArchivedView,
}: {
  count: number;
  archivedView: boolean;
  onMarkAllRead: () => void;
  onToggleArchivedView: () => void;
}) {
  return (
    <>
      {!archivedView && count > 0 && (
        <button
          data-command="chat.expand"
          type="button"
          className={styles.headerActionBtn}
          aria-label="Mark all read"
          title="Mark all read"
          data-testid="inbox-mark-all-read"
          onClick={onMarkAllRead}
        >
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <path d="M1.5 8.5 4.6 11.6 10.6 4.8" />
            <path d="M7.6 11.6 14.2 4.8" />
          </svg>
        </button>
      )}
      <button
        data-command="chat.expand"
        type="button"
        className={styles.headerActionBtn}
        data-active={archivedView || undefined}
        aria-label={archivedView ? "Back to Inbox" : "Archived"}
        aria-pressed={archivedView}
        title={archivedView ? "Back to Inbox" : "Archived"}
        data-testid="inbox-archived-toggle"
        onClick={onToggleArchivedView}
      >
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <rect x="2.2" y="2.8" width="11.6" height="2.8" rx="0.8" />
          <path d="M3.4 5.6v6.8a1 1 0 0 0 1 1h7.2a1 1 0 0 0 1-1V5.6" />
          <path d="M6.4 8.8h3.2" />
        </svg>
      </button>
    </>
  );
}

function KindGlyph({ kind, tone }: { kind: InboxKind; tone: InboxRowModel["tone"] }) {
  if (kind === "task") {
    if (tone === "danger") {
      // Attention diamond for escalated tasks
      return (
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <path d="M8 2.2 13.8 8 8 13.8 2.2 8Z" />
          <path d="M8 5.4v3.1M8 10.6h.01" />
        </svg>
      );
    }
    return (
      <svg viewBox="0 0 16 16" aria-hidden="true">
        <rect x="2.5" y="2.5" width="11" height="11" rx="2.5" />
        <path d="M5.6 8.2 7.3 9.9 10.6 6.4" />
      </svg>
    );
  }
  if (kind === "service") {
    return (
      <svg viewBox="0 0 16 16" aria-hidden="true">
        <rect x="2.5" y="3" width="11" height="4.2" rx="1.2" />
        <rect x="2.5" y="8.8" width="11" height="4.2" rx="1.2" />
        <circle cx="4.8" cy="5.1" r="0.6" fill="currentColor" stroke="none" />
        <circle cx="4.8" cy="10.9" r="0.6" fill="currentColor" stroke="none" />
      </svg>
    );
  }
  if (kind === "routine") {
    return (
      <svg viewBox="0 0 16 16" aria-hidden="true">
        <path d="M12.5 8a4.5 4.5 0 1 1-1.3-3.2" />
        <path d="M12.5 3.3v2.5H10" />
      </svg>
    );
  }
  if (kind === "runtime") {
    return (
      <svg viewBox="0 0 16 16" aria-hidden="true">
        <rect x="2.5" y="3.2" width="11" height="9.6" rx="2" />
        <path d="M5.2 6.6 7.4 8.3 5.2 10M8.6 10h2.4" />
      </svg>
    );
  }
  if (kind === "node") {
    return (
      <svg viewBox="0 0 16 16" aria-hidden="true">
        <circle cx="8" cy="4.2" r="1.6" />
        <circle cx="4.2" cy="11.5" r="1.6" />
        <circle cx="11.8" cy="11.5" r="1.6" />
        <path d="M7.2 5.6 5 10M8.8 5.6 11 10" />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <circle cx="8" cy="8" r="5.5" />
      <path d="M8 5.4v3M8 10.6h.01" />
    </svg>
  );
}

function ArchiveGlyph() {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <rect x="2.2" y="2.8" width="11.6" height="2.8" rx="0.8" />
      <path d="M3.4 5.6v6.8a1 1 0 0 0 1 1h7.2a1 1 0 0 0 1-1V5.6" />
      <path d="M6.4 8.8h3.2" />
    </svg>
  );
}

function UnarchiveGlyph() {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path d="M4.2 6.4h5.6a3.4 3.4 0 1 1 0 6.8H6.5" />
      <path d="M6.6 4 4.2 6.4l2.4 2.4" />
    </svg>
  );
}

function MarkReadGlyph() {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path d="M3.2 8.4 6.4 11.6 12.8 4.8" />
    </svg>
  );
}

function MarkUnreadGlyph() {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <circle cx="8" cy="8" r="5" />
      <circle cx="8" cy="8" r="2" fill="currentColor" stroke="none" />
    </svg>
  );
}

function ChevronDownGlyph() {
  return (
    <svg viewBox="0 0 12 12" aria-hidden="true">
      <path d="M3 4.5 6 7.5 9 4.5" />
    </svg>
  );
}

function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

type ExtraEventsState = {
  events: InboxNotification[];
  next: number | null;
  loading: boolean;
  error: string | null;
};

function InboxRow({
  row,
  selected,
  archivedView,
  unfolded,
  nowMs,
  extra,
  onToggleUnfold,
  onLoadMore,
  onOpen,
  onOpenEvent,
  onArchive,
  onUnarchive,
  onRead,
  onUnread,
}: {
  row: InboxRowModel;
  selected: boolean;
  archivedView: boolean;
  unfolded: boolean;
  nowMs: number;
  extra: ExtraEventsState | undefined;
  onToggleUnfold: (row: InboxRowModel) => void;
  onLoadMore: (row: InboxRowModel) => void;
  onOpen: (row: InboxRowModel, ev: { metaKey: boolean; ctrlKey: boolean; shiftKey: boolean }) => void;
  onOpenEvent: (row: InboxRowModel, ev: InboxEventModel, mod: { metaKey: boolean; ctrlKey: boolean; shiftKey: boolean }) => void;
  onArchive: (row: InboxRowModel) => void;
  onUnarchive: (row: InboxRowModel) => void;
  onRead: (row: InboxRowModel) => void;
  onUnread: (row: InboxRowModel) => void;
}) {
  // Smooth, interruptible unfold/fold state: keeps the drawer mounted while collapsing
  // and immediately reverses if toggled mid-motion; skips animation under reduced motion.
  const [drawerMounted, setDrawerMounted] = useState(unfolded);
  const [drawerOpen, setDrawerOpen] = useState(unfolded);
  const reduced = prefersReducedMotion();
  if (unfolded && !drawerMounted) setDrawerMounted(true);
  if (unfolded && reduced && !drawerOpen) setDrawerOpen(true);
  if (!unfolded && drawerOpen) setDrawerOpen(false);
  if (!unfolded && reduced && drawerMounted) setDrawerMounted(false);

  useEffect(() => {
    if (unfolded) {
      if (reduced) return;
      const raf = requestAnimationFrame(() => setDrawerOpen(true));
      return () => cancelAnimationFrame(raf);
    }
    if (reduced || !drawerMounted) return;
    const timer = window.setTimeout(() => setDrawerMounted(false), 260);
    return () => window.clearTimeout(timer);
  }, [unfolded, reduced, drawerMounted]);

  const mergedEvents = useMemo(
    () => (drawerMounted ? mergeInboxEvents(row.events, extra?.events ?? []) : []),
    [drawerMounted, row.events, extra?.events],
  );
  const eventModels = useMemo(
    () =>
      drawerMounted
        ? mergedEvents.map((ev) => describeInboxEvent({ group: row.group, kind: row.kind, name: row.title }, ev, { nowMs, archived: archivedView }))
        : [],
    [drawerMounted, mergedEvents, row.group, row.kind, row.title, nowMs, archivedView],
  );
  const hasMore = extra ? extra.next !== null : row.hasMore;
  const moreLabel = moreInboxEventsLabel(row, mergedEvents.length, hasMore);

  const menuActions: ItemActions = archivedView
    ? {
        open: () => onOpen(row, { metaKey: false, ctrlKey: false, shiftKey: false }),
        unarchive: () => onUnarchive(row),
      }
    : {
        open: () => onOpen(row, { metaKey: false, ctrlKey: false, shiftKey: false }),
        ...(row.isUnread ? { markRead: () => onRead(row) } : { markUnread: () => onUnread(row) }),
        archive: () => onArchive(row),
      };

  const iconVisual = row.monogram ? (
    <span className={styles.monogramWrap} aria-hidden="true">
      <BotMonogram name={row.kind === "thread" ? (row.prefix ?? row.title) : row.title} size="rail" selected={selected} />
    </span>
  ) : (
    <span className={styles.iconSlot} data-tone={row.tone} aria-hidden="true">
      <KindGlyph kind={row.kind} tone={row.tone} />
    </span>
  );

  const bodyContent = (
    <span className={styles.body}>
      <span className={styles.titleRow}>
        <span className={styles.title}>{row.title}</span>
      </span>
      {row.isStack && unfolded && row.unfoldedSubtitle ? (
        <span className={styles.snippet} data-lines="2">
          <span className={styles.prefix} data-tone={row.prefix && row.unfoldedSubtitle === row.prefix ? row.prefixTone : "neutral"}>
            {row.unfoldedSubtitle}
          </span>
        </span>
      ) : (
        (row.prefix || row.summary) && (
          <span className={styles.snippet} data-lines={row.maxLines}>
            {row.prefix && (
              <span className={styles.prefix} data-tone={row.prefixTone}>
                {row.prefix}
              </span>
            )}
            {row.prefix && row.summary ? " · " : ""}
            {row.summary}
          </span>
        )
      )}
    </span>
  );

  return (
    <li className={styles.row} data-inbox-group={row.group} data-unfolded={unfolded || undefined}>
      <div
        ref={itemMenu(menuActions)}
        className={styles.rowWrap}
        data-selected={selected || undefined}
        data-earlier={!row.inNewSection || undefined}
        data-stack={row.isStack || undefined}
        data-unfolded={unfolded || undefined}
      >
        {row.isStack ? (
          <div
            className={styles.item}
            data-inbox-row={row.group}
            data-selected={selected || undefined}
            data-earlier={!row.inNewSection || undefined}
            data-unread={row.isUnread || undefined}
            data-stack="true"
            data-stack-depth={row.stackDepth}
            data-unfolded={unfolded || undefined}
          >
            <button
              data-command="chat.expand"
              type="button"
              className={styles.stackTrigger}
              data-testid={`inbox-stack-toggle-${row.group}`}
              data-stack-depth={row.stackDepth}
              data-unfolded={unfolded || undefined}
              aria-expanded={unfolded}
              aria-label={unfolded ? `Fold ${row.title}` : `Unfold ${row.title} (${row.stackBadge} events)`}
              onClick={() => onToggleUnfold(row)}
            >
              {row.stackDepth >= 2 && <span className={styles.stackCard2} aria-hidden="true" />}
              {row.stackDepth >= 1 && <span className={styles.stackCard1} aria-hidden="true" />}
              <span className={styles.stackFront}>{iconVisual}</span>
            </button>
            <button
              data-command="chat.open"
              type="button"
              className={styles.openTrigger}
              data-testid={`inbox-row-${row.group}`}
              data-inbox-row-btn={row.group}
              data-unread={row.isUnread || undefined}
              aria-current={selected ? "true" : undefined}
              aria-label={row.accessibleLabel}
              onClick={(e) => onOpen(row, { metaKey: e.metaKey, ctrlKey: e.ctrlKey, shiftKey: e.shiftKey })}
            >
              {bodyContent}
            </button>
            <span className={styles.trail}>
              {row.time && (
                <time className={styles.time} dateTime={row.createdAt ?? undefined}>
                  {row.time}
                </time>
              )}
              <button
                data-command="chat.expand"
                type="button"
                className={styles.stackPill}
                data-testid={`inbox-stack-pill-${row.group}`}
                data-unread={row.isUnread || undefined}
                data-unfolded={unfolded || undefined}
                aria-expanded={unfolded}
                aria-label={unfolded ? `Fold ${row.title}` : `Unfold ${row.title} (${row.stackBadge} events)`}
                onClick={() => onToggleUnfold(row)}
              >
                <span className={styles.stackPillCount}>{row.stackBadge}</span>
                <span className={styles.stackPillChevron} aria-hidden="true">
                  <ChevronDownGlyph />
                </span>
              </button>
            </span>
          </div>
        ) : (
          <button
            data-command="chat.open"
            type="button"
            className={styles.item}
            data-testid={`inbox-row-${row.group}`}
            data-inbox-row={row.group}
            data-selected={selected || undefined}
            data-earlier={!row.inNewSection || undefined}
            data-unread={row.isUnread || undefined}
            aria-current={selected ? "true" : undefined}
            aria-label={row.accessibleLabel}
            onClick={(e) => onOpen(row, { metaKey: e.metaKey, ctrlKey: e.ctrlKey, shiftKey: e.shiftKey })}
          >
            {iconVisual}
            {bodyContent}
            <span className={styles.trail}>
              {row.time && (
                <time className={styles.time} dateTime={row.createdAt ?? undefined}>
                  {row.time}
                </time>
              )}
              {row.isUnread && <span className={styles.dot} aria-hidden="true" />}
            </span>
          </button>
        )}
        <div className={styles.rowActions} role="group" aria-label={`Actions for ${row.title}`}>
          {archivedView ? (
            <button
              data-command="chat.expand"
              type="button"
              className={styles.rowActionBtn}
              data-testid={`inbox-unarchive-${row.group}`}
              aria-label={`Move ${row.title} to Inbox`}
              title="Move to Inbox"
              onClick={(e) => {
                e.stopPropagation();
                onUnarchive(row);
              }}
            >
              <UnarchiveGlyph />
            </button>
          ) : (
            <>
              <button
                data-command="chat.expand"
                type="button"
                className={styles.rowActionBtn}
                data-testid={`inbox-toggle-read-${row.group}`}
                aria-label={row.isUnread ? `Mark ${row.title} read` : `Mark ${row.title} unread`}
                title={row.isUnread ? "Mark read" : "Mark unread (U)"}
                onClick={(e) => {
                  e.stopPropagation();
                  if (row.isUnread) onRead(row);
                  else onUnread(row);
                }}
              >
                {row.isUnread ? <MarkReadGlyph /> : <MarkUnreadGlyph />}
              </button>
              <button
                data-command="chat.expand"
                type="button"
                className={styles.rowActionBtn}
                data-testid={`inbox-archive-${row.group}`}
                aria-label={`Archive ${row.title}`}
                title="Archive (E)"
                onClick={(e) => {
                  e.stopPropagation();
                  onArchive(row);
                }}
              >
                <ArchiveGlyph />
              </button>
            </>
          )}
        </div>
      </div>
      {row.isStack && drawerMounted && (
        <div
          className={styles.stackDrawer}
          data-open={drawerOpen || undefined}
          data-testid={`inbox-stack-drawer-${row.group}`}
          onTransitionEnd={(e) => {
            if (e.target === e.currentTarget && !unfolded) {
              setDrawerMounted(false);
            }
          }}
        >
          <div className={styles.stackDrawerInner}>
            <ul className={styles.eventList} data-testid={`inbox-stack-events-${row.group}`}>
              {eventModels.map((ev) => (
                <li key={ev.id} className={styles.eventItem}>
                  <button
                    data-command="chat.open"
                    type="button"
                    className={styles.eventBtn}
                    data-testid={`inbox-event-${ev.id}`}
                    data-unread={ev.isUnread || undefined}
                    aria-label={ev.accessibleLabel}
                    onClick={(e) => onOpenEvent(row, ev, { metaKey: e.metaKey, ctrlKey: e.ctrlKey, shiftKey: e.shiftKey })}
                  >
                    <span className={styles.eventDotCol} aria-hidden="true">
                      <span className={styles.eventDot} data-tone={ev.tone} data-unread={ev.isUnread || undefined} />
                    </span>
                    <span className={styles.eventText}>{ev.text}</span>
                    {ev.time && (
                      <time className={styles.eventTime} dateTime={ev.createdAt}>
                        {ev.time}
                      </time>
                    )}
                  </button>
                </li>
              ))}
            </ul>
            {moreLabel && (
              <div className={styles.moreRow}>
                <button
                  data-command="chat.expand"
                  type="button"
                  className={styles.moreBtn}
                  data-testid={`inbox-stack-more-${row.group}`}
                  disabled={extra?.loading}
                  onClick={() => onLoadMore(row)}
                >
                  {extra?.loading ? "Loading…" : moreLabel}
                </button>
                {extra?.error && (
                  <span className={styles.moreError} role="alert">
                    {extra.error}
                  </span>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </li>
  );
}

function isEditableTarget(el: EventTarget | null): boolean {
  if (!(el instanceof HTMLElement)) return false;
  if (el.isContentEditable) return true;
  if (el.closest("[contenteditable='true'], [data-composer-input], input, textarea, select")) return true;
  return false;
}

export function InboxRail({
  groups,
  isPending,
  isError,
  error,
  offline,
  selectedGroup,
  openedGroup,
  archivedView,
  unfoldedGroups,
  scrollTop,
  workingBots,
  keysActive,
  previewKeysActive,
  onSelectGroup,
  onToggleUnfolded,
  onSetUnfolded,
  onScrollTop,
  onOpenRow,
  onOpenEvent,
  onLoadMoreEvents,
  onArchiveRow,
  onUnarchiveRow,
  onReadRow,
  onUnreadRow,
  onUndoArchive,
  onExitArchived,
  onRetry,
  onEscape,
  onOpenWorkingBot,
}: {
  groups: readonly InboxGroup[] | null;
  isPending: boolean;
  isError: boolean;
  error: string | null;
  offline: boolean;
  selectedGroup: string | null;
  openedGroup: string | null;
  archivedView: boolean;
  unfoldedGroups: ReadonlySet<string>;
  scrollTop: number;
  workingBots: readonly WorkingBotStripItem[];
  /** True when full Inbox keys (arrows, J/K, Enter, E, U, Cmd+Z, Esc) should act. */
  keysActive: boolean;
  /** True when a preview modal opened from the Inbox has focus (E, U, Cmd+Z act). */
  previewKeysActive: boolean;
  onSelectGroup: (group: string | null) => void;
  onToggleUnfolded: (group: string) => void;
  onSetUnfolded: (group: string, open: boolean) => void;
  onScrollTop: (top: number) => void;
  onOpenRow: (row: InboxRowModel, mod: { metaKey: boolean; ctrlKey: boolean; shiftKey: boolean }) => void;
  onOpenEvent: (row: InboxRowModel, ev: InboxEventModel, mod: { metaKey: boolean; ctrlKey: boolean; shiftKey: boolean }) => void;
  onLoadMoreEvents: (group: string, before: number, archived: boolean) => Promise<Result<InboxEvents>>;
  onArchiveRow: (row: InboxRowModel, nextRow: InboxRowModel | null) => void;
  onUnarchiveRow: (row: InboxRowModel) => void;
  onReadRow: (row: InboxRowModel) => void;
  onUnreadRow: (row: InboxRowModel) => void;
  onUndoArchive: () => void;
  onExitArchived: () => void;
  onRetry: () => void;
  onEscape: () => void;
  onOpenWorkingBot: (chatId: number) => void;
}) {
  // Rows read during this visit to Inbox stay in place in "New" until the user leaves.
  const [pinnedRead, setPinnedRead] = useState<ReadonlySet<string>>(() => new Set());
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [extraByGroup, setExtraByGroup] = useState<Record<string, ExtraEventsState>>({});
  const scrollRef = useRef<HTMLDivElement>(null);

  // Reset loaded extra pages when switching between Inbox and Archived views.
  const [prevArchivedView, setPrevArchivedView] = useState(archivedView);
  if (prevArchivedView !== archivedView) {
    setPrevArchivedView(archivedView);
    setExtraByGroup({});
  }

  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 60_000);
    return () => window.clearInterval(id);
  }, []);

  // Restore scroll position when returning to Inbox.
  useLayoutEffect(() => {
    if (scrollRef.current && scrollTop > 0) {
      scrollRef.current.scrollTop = scrollTop;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const { newRows, earlierRows, flatRows } = useMemo(() => {
    if (!groups) return { newRows: [], earlierRows: [], flatRows: [] as InboxRowModel[] };
    if (archivedView) {
      const aRows = groups.map((g) => describeInboxGroup(g, { nowMs, archived: true }));
      return { newRows: [] as InboxRowModel[], earlierRows: aRows, flatRows: aRows };
    }
    const { newGroups, earlierGroups } = splitInboxGroups(groups, pinnedRead);
    const nRows = newGroups.map((g) => describeInboxGroup(g, { nowMs, pinnedRead: pinnedRead.has(g.group) }));
    const eRows = earlierGroups.map((g) => describeInboxGroup(g, { nowMs }));
    return { newRows: nRows, earlierRows: eRows, flatRows: [...nRows, ...eRows] };
  }, [groups, pinnedRead, nowMs, archivedView]);

  const unpin = useCallback((groupKey: string) => {
    setPinnedRead((prev) => {
      if (!prev.has(groupKey)) return prev;
      const next = new Set(prev);
      next.delete(groupKey);
      return next;
    });
  }, []);

  const handleOpen = useCallback(
    (row: InboxRowModel, mod: { metaKey: boolean; ctrlKey: boolean; shiftKey: boolean }) => {
      onSelectGroup(row.group);
      if (!archivedView && row.isUnread && !row.isWaiting) {
        setPinnedRead((prev) => {
          if (prev.has(row.group)) return prev;
          const next = new Set(prev);
          next.add(row.group);
          return next;
        });
      }
      onOpenRow(row, mod);
    },
    [archivedView, onOpenRow, onSelectGroup],
  );

  const handleOpenEvent = useCallback(
    (row: InboxRowModel, ev: InboxEventModel, mod: { metaKey: boolean; ctrlKey: boolean; shiftKey: boolean }) => {
      onSelectGroup(row.group);
      if (!archivedView && row.isUnread && !row.isWaiting) {
        setPinnedRead((prev) => {
          if (prev.has(row.group)) return prev;
          const next = new Set(prev);
          next.add(row.group);
          return next;
        });
      }
      onOpenEvent(row, ev, mod);
    },
    [archivedView, onOpenEvent, onSelectGroup],
  );

  const handleToggleUnfold = useCallback(
    (row: InboxRowModel) => {
      if (!row.isStack) return;
      onSelectGroup(row.group);
      onToggleUnfolded(row.group);
    },
    [onSelectGroup, onToggleUnfolded],
  );

  const handleLoadMore = useCallback(
    (row: InboxRowModel) => {
      const cur = extraByGroup[row.group];
      if (cur?.loading) return;
      const before = cur ? cur.next : (row.events[row.events.length - 1]?.id ?? null);
      if (before === null) return;
      const viewFlag = archivedView;
      setExtraByGroup((prev) => ({
        ...prev,
        [row.group]: {
          events: mergeInboxEvents(prev[row.group]?.events ?? [], row.events),
          next: before,
          loading: true,
          error: null,
        },
      }));
      void onLoadMoreEvents(row.group, before, viewFlag).then((res) => {
        setExtraByGroup((prev) => {
          const existing = prev[row.group]?.events ?? [];
          if (!res.ok) {
            return {
              ...prev,
              [row.group]: {
                events: existing,
                next: before,
                loading: false,
                error: res.error || "Could not load more",
              },
            };
          }
          return {
            ...prev,
            [row.group]: {
              events: mergeInboxEvents(existing, res.value.events),
              next: res.value.next,
              loading: false,
              error: null,
            },
          };
        });
      });
    },
    [archivedView, extraByGroup, onLoadMoreEvents],
  );

  // Scroll highlighted row into view when moved via keyboard.
  const scrollRowIntoView = useCallback((groupKey: string) => {
    const el = scrollRef.current?.querySelector<HTMLElement>(`[data-inbox-row="${CSS.escape(groupKey)}"]`);
    el?.scrollIntoView({ block: "nearest" });
  }, []);

  const handleArchive = useCallback(
    (row: InboxRowModel) => {
      const nextKey = nextInboxGroupAfterRemoval(flatRows, row.group);
      const nextRow = nextKey ? (flatRows.find((r) => r.group === nextKey) ?? null) : null;
      unpin(row.group);
      onArchiveRow(row, nextRow);
      if (nextRow) {
        requestAnimationFrame(() => scrollRowIntoView(nextRow.group));
      }
    },
    [flatRows, onArchiveRow, scrollRowIntoView, unpin],
  );

  const handleRead = useCallback(
    (row: InboxRowModel) => {
      if (row.isUnread && !row.isWaiting) {
        setPinnedRead((prev) => {
          if (prev.has(row.group)) return prev;
          const next = new Set(prev);
          next.add(row.group);
          return next;
        });
      }
      onReadRow(row);
    },
    [onReadRow],
  );

  const handleUnread = useCallback(
    (row: InboxRowModel) => {
      unpin(row.group);
      onUnreadRow(row);
    },
    [onUnreadRow, unpin],
  );

  useEffect(() => {
    if (!keysActive && !previewKeysActive) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if (document.querySelector("[data-axe-layer]:not([data-hud-layer])")) return;
      if (isEditableTarget(e.target) || isEditableTarget(document.activeElement)) return;
      if (e.altKey) return;
      const key = e.key;
      const mod = e.metaKey || e.ctrlKey;

      // Cmd+Z / Ctrl+Z: undo Inbox archive step by step (works from Inbox or an Inbox-opened preview).
      if (mod && !e.shiftKey && key.toLowerCase() === "z") {
        e.preventDefault();
        onUndoArchive();
        return;
      }

      // E: archive and advance to next (opens next if an Inbox item is open; only moves highlight otherwise).
      if (!mod && !archivedView && (key === "e" || key === "E")) {
        const targetKey = previewKeysActive ? (openedGroup ?? selectedGroup) : (selectedGroup ?? openedGroup);
        if (!targetKey) return;
        const row = flatRows.find((r) => r.group === targetKey);
        if (!row) return;
        e.preventDefault();
        handleArchive(row);
        return;
      }

      // U: mark unread and close the item so a chat does not immediately read itself again.
      if (!mod && !archivedView && (key === "u" || key === "U")) {
        const targetKey = previewKeysActive ? (openedGroup ?? selectedGroup) : (selectedGroup ?? openedGroup);
        if (!targetKey) return;
        const row = flatRows.find((r) => r.group === targetKey);
        if (!row) return;
        e.preventDefault();
        handleUnread(row);
        return;
      }

      // Navigation and Escape only act when no preview modal is open.
      if (!keysActive) return;

      if (key === "Escape") {
        e.preventDefault();
        if (archivedView) onExitArchived();
        else onEscape();
        return;
      }
      if (flatRows.length === 0) return;
      if (key === "ArrowDown" || (!mod && (key === "j" || key === "J"))) {
        e.preventDefault();
        const idx = selectedGroup ? flatRows.findIndex((r) => r.group === selectedGroup) : -1;
        const next = flatRows[idx < 0 ? 0 : Math.min(flatRows.length - 1, idx + 1)]!;
        onSelectGroup(next.group);
        scrollRowIntoView(next.group);
        return;
      }
      if (key === "ArrowUp" || (!mod && (key === "k" || key === "K"))) {
        e.preventDefault();
        const idx = selectedGroup ? flatRows.findIndex((r) => r.group === selectedGroup) : flatRows.length;
        const prev = flatRows[idx <= 0 ? 0 : idx - 1]!;
        onSelectGroup(prev.group);
        scrollRowIntoView(prev.group);
        return;
      }
      if (key === "ArrowRight" && !mod && selectedGroup) {
        const row = flatRows.find((r) => r.group === selectedGroup);
        if (row?.isStack && !unfoldedGroups.has(row.group)) {
          e.preventDefault();
          onSetUnfolded(row.group, true);
          return;
        }
      }
      if (key === "ArrowLeft" && !mod && selectedGroup) {
        const row = flatRows.find((r) => r.group === selectedGroup);
        if (row && unfoldedGroups.has(row.group)) {
          e.preventDefault();
          onSetUnfolded(row.group, false);
          return;
        }
      }
      if (key === "Enter" && selectedGroup) {
        const active = document.activeElement;
        // Let native button activation handle Enter if focus is on a different control (e.g. tab switch or action button).
        if (
          active instanceof HTMLButtonElement &&
          active.dataset.inboxRow !== selectedGroup &&
          active.dataset.inboxRowBtn !== selectedGroup
        ) {
          return;
        }
        const row = flatRows.find((r) => r.group === selectedGroup);
        if (!row) return;
        e.preventDefault();
        handleOpen(row, { metaKey: e.metaKey, ctrlKey: e.ctrlKey, shiftKey: e.shiftKey });
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    keysActive,
    previewKeysActive,
    archivedView,
    flatRows,
    selectedGroup,
    openedGroup,
    unfoldedGroups,
    onSelectGroup,
    onSetUnfolded,
    handleOpen,
    handleArchive,
    handleUnread,
    onUndoArchive,
    onExitArchived,
    onEscape,
    scrollRowIntoView,
  ]);

  const unreadSectionCount = newRows.filter((r) => r.isUnread || r.isWaiting).length;

  let content: React.ReactNode;
  if (isPending && !groups) {
    content = (
      <div className={styles.skeletonList} role="status" aria-label={archivedView ? "Loading archived items" : "Loading Inbox"} data-testid="inbox-loading">
        {[0, 1, 2, 3].map((i) => (
          <div key={i} className={styles.skeletonRow}>
            <div className={styles.skeletonIcon} />
            <div className={styles.skeletonLines}>
              <div className={`${styles.skeletonLine} ${styles.skeletonLineShort}`} />
              <div className={styles.skeletonLine} />
            </div>
          </div>
        ))}
      </div>
    );
  } else if (offline && (!groups || groups.length === 0)) {
    content = (
      <div className={styles.stateWrap} role="status" data-testid="inbox-offline">
        <span className={styles.stateIcon} aria-hidden="true">
          <svg viewBox="0 0 24 24">
            <path d="M2 12a10 10 0 0 1 18-6M22 12a10 10 0 0 1-18 6M2 2l20 20" />
          </svg>
        </span>
        <span className={styles.stateTitle}>Connection lost</span>
        <span className={styles.stateBody}>Reconnecting to load your Inbox.</span>
        <button data-command="chat.expand" type="button" className={styles.retryBtn} onClick={onRetry}>
          Retry
        </button>
      </div>
    );
  } else if (isError && (!groups || groups.length === 0)) {
    content = (
      <div className={styles.stateWrap} role="alert" data-testid="inbox-error">
        <span className={styles.stateTitle}>Could not load {archivedView ? "Archived" : "Inbox"}</span>
        <span className={styles.stateBody}>{error ?? "Server error"}</span>
        <button data-command="chat.expand" type="button" className={styles.retryBtn} onClick={onRetry}>
          Retry
        </button>
      </div>
    );
  } else if (flatRows.length === 0) {
    content = (
      <div className={styles.stateWrap} data-testid={archivedView ? "inbox-archived-empty" : "inbox-empty"}>
        <span className={styles.stateIcon} aria-hidden="true">
          <svg viewBox="0 0 24 24">
            <path d="M4 13V7a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v6" />
            <path d="M3 13h5l2 3h4l2-3h5v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-5Z" />
          </svg>
        </span>
        <span className={styles.stateTitle}>{archivedView ? "No archived items" : "All caught up"}</span>
        <span className={styles.stateBody}>
          {archivedView ? "Items you archive stay here for 90 days." : "Nothing waiting for you right now."}
        </span>
      </div>
    );
  } else if (archivedView) {
    content = (
      <section aria-label="Archived">
        <ul className={styles.list} data-testid="inbox-archived-list">
          {earlierRows.map((row) => (
            <InboxRow
              key={row.group}
              row={row}
              selected={selectedGroup === row.group}
              archivedView
              unfolded={unfoldedGroups.has(row.group)}
              nowMs={nowMs}
              extra={extraByGroup[row.group]}
              onToggleUnfold={handleToggleUnfold}
              onLoadMore={handleLoadMore}
              onOpen={handleOpen}
              onOpenEvent={handleOpenEvent}
              onArchive={handleArchive}
              onUnarchive={onUnarchiveRow}
              onRead={handleRead}
              onUnread={handleUnread}
            />
          ))}
        </ul>
      </section>
    );
  } else {
    content = (
      <>
        {offline && (
          <div className={styles.offlineBanner} role="status" data-testid="inbox-offline-banner">
            <span>Offline — showing last synced</span>
            <button data-command="chat.expand" type="button" className={styles.retryBtn} onClick={onRetry}>
              Retry
            </button>
          </div>
        )}
        {newRows.length > 0 && (
          <section aria-label="New">
            <div className={styles.sectionHeader}>
              <span>New</span>
              {unreadSectionCount > 0 && <span className={styles.sectionCount}>{unreadSectionCount}</span>}
            </div>
            <ul className={styles.list} data-testid="inbox-new-list">
              {newRows.map((row) => (
                <InboxRow
                  key={row.group}
                  row={row}
                  selected={selectedGroup === row.group}
                  archivedView={false}
                  unfolded={unfoldedGroups.has(row.group)}
                  nowMs={nowMs}
                  extra={extraByGroup[row.group]}
                  onToggleUnfold={handleToggleUnfold}
                  onLoadMore={handleLoadMore}
                  onOpen={handleOpen}
                  onOpenEvent={handleOpenEvent}
                  onArchive={handleArchive}
                  onUnarchive={onUnarchiveRow}
                  onRead={handleRead}
                  onUnread={handleUnread}
                />
              ))}
            </ul>
          </section>
        )}
        {earlierRows.length > 0 && (
          <section aria-label="Earlier">
            <div className={styles.sectionHeader}>
              <span>Earlier</span>
            </div>
            <ul className={styles.list} data-testid="inbox-earlier-list">
              {earlierRows.map((row) => (
                <InboxRow
                  key={row.group}
                  row={row}
                  selected={selectedGroup === row.group}
                  archivedView={false}
                  unfolded={unfoldedGroups.has(row.group)}
                  nowMs={nowMs}
                  extra={extraByGroup[row.group]}
                  onToggleUnfold={handleToggleUnfold}
                  onLoadMore={handleLoadMore}
                  onOpen={handleOpen}
                  onOpenEvent={handleOpenEvent}
                  onArchive={handleArchive}
                  onUnarchive={onUnarchiveRow}
                  onRead={handleRead}
                  onUnread={handleUnread}
                />
              ))}
            </ul>
          </section>
        )}
      </>
    );
  }

  return (
    <div className={styles.root} data-testid="inbox-rail" data-archived-view={archivedView || undefined}>
      {archivedView && (
        <div className={styles.archiveBar} data-testid="inbox-archived-bar">
          <button
            data-command="chat.expand"
            type="button"
            className={styles.archiveBackBtn}
            data-testid="inbox-archived-back"
            onClick={onExitArchived}
          >
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path d="M9.8 3.6 5.4 8l4.4 4.4" />
            </svg>
            <span>Archived</span>
          </button>
        </div>
      )}
      <div
        ref={scrollRef}
        className={styles.scroll}
        data-testid="inbox-rail-scroll"
        onScroll={(e) => {
          if (!archivedView) onScrollTop(e.currentTarget.scrollTop);
        }}
      >
        {content}
      </div>
      {!offline && workingBots.length > 0 && (
        <button
          data-command="chat.open"
          type="button"
          className={styles.workingStrip}
          data-testid="inbox-working-strip"
          aria-label={`${workingBots.map((b) => b.name).join(", ")} working, ${workingBots.length} active`}
          onClick={() => onOpenWorkingBot(workingBots[0]!.chatId)}
        >
          <span className={styles.workingLeft}>
            <span className={styles.workingDot} aria-hidden="true" />
            <span className={styles.workingNames}>
              {workingBots.length <= 2
                ? workingBots.map((b) => b.name).join(", ")
                : `${workingBots[0]!.name}, ${workingBots[1]!.name} +${workingBots.length - 2}`}
            </span>
            <span className={styles.workingLabel}>Working…</span>
          </span>
          <span className={styles.workingCount}>{workingBots.length} active</span>
        </button>
      )}
    </div>
  );
}
