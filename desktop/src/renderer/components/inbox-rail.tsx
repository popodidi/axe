/**
 * Inbox list inside `ChatRail`: New & waiting first, Earlier below in grey,
 * 3 lines for waiting task questions and 2 for everything else, keyboard
 * navigation (arrows, J/K, Enter, Esc), and a quiet bottom working-bots strip.
 */
import { describeInboxGroup, splitInboxGroups, type InboxKind, type InboxRowModel } from "@axe-os/client-core";
import type { InboxGroup } from "@axe-os/api-types";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { BotMonogram } from "./bot-monogram";
import styles from "./inbox-rail.module.css";

export type WorkingBotStripItem = {
  chatId: number;
  name: string;
};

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

function InboxRow({
  row,
  selected,
  onOpen,
}: {
  row: InboxRowModel;
  selected: boolean;
  onOpen: (row: InboxRowModel, ev: { metaKey: boolean; ctrlKey: boolean; shiftKey: boolean }) => void;
}) {
  return (
    <li className={styles.row} data-inbox-group={row.group}>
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
        {row.monogram ? (
          <span className={styles.monogramWrap} aria-hidden="true">
            <BotMonogram name={row.kind === "thread" ? (row.prefix ?? row.title) : row.title} size="rail" selected={selected} />
          </span>
        ) : (
          <span className={styles.iconSlot} data-tone={row.tone} aria-hidden="true">
            <KindGlyph kind={row.kind} tone={row.tone} />
          </span>
        )}
        <span className={styles.body}>
          <span className={styles.titleRow}>
            <span className={styles.title}>{row.title}</span>
          </span>
          {(row.prefix || row.summary) && (
            <span className={styles.snippet} data-lines={row.maxLines}>
              {row.prefix && (
                <span className={styles.prefix} data-tone={row.prefixTone}>
                  {row.prefix}
                </span>
              )}
              {row.prefix && row.summary ? " · " : ""}
              {row.summary}
            </span>
          )}
        </span>
        <span className={styles.trail}>
          {row.time && (
            <time className={styles.time} dateTime={row.createdAt ?? undefined}>
              {row.time}
            </time>
          )}
          {row.isUnread && <span className={styles.dot} aria-hidden="true" />}
        </span>
      </button>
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
  scrollTop,
  workingBots,
  keysActive,
  onSelectGroup,
  onScrollTop,
  onOpenRow,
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
  scrollTop: number;
  workingBots: readonly WorkingBotStripItem[];
  /** True when Inbox keys should act (rail visible, no modal open). */
  keysActive: boolean;
  onSelectGroup: (group: string | null) => void;
  onScrollTop: (top: number) => void;
  onOpenRow: (row: InboxRowModel, mod: { metaKey: boolean; ctrlKey: boolean; shiftKey: boolean }) => void;
  onRetry: () => void;
  onEscape: () => void;
  onOpenWorkingBot: (chatId: number) => void;
}) {
  // Rows read during this visit to Inbox stay in place in "New" until the user leaves.
  const [pinnedRead, setPinnedRead] = useState<ReadonlySet<string>>(() => new Set());
  const [nowMs, setNowMs] = useState(() => Date.now());
  const scrollRef = useRef<HTMLDivElement>(null);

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
    const { newGroups, earlierGroups } = splitInboxGroups(groups, pinnedRead);
    const nRows = newGroups.map((g) => describeInboxGroup(g, { nowMs, pinnedRead: pinnedRead.has(g.group) }));
    const eRows = earlierGroups.map((g) => describeInboxGroup(g, { nowMs }));
    return { newRows: nRows, earlierRows: eRows, flatRows: [...nRows, ...eRows] };
  }, [groups, pinnedRead, nowMs]);

  const handleOpen = useCallback(
    (row: InboxRowModel, mod: { metaKey: boolean; ctrlKey: boolean; shiftKey: boolean }) => {
      onSelectGroup(row.group);
      if (row.isUnread && !row.isWaiting) {
        setPinnedRead((prev) => {
          if (prev.has(row.group)) return prev;
          const next = new Set(prev);
          next.add(row.group);
          return next;
        });
      }
      onOpenRow(row, mod);
    },
    [onOpenRow, onSelectGroup],
  );

  // Scroll highlighted row into view when moved via keyboard.
  const scrollRowIntoView = useCallback((groupKey: string) => {
    const el = scrollRef.current?.querySelector<HTMLElement>(`[data-inbox-row="${CSS.escape(groupKey)}"]`);
    el?.scrollIntoView({ block: "nearest" });
  }, []);

  useEffect(() => {
    if (!keysActive) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if (isEditableTarget(e.target) || isEditableTarget(document.activeElement)) return;
      if (e.altKey) return;
      const key = e.key;
      if (key === "Escape") {
        e.preventDefault();
        onEscape();
        return;
      }
      if (flatRows.length === 0) return;
      if (key === "ArrowDown" || (!e.metaKey && !e.ctrlKey && (key === "j" || key === "J"))) {
        e.preventDefault();
        const idx = selectedGroup ? flatRows.findIndex((r) => r.group === selectedGroup) : -1;
        const next = flatRows[idx < 0 ? 0 : Math.min(flatRows.length - 1, idx + 1)]!;
        onSelectGroup(next.group);
        scrollRowIntoView(next.group);
        return;
      }
      if (key === "ArrowUp" || (!e.metaKey && !e.ctrlKey && (key === "k" || key === "K"))) {
        e.preventDefault();
        const idx = selectedGroup ? flatRows.findIndex((r) => r.group === selectedGroup) : flatRows.length;
        const prev = flatRows[idx <= 0 ? 0 : idx - 1]!;
        onSelectGroup(prev.group);
        scrollRowIntoView(prev.group);
        return;
      }
      if (key === "Enter" && selectedGroup) {
        const active = document.activeElement;
        // Let native button activation handle Enter if focus is on a different control (e.g. tab switch).
        if (active instanceof HTMLButtonElement && active.dataset.inboxRow !== selectedGroup) return;
        const row = flatRows.find((r) => r.group === selectedGroup);
        if (!row) return;
        e.preventDefault();
        handleOpen(row, { metaKey: e.metaKey, ctrlKey: e.ctrlKey, shiftKey: e.shiftKey });
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [keysActive, flatRows, selectedGroup, onSelectGroup, handleOpen, onEscape, scrollRowIntoView]);

  const unreadSectionCount = newRows.filter((r) => r.isUnread || r.isWaiting).length;

  let content: React.ReactNode;
  if (isPending && !groups) {
    content = (
      <div className={styles.skeletonList} role="status" aria-label="Loading Inbox" data-testid="inbox-loading">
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
        <span className={styles.stateTitle}>Could not load Inbox</span>
        <span className={styles.stateBody}>{error ?? "Server error"}</span>
        <button data-command="chat.expand" type="button" className={styles.retryBtn} onClick={onRetry}>
          Retry
        </button>
      </div>
    );
  } else if (flatRows.length === 0) {
    content = (
      <div className={styles.stateWrap} data-testid="inbox-empty">
        <span className={styles.stateIcon} aria-hidden="true">
          <svg viewBox="0 0 24 24">
            <path d="M4 13V7a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v6" />
            <path d="M3 13h5l2 3h4l2-3h5v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-5Z" />
          </svg>
        </span>
        <span className={styles.stateTitle}>All caught up</span>
        <span className={styles.stateBody}>Nothing waiting for you right now.</span>
      </div>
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
                <InboxRow key={row.group} row={row} selected={selectedGroup === row.group} onOpen={handleOpen} />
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
                <InboxRow key={row.group} row={row} selected={selectedGroup === row.group} onOpen={handleOpen} />
              ))}
            </ul>
          </section>
        )}
      </>
    );
  }

  return (
    <div className={styles.root} data-testid="inbox-rail">
      <div
        ref={scrollRef}
        className={styles.scroll}
        data-testid="inbox-rail-scroll"
        onScroll={(e) => onScrollTop(e.currentTarget.scrollTop)}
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
