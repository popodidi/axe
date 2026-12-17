/**
 * `<ChatSurface />`: one primary chat and, when open, its focused one-layer
 * thread. A container query (`@container chat-surface`, breakpoint
 * `chatWide` = 820px) decides the layout wherever it is placed (the
 * floating HUD today, a canvas pane later): wide, the thread sits on the
 * right beside the primary chat; narrow, it replaces the primary chat in
 * place with a back header. Either way the primary chat stays mounted, so
 * its scroll and draft survive. A bot-to-bot chat (the owner reads but is
 * not a member) has no composer.
 *
 * Wide, the boundary between the two is a separator: drag it, or focus it
 * and use the arrows (Home/End for the limits, double-click for the
 * default); the width is kept across restarts (`THREAD_WIDTH_KEY`).
 *
 * The message lane spans the card. Scrolled up, a ↓ button returns to the
 * end and counts messages that arrived meanwhile. At the end, the lane stays
 * pinned there while content grows late (an image or preview loading after
 * its message renders); only scrolling up unpins it. One's own new message
 * rises into place while the list glides to it (instant under reduced
 * motion). Above the composer, a status line shows what the bot is doing.
 *
 * A thread lists its root message first, as a normal message in the same
 * scroll (not pinned, no accent), then one "N replies" separator row with a
 * hairline rule, then the replies (the Slack pattern). The root's Show in
 * chat scrolls the main chat to it (loading older history until it is
 * there) and marks it briefly; narrow, the thread closes first.
 *
 * Reply in thread on a message without replies opens a draft thread
 * (task 3826): the same pane on its root with an empty composer, nothing
 * stored. The first send creates the thread and posts to it; closing the
 * draft leaves nothing. A thread with no messages (opened before, never
 * written in) counts as none: no pill, and opening it is a draft too.
 *
 * A reply's quote (Reply, or a bot's `reply_to`) scrolls its own list to
 * the original the same way, loading older history until it is there.
 *
 * The thread pane opens and closes with the shared side-panel motion
 * (`@axe-os/ui` SlidePane): wide, the boundary moves; narrow, the pane
 * slides over the primary chat from the right. Reduced motion: at once.
 */
import { SlidePane, usePaneMotion } from "@axe-os/ui";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import { botsOf, flagsOf, isReadOnly, isThread, type Chat, type ChatMessage } from "../../shared/api-types";
import { CAP } from "../../shared/protocol";
import { ApiError, useAxe } from "../api";
import { hasReplies, keys, loadUntil, threadOf, useMessages } from "../chat-data";
import { StatusLine } from "./bot-status";
import { Composer } from "./composer";
import { MessageView, type Decision } from "./message-view";
import styles from "./chat-surface.module.css";

/** Whether the window has focus and shows: only then does reading mark
 * read (a hidden or background window leaves the notification unread). */
export function useWindowAttended(): boolean {
  const now = () => document.hasFocus() && document.visibilityState === "visible";
  const [on, setOn] = useState(now);
  useEffect(() => {
    const update = () => setOn(now());
    window.addEventListener("focus", update);
    window.addEventListener("blur", update);
    document.addEventListener("visibilitychange", update);
    return () => {
      window.removeEventListener("focus", update);
      window.removeEventListener("blur", update);
      document.removeEventListener("visibilitychange", update);
    };
  }, []);
  return on;
}

export function chatTitle(chat: Chat, me: string) {
  const bots = botsOf(chat);
  if (isReadOnly(chat, me) && bots.length >= 2) return `${bots[0]} ↔ ${bots[1]}`;
  return bots[0] ?? chat.title ?? `chat ${chat.id}`;
}

/** Within this of the end, the list counts as at the end (and follows). */
const AT_END_PX = 32;
/** How long a message a jump landed on stays marked (`--flash-duration`). */
export const FLASH_MS = 1600;

/** A request to scroll the list to message `id` (`n` makes a repeat new). */
export type Jump = { id: number; n: number };

const reduced = () => typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;

/** Scrolls to the end; true when a glide (smooth) is under way to get there. */
function toEnd(el: HTMLElement, smooth: boolean) {
  const top = el.scrollHeight;
  // Already there: no glide, so no scroll event would ever end one.
  if (top - el.scrollTop - el.clientHeight < 1) return false;
  if (smooth && !reduced() && typeof el.scrollTo === "function") {
    el.scrollTo({ top, behavior: "smooth" });
    return true;
  }
  el.scrollTop = top;
  return false;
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
  root,
  draft = false,
  jump = null,
  onShowInChat,
}: {
  chat: Chat;
  me: string;
  inThread: boolean;
  readOnly: boolean;
  canThread: boolean;
  onOpenThread: (m: ChatMessage, opener: HTMLElement) => void;
  onChat: (id: number) => void;
  empty: ReactNode;
  /** A thread's root message: first in the scroll, before the replies separator. */
  root?: { chat: Chat; m: ChatMessage; readOnly: boolean; quoted?: ChatMessage };
  /** A draft thread: no chat yet, so no messages to load (`chat` is the parent). */
  draft?: boolean;
  /** Scroll to this message (loading older history first) and mark it. */
  jump?: Jump | null;
  /** The root's Show in chat. */
  onShowInChat?: (id: number) => void;
}) {
  const api = useAxe();
  const qc = useQueryClient();
  const q = useMessages(draft ? null : chat.id);
  const box = useRef<HTMLDivElement>(null);
  const column = useRef<HTMLDivElement>(null);
  /** Pinned to the end: new messages and late-growing content keep it there. */
  const atEnd = useRef(true);
  /** A glide to the end is under way (its scroll events must not unpin). */
  const gliding = useRef(false);
  /** The last scroll offset seen: a smaller one is the user scrolling up. */
  const lastTop = useRef(0);
  const [away, setAway] = useState(false);
  const [unseen, setUnseen] = useState(0);
  /** Ids already on screen: only messages after the first load are new. */
  const seen = useRef<Set<number> | null>(null);
  const [entering, setEntering] = useState<number | null>(null);
  /** A jump from the host (Show in chat) or from a reply's quote here. */
  const [goto, setGoto] = useState<Jump | null>(jump);
  const [hostJump, setHostJump] = useState(jump);
  if (jump !== hostJump) {
    setHostJump(jump);
    if (jump) setGoto(jump);
  }
  const showQuoted = (id: number) => setGoto((g) => ({ id, n: (g?.n ?? 0) + 1 }));
  /** A jump's message once it is in the list, until it is scrolled to. */
  const [target, setTarget] = useState<number | null>(null);
  const [flash, setFlash] = useState<number | null>(null);
  const list = q.data;
  const last = list?.[list.length - 1];
  useLayoutEffect(() => {
    const el = box.current;
    if (!list) return;
    const known = seen.current;
    // New means after the newest shown: older history loaded for a jump is not.
    const newest = known && known.size ? Math.max(...known) : -Infinity;
    const fresh = known ? list.filter((m) => !known.has(m.id) && m.id > newest) : [];
    seen.current = new Set(list.map((m) => m.id));
    if (!el) return;
    const mine = fresh.some((m) => m.sender === me);
    if (mine) {
      // One's own send: it rises into place while the list glides to it.
      setEntering(fresh.findLast((m) => m.sender === me)!.id);
      atEnd.current = true;
      setAway(false);
      setUnseen(0);
      gliding.current = toEnd(el, true);
    } else if (atEnd.current) toEnd(el, false);
    else if (fresh.length) setUnseen((n) => n + fresh.length);
  }, [list, me]);
  // Late growth (an image loading, a ref card resolving, the lane resizing):
  // pinned, follow it to the end, continuing a glide under way.
  useEffect(() => {
    const el = box.current;
    if (!el || typeof ResizeObserver !== "function") return;
    const ro = new ResizeObserver(() => {
      if (atEnd.current) gliding.current = toEnd(el, gliding.current);
    });
    ro.observe(el);
    if (column.current) ro.observe(column.current);
    return () => ro.disconnect();
  }, []);
  const attended = useWindowAttended();
  useEffect(() => {
    if (!attended || !last || readOnly || last.sender === me) return;
    void api.markRead(chat.id, last.id);
  }, [api, attended, chat.id, last, me, readOnly]);
  // A jump: older pages may arrive first, and must not pull the list to its end.
  useEffect(() => {
    if (!goto) return;
    let live = true;
    atEnd.current = false;
    void loadUntil(api, qc, chat.id, goto.id)
      .then((found) => live && found && setTarget(goto.id))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [api, qc, chat.id, goto]);
  useLayoutEffect(() => {
    if (target === null) return;
    const el = box.current?.querySelector<HTMLElement>(`[data-message-id="${target}"]`);
    if (!el) return;
    setTarget(null);
    el.scrollIntoView?.({ block: "center", behavior: reduced() ? "auto" : "smooth" });
    setAway(true);
    setFlash(target);
  }, [target, list]);
  useEffect(() => {
    if (flash === null) return;
    const t = setTimeout(() => setFlash(null), FLASH_MS);
    return () => clearTimeout(t);
  }, [flash]);
  // The press each message got (a `button` message names it): its buttons show as decided.
  const byId = useMemo(() => new Map((list ?? []).map((x) => [x.id, x])), [list]);
  const decided = useMemo(() => {
    const out = new Map<number, Decision>();
    for (const x of list ?? []) {
      const p = x.kind === "button" ? flagsOf(x).press : undefined;
      if (p) out.set(p.message, { data: p.data });
    }
    return out;
  }, [list]);
  let content: ReactNode;
  if (draft) content = <p className={styles.note}>{empty}</p>;
  else if (q.isPending) content = <p className={styles.note}>Loading…</p>;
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
    content = list.map((m, i) => (
      <MessageView
        key={m.id}
        chat={chat}
        m={m}
        me={me}
        inThread={inThread}
        readOnly={readOnly}
        canThread={canThread}
        entering={m.id === entering}
        follows={i > 0 && list[i - 1].sender === m.sender}
        flash={m.id === flash}
        decided={decided.get(m.id)}
        quoted={m.reply_to != null ? byId.get(m.reply_to) : undefined}
        onShowQuoted={showQuoted}
        onOpenThread={onOpenThread}
        onChat={onChat}
      />
    ));
  return (
    <div className={styles.lane}>
      <div
        ref={box}
        className={styles.stream}
        role="log"
        aria-label={inThread ? "Thread messages" : "Messages"}
        onScroll={(e) => {
          const el = e.currentTarget;
          const end = el.scrollHeight - el.scrollTop - el.clientHeight < AT_END_PX;
          const up = el.scrollTop < lastTop.current;
          lastTop.current = el.scrollTop;
          if (end || up) gliding.current = false;
          // Short of the end, only scrolling up unpins: a glide, or content
          // growing under a pinned lane, leaves it pinned until it catches up.
          if (end || up || !gliding.current) atEnd.current = end;
          setAway(!atEnd.current);
          if (atEnd.current) setUnseen(0);
        }}
      >
        <div ref={column} className={styles.column}>
          {root && (
            <MessageView
              chat={root.chat}
              m={root.m}
              me={me}
              inThread
              readOnly={root.readOnly}
              canThread={false}
              quoted={root.quoted}
              onShowQuoted={onShowInChat}
              onShowInChat={onShowInChat && (() => onShowInChat(root.m.id))}
              onOpenThread={() => {}}
              onChat={onChat}
            />
          )}
          {root && !!list?.length && <RepliesSeparator count={list.length} />}
          {content}
        </div>
      </div>
      {away && (
        <button
          type="button"
          className={styles.toEnd}
          data-unseen={unseen > 0 || undefined}
          aria-label={unseen ? `${unseen} new ${unseen === 1 ? "message" : "messages"}, scroll to the latest` : "Scroll to the latest message"}
          onClick={() => {
            const el = box.current;
            if (!el) return;
            atEnd.current = true;
            setAway(false);
            setUnseen(0);
            gliding.current = toEnd(el, true);
          }}
        >
          {unseen > 0 && <span className={styles.unseen}>{unseen} new</span>}
          <svg viewBox="0 0 16 16" aria-hidden="true" className={styles.arrow}>
            <path d="M8 3v10M3.5 8.5 8 13l4.5-4.5" />
          </svg>
        </button>
      )}
    </div>
  );
}

/** Between a thread's root and its replies: "N replies" and a hairline rule. */
function RepliesSeparator({ count }: { count: number }) {
  const label = `${count} ${count === 1 ? "reply" : "replies"}`;
  return (
    <div className={styles.replies} role="separator" aria-label={label} data-testid="thread-replies">
      <span className={styles.repliesLabel}>{label}</span>
    </div>
  );
}

/** The thread pane's width range and step (px); desktop-tokens.css mirrors the range. */
export const THREAD_MIN = 280;
export const THREAD_MAX = 720;
export const THREAD_DEFAULT = 400;
const THREAD_STEP = 16;
/** Where the chosen width lives (renderer localStorage, kept across restarts). */
export const THREAD_WIDTH_KEY = "axe-desktop.thread-width";

const clampWidth = (w: number) => Math.round(Math.min(THREAD_MAX, Math.max(THREAD_MIN, w)));

function storedWidth(): number {
  try {
    const v = Number(localStorage.getItem(THREAD_WIDTH_KEY));
    return Number.isFinite(v) && v > 0 ? clampWidth(v) : THREAD_DEFAULT;
  } catch {
    return THREAD_DEFAULT;
  }
}

function keepWidth(w: number) {
  try {
    localStorage.setItem(THREAD_WIDTH_KEY, String(w));
  } catch {
    // Storage off: the width lasts for this session only.
  }
}

/** The wide layout's separator: drag (follows the pointer, no easing), arrows, Home/End, double-click resets. */
function ThreadResizer({ width, onWidth }: { width: number; onWidth: (w: number, keep: boolean) => void }) {
  const drag = useRef<{ x: number; w: number } | null>(null);
  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture?.(e.pointerId);
    drag.current = { x: e.clientX, w: width };
  };
  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    // Leftwards widens the thread (it sits on the right).
    if (d) onWidth(clampWidth(d.w + d.x - e.clientX), false);
  };
  const end = (e: PointerEvent<HTMLDivElement>) => {
    if (!drag.current) return;
    drag.current = null;
    e.currentTarget.releasePointerCapture?.(e.pointerId);
    onWidth(width, true);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const next =
      e.key === "ArrowLeft" ? width + THREAD_STEP : e.key === "ArrowRight" ? width - THREAD_STEP : e.key === "Home" ? THREAD_MIN : e.key === "End" ? THREAD_MAX : null;
    if (next === null) return;
    e.preventDefault();
    onWidth(clampWidth(next), true);
  };
  return (
    <div
      className={styles.resizer}
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize thread"
      aria-valuemin={THREAD_MIN}
      aria-valuemax={THREAD_MAX}
      aria-valuenow={width}
      tabIndex={0}
      data-testid="thread-resizer"
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={end}
      onPointerCancel={end}
      onKeyDown={onKeyDown}
      onDoubleClick={() => onWidth(THREAD_DEFAULT, true)}
    />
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
  /** The root message of a draft thread (nothing stored yet) in `chat`. */
  draft?: number | null;
  onOpenThread: (thread: Chat, opener: HTMLElement | null) => void;
  /** Reply in thread on a message without a thread: a draft on it. */
  onDraftThread: (root: number, opener: HTMLElement) => void;
  onCloseThread: () => void;
  onChat: (id: number) => void;
};

/** What the thread pane shows: a thread, or a draft on message `root`. */
type Pane = { key: string; chat: number; thread: Chat | null; root: number | null };

export function ChatSurface({
  chat,
  thread,
  draft = null,
  me,
  capabilities,
  actions,
  status,
  onSwitcher,
  onOpenThread,
  onDraftThread,
  onCloseThread,
  onChat,
}: ChatSurfaceProps) {
  const api = useAxe();
  const qc = useQueryClient();
  const [error, setError] = useState("");
  const readOnly = isReadOnly(chat, me);
  const canThread = capabilities.includes(CAP.threads) && !isThread(chat);
  const title = chatTitle(chat, me);
  const open: Pane | null = thread
    ? { key: String(thread.id), chat: thread.parent_chat_id ?? chat.id, thread, root: thread.root_message_id ?? null }
    : draft !== null
      ? { key: `draft:${draft}`, chat: chat.id, thread: null, root: draft }
      : null;
  // A closing pane keeps showing its thread until its motion ends; the
  // first send turns a draft into its thread in place (no close and open).
  const motion = usePaneMotion(open ? `r${open.root}` : null, true, String(chat.id));
  const [kept, setKept] = useState(open);
  if (open && (open.key !== kept?.key || open.thread !== kept.thread)) setKept(open);
  const shown = open ?? (motion.shown && kept?.chat === chat.id ? kept : null);
  const parent = useMessages(shown ? chat.id : null);
  const root = parent.data?.find((m) => m.id === shown?.root);
  const rootId = shown?.root ?? null;
  const rootMissing = !!parent.data && rootId !== null && !root;
  // A root older than the latest page: load history until it is there.
  useEffect(() => {
    if (rootMissing && rootId !== null) void loadUntil(api, qc, chat.id, rootId).catch(() => {});
  }, [api, qc, chat.id, rootId, rootMissing]);
  // A jump belongs to its chat: a later chat's list never replays it.
  const [jump, setJump] = useState<(Jump & { chat: number }) | null>(null);
  const showInChat = (id: number) => {
    // Narrow, the thread covers the chat: back to it first.
    const resizer = surface.current?.querySelector<HTMLElement>('[data-testid="thread-resizer"]');
    if (resizer && getComputedStyle(resizer).display === "none") onCloseThread();
    setJump((j) => ({ id, n: (j?.n ?? 0) + 1, chat: chat.id }));
  };
  const threadReadOnly = shown?.thread ? isReadOnly(shown.thread, me) : readOnly;
  /** The thread a draft's first send created: shown once that send is in. */
  const created = useRef<Chat | null>(null);
  const createThread = async () => {
    const r = shown?.root;
    if (r == null) throw new Error("No message to start a thread on");
    try {
      created.current = await threadOf(api, qc, chat.id, parent.data?.find((m) => m.id === r) ?? { id: r, thread: null });
      // A thread with no message yet: its list starts empty, so the first
      // send counts once (from the reply, or else from the socket).
      if (created.current.last_message == null) qc.setQueryData<ChatMessage[]>(keys.messages(created.current.id), (l) => l ?? []);
    } catch (e) {
      throw e instanceof ApiError && e.status === 403 ? new Error("Only members can start a thread here") : e;
    }
    return created.current.id;
  };
  const [threadWidth, setThreadWidth] = useState(storedWidth);
  const surface = useRef<HTMLElement>(null);
  // The chosen width as a custom property; CSS clamps it to the card.
  useLayoutEffect(() => {
    surface.current?.style.setProperty("--thread-chosen", `${threadWidth}px`);
  }, [threadWidth]);
  const resize = (w: number, keep: boolean) => {
    setThreadWidth(w);
    if (keep) keepWidth(w);
  };

  const openThread = async (m: ChatMessage, opener: HTMLElement) => {
    setError("");
    // No replies yet: a draft; the thread is created by the first send.
    if (!hasReplies(m)) return onDraftThread(m.id, opener);
    try {
      onOpenThread(await threadOf(api, qc, chat.id, m), opener);
    } catch (e) {
      setError(e instanceof ApiError && e.status === 403 ? "Only members can start a thread here" : e instanceof Error ? e.message : "Could not open the thread");
    }
  };

  return (
    <section
      className={styles.surface}
      data-thread={open ? "open" : "closed"}
      data-moving={motion.phase || undefined}
      data-testid="chat-surface"
      ref={surface}
    >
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
        {/* One list per chat: a switch starts at the new chat's end, never
            from the last chat's offset or with its messages taken as seen
            (newer messages from me would glide the whole lane, task 3790). */}
        <MessageList
          key={chat.id}
          chat={chat}
          me={me}
          inThread={false}
          readOnly={readOnly}
          canThread={canThread}
          onOpenThread={(m, o) => void openThread(m, o)}
          onChat={onChat}
          empty={readOnly ? "No messages yet" : `Start a conversation with ${title}`}
          jump={jump?.chat === chat.id ? jump : null}
        />
        <div className={styles.dock} data-variant="primary">
          {!readOnly && <StatusLine chat={chat} bot={title} />}
          {readOnly ? <ReadOnlyFooter chat={chat} /> : <Composer chatId={chat.id} me={me} variant="primary" placeholder={`Message ${title}…`} />}
        </div>
      </div>
      {open && <ThreadResizer width={threadWidth} onWidth={resize} />}
      {shown && (
        <SlidePane
          phase={motion.phase}
          className={styles.thread}
          innerClassName={styles.threadInner}
          data-pane="thread"
          role="region"
          aria-label="Thread"
        >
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
          <MessageList
            key={shown.key}
            chat={shown.thread ?? chat}
            draft={!shown.thread}
            me={me}
            inThread
            readOnly={threadReadOnly}
            canThread={false}
            onOpenThread={() => {}}
            onChat={onChat}
            empty="No replies yet"
            root={root && { chat, m: root, readOnly, quoted: parent.data?.find((m) => m.id === root.reply_to) }}
            onShowInChat={showInChat}
          />
          <div className={styles.dock} data-variant="thread">
            {!threadReadOnly && shown.thread && <StatusLine chat={shown.thread} bot={title} />}
            {threadReadOnly ? (
              <ReadOnlyFooter chat={shown.thread ?? chat} />
            ) : (
              <Composer
                chatId={shown.thread?.id ?? null}
                create={shown.thread ? undefined : createThread}
                onCreated={() => created.current && onOpenThread(created.current, null)}
                me={me}
                variant="thread"
                placeholder="Reply in thread…"
              />
            )}
          </div>
        </SlidePane>
      )}
    </section>
  );
}
