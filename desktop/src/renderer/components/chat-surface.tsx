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
 * The message lane spans the card. A new message (one's own, or any while
 * the lane is at its end) fades and rises into place while the list glides
 * to it in one smooth scroll: to the end when it fits, or, when
 * it is taller than the lane, until its top sits at the lane's top (after the
 * normal padding) so reading starts there. A burst of messages is one glide,
 * anchored on the first of them. Scrolled up to read, the lane never moves
 * for others' messages: a quiet ↓ pill counts them, and a click glides to
 * the first one by the same rule. One's own send always glides into view.
 * Reduced motion: no rise and no glide, the same position at once. Opening a
 * chat and loading older history are instant (nothing there is new). At the
 * end, the lane stays pinned there while content grows late (an image or
 * preview loading after its message renders); only scrolling up unpins it.
 * Above the composer, a status line shows what the bot is doing.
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
 * ⌘F finds text in the whole history of the chat, or of the thread when that
 * is the one in use (find/chat-find.ts): its header turns into the find field.
 * While a match is current, new messages wait behind the pill.
 *
 * Wide, with `onThreadFocus` (Full chat, task 4197), the thread bar has a
 * focus toggle (maximize / minimize): focused, the thread covers the whole
 * surface and the primary chat stays mounted under it, hidden, at its
 * width (scroll and draft kept). Show in chat leaves focus first. The
 * toggle moves (task 4245, thread-focus-motion.ts): the card's left edge
 * glides between the split and the whole surface.
 *
 * The thread pane opens and closes with the shared side-panel motion
 * (`@axe-os/ui` SlidePane): wide, the boundary moves; narrow, the pane
 * slides over the primary chat from the right. Reduced motion: at once.
 */
import { actionIcons } from "@axe-os/tokens";
import { IconShapes, SlidePane, usePaneMotion } from "@axe-os/ui";
import { flushSync } from "react-dom";
import { memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import { botsOf, isReadOnly, threadTitleProblem, type Chat, type ChatMessage } from "../../shared/api-types";
import { CAP, chatTitle, cleanDisplayTitle, hasReplies, pluralReplies, pressesIn, startWith, takesThreads, type Decision } from "@axe-os/client-core";
import { ApiError, useAxe } from "../api";
import { useLinkDispatch } from "../canvas/link-context";
import { itemMenu, type ItemActions } from "../link-menu";
import { linkOptions } from "../link-router";
import { chatFind } from "../find/chat-find";
import { CHAT, FindContext, useChatFinds, useFind, useFindSource, type FindScope } from "../find/find";
import { FindBar, useFindBar } from "../find/find-bar";
import type { FindSource } from "../find/surface";
import { beginResizeDrag, endResizeDrag } from "../resize-drag";
import { useHud, useHudStore } from "../hud-store";
import { useHubMessages as useMessages } from "../hub-client";
import { hubFindMessages, hubLoadUntil, hubThreadOf, hubUpdateChat } from "../hub-client";
import { StatusLine } from "./bot-status";
import { BotPlacement } from "./bot-placement";
import { Composer } from "./composer";
import { FirstChat } from "./first-chat";
import { COMPOSER_PLACEHOLDER } from "./slash-commands";
import { MessageView, toggleMotion } from "./message-view";
import { useThreadFocusMotion } from "../thread-focus-motion";
import { EXPAND_PATH, RESTORE_PATH } from "./title-bar";
import { TOUR_TITLE } from "../tour";
import { clampThreadWidth as clampWidth, setThreadWidth, THREAD_DEFAULT, THREAD_MAX, THREAD_MIN, useThreadWidth } from "../thread-width";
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

/** Within this of the end, the list counts as at the end (and follows). */
const AT_END_PX = 32;
/** How long a message a jump landed on stays marked (`--flash-duration`). */
export const FLASH_MS = 1600;

/** A request to scroll the list to message `id` (`n` makes a repeat new). */
export type Jump = { id: number; n: number };

const reduced = () => typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;

/** Where a glide is headed: the end, or an offset (a tall arrival's top). */
export type Glide = "end" | number;

/** An active smooth-scroll animation on the message lane. */
type ActiveGlide = { to: Glide; cancel: () => void };

/** A chat's first render shows its newest messages only; older ones join a
 * chunk per animation frame, so no single frame renders a long history. */
const FIRST_RENDER = 20;
const RENDER_CHUNK = 20;

/** Messages a page has when find loads the history up to a match: the server's most. */
const FIND_PAGE = 500;

/** Smooth-scroll duration (ms): calm ~240ms for short arrivals, up to 360ms for longer jumps. */
function glideDuration(distance: number): number {
  return Math.round(Math.min(360, Math.max(240, 220 + Math.abs(distance) * 0.12)));
}

/** Standard ease-out (calm deceleration, no bounce). */
const easeOut = (t: number) => 1 - (1 - t) ** 3;

/**
 * Where the lane goes for new messages starting at `first` (the top of the
 * first new one, in scroll coordinates): the end when they all fit below the
 * lane's top padding, else that top less the padding, so the first new
 * message starts at the top and the rest overflows below.
 */
export function arrivalTarget(first: number | null, max: number, pad: number): Glide {
  if (first === null) return "end";
  const top = Math.max(0, first - pad);
  return top < max - 1 ? top : "end";
}

/** Moves the lane to `to`; the active glide, or null when already there or moved at once. */
function scrollLane(
  el: HTMLElement,
  to: Glide,
  smooth: boolean,
  onStep?: (top: number) => void,
  onDone?: () => void,
): ActiveGlide | null {
  const max = Math.max(0, el.scrollHeight - el.clientHeight);
  const top = to === "end" ? el.scrollHeight : to;
  const clamped = Math.min(top, max);
  // Already there: no glide needed.
  if (Math.abs(clamped - el.scrollTop) < 1) return null;
  if (smooth && !reduced() && typeof el.scrollTo === "function" && typeof requestAnimationFrame === "function") {
    const from = el.scrollTop;
    let start: number | null = null;
    let frame = 0;
    let live = true;
    const tick = () => {
      if (!live) return;
      const now = performance.now();
      if (start === null) start = now;
      const curMax = Math.max(0, el.scrollHeight - el.clientHeight);
      const dest = to === "end" ? curMax : Math.min(to, curMax);
      const dur = glideDuration(dest - from);
      const t = Math.min(1, (now - start) / dur);
      const next = t >= 1 ? dest : from + (dest - from) * easeOut(t);
      el.scrollTop = next;
      onStep?.(el.scrollTop);
      if (t < 1) {
        frame = requestAnimationFrame(tick);
      } else {
        live = false;
        onDone?.();
      }
    };
    frame = requestAnimationFrame(tick);
    return {
      to,
      cancel: () => {
        live = false;
        cancelAnimationFrame(frame);
      },
    };
  }
  el.scrollTop = top;
  return null;
}

/**
 * Holds the lane through a message's expand/collapse animation: anchoring off
 * (the browser would chase a node under the moving edge), and on a fold the
 * scroll top runs from `from` to `to` on the animation's own eased progress, so
 * the two move in the same frame. Cancel restores anchoring at once.
 */
function followToggle(el: HTMLElement, anim: Animation, from: number, to: number, onDone: () => void): () => void {
  el.style.overflowAnchor = "none";
  let frame = 0;
  let live = true;
  const stop = () => {
    if (!live) return;
    live = false;
    cancelAnimationFrame(frame);
    el.style.overflowAnchor = "";
  };
  const tick = () => {
    if (!live) return;
    const moving = anim.playState === "running" || anim.playState === "paused";
    const p = moving ? (anim.effect?.getComputedTiming().progress ?? 0) : 1;
    if (from !== to) el.scrollTop = from + (to - from) * p;
    if (p < 1) {
      frame = requestAnimationFrame(tick);
      return;
    }
    stop();
    onDone();
  };
  frame = requestAnimationFrame(tick);
  return stop;
}

/** The top of message `id` in `el`'s scroll coordinates (null when it is not there). */
function messageTop(el: HTMLElement, id: number): number | null {
  const m = el.querySelector<HTMLElement>(`[data-message-id="${id}"]`);
  if (!m) return null;
  // Without layout (jsdom), every box is 0x0: fall back to the end.
  if (m.offsetHeight === 0 && m.getBoundingClientRect().height === 0) return null;
  // The lane is the offset parent: its layout top, not moved by a rise under way.
  if (m.offsetParent === el) return m.offsetTop;
  return m.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop;
}

/** Glides (or, reduced, moves) the lane to the new messages starting at `id`. */
function toArrival(
  el: HTMLElement,
  id: number | null,
  smooth: boolean,
  onStep?: (top: number) => void,
  onDone?: () => void,
): ActiveGlide | null {
  const pad = parseFloat(getComputedStyle(el).paddingTop) || 0;
  const target = arrivalTarget(id === null ? null : messageTop(el, id), Math.max(0, el.scrollHeight - el.clientHeight), pad);
  return scrollLane(el, target, smooth, onStep, onDone);
}

/** Keeps the lane at its end; a first chat's hint is read from its top. */
function pinLane(el: HTMLElement) {
  if (el.querySelector("[data-greeting]")) el.scrollTop = 0;
  else scrollLane(el, "end", false);
}

const MessageList = memo(function MessageList({
  chat,
  me,
  inThread,
  readOnly,
  canThread,
  onOpenThread,
  empty,
  root,
  draft = false,
  jump = null,
  onShowInChat,
  greet,
  canFind,
}: {
  chat: Chat;
  me: string;
  inThread: boolean;
  readOnly: boolean;
  canThread: boolean;
  onOpenThread: (m: ChatMessage, opener: HTMLElement) => void;
  empty: ReactNode;
  /** A thread's root message: first in the scroll, before the replies separator. */
  root?: { chat: Chat; m: ChatMessage; readOnly: boolean; decided?: Decision; quoted?: ChatMessage };
  /** A draft thread: no chat yet, so no messages to load (`chat` is the parent). */
  draft?: boolean;
  /** Scroll to this message (loading older history first) and mark it. */
  jump?: Jump | null;
  /** The root's Show in chat. */
  onShowInChat?: (id: number) => void;
  /** A new profile's first chat: the greeting, until the owner has written. */
  greet?: "local" | "remote";
  /** The server can search the chat (`CAP.chatFind`). */
  canFind: boolean;
}) {
  const api = useAxe();
  const q = useMessages(draft ? null : chat.id);
  const box = useRef<HTMLDivElement>(null);
  const column = useRef<HTMLDivElement>(null);
  /** Pinned to the end: new messages and late-growing content keep it there. */
  const atEnd = useRef(true);
  /** A glide under way and where to (its scroll events must not unpin). */
  const glide = useRef<ActiveGlide | null>(null);
  /** The first message of the arrival a glide is taking the lane to. */
  const burst = useRef<number | null>(null);
  /** The first message that arrived while scrolled up (the pill's target). */
  const firstUnseen = useRef<number | null>(null);
  /** The last scroll offset seen: a smaller one is the user scrolling up. */
  const lastTop = useRef(0);
  /** The lane's height as last followed (null: nothing watches it). */
  const laneHeight = useRef<number | null>(null);
  const [away, setAway] = useState(false);
  const [unseen, setUnseen] = useState(0);
  /** Ids already on screen: only messages after the first load are new. */
  const seen = useRef<Set<number> | null>(null);
  /** New messages rising into place (ids). */
  const [entering, setEntering] = useState<ReadonlySet<number>>(() => new Set());
  /** A jump from the host (Show in chat) or from a reply's quote here. */
  const [goto, setGoto] = useState<Jump | null>(jump);
  const [hostJump, setHostJump] = useState(jump);
  if (jump !== hostJump) {
    setHostJump(jump);
    if (jump) setGoto(jump);
  }
  const showQuoted = useCallback((id: number) => setGoto((g) => ({ id, n: (g?.n ?? 0) + 1 })), []);
  const onOpenThreadRef = useRef(onOpenThread);
  useLayoutEffect(() => {
    onOpenThreadRef.current = onOpenThread;
  });
  const handleOpenThread = useCallback((m: ChatMessage, o: HTMLElement) => onOpenThreadRef.current(m, o), []);
  /** A jump's message once it is in the list, until it is scrolled to. */
  const [target, setTarget] = useState<{ id: number; quiet?: boolean } | null>(null);
  const [flash, setFlash] = useState<number | null>(null);
  /** Very long messages expanded in this chat/thread view; resets on chat/thread switch,
   * survives incidental message updates, edits, reactions and new arrivals. */
  const [expandedIds, setExpandedIds] = useState<ReadonlySet<number>>(() => new Set());
  /** Pending expand/collapse scroll anchor so reading position stays stable. */
  const pendingToggle = useRef<{ id: number; expanded: boolean; prevScrollTop: number } | null>(null);
  /** Find has a current match: only the reader moves the lane. */
  const held = useRef(false);
  /** Stops the lane following a running expand/collapse animation. */
  const stopFollow = useRef<(() => void) | null>(null);
  const list = q.data;
  const last = list?.[list.length - 1];
  /** How many of the newest messages are rendered (per chat; see FIRST_RENDER),
   * and the newest message when the chat was first rendered. */
  const [rendered, setRendered] = useState<{ chat: number; n: number; newest: number | null }>({
    chat: chat.id,
    n: FIRST_RENDER,
    newest: null,
  });
  const fresh = rendered.chat === chat.id ? rendered : { chat: chat.id, n: FIRST_RENDER, newest: null };
  if (fresh !== rendered || (fresh.newest === null && last)) {
    setRendered({ ...fresh, newest: fresh.newest ?? last?.id ?? null });
  }
  const total = list?.length ?? 0;
  // Anything arriving while the history fills in renders it all at once, so
  // arrivals glide on the whole lane as before.
  const shownCount = last && fresh.newest !== null && last.id > fresh.newest ? total : fresh.n;
  useEffect(() => {
    if (shownCount >= total) return;
    const id = chat.id;
    const raf = requestAnimationFrame(() => setRendered((r) => (r.chat === id ? { ...r, n: shownCount + RENDER_CHUNK } : r)));
    return () => cancelAnimationFrame(raf);
  }, [chat.id, shownCount, total]);
  const stopGlide = useCallback(() => {
    glide.current?.cancel();
    glide.current = null;
    stopFollow.current?.();
    stopFollow.current = null;
  }, []);
  const handleToggleExpand = useCallback(
    (id: number, nextExpanded: boolean) => {
      stopGlide();
      burst.current = null;
      const el = box.current;
      // Unpin before state update so ResizeObserver does not jump to the bottom.
      atEnd.current = false;
      pendingToggle.current = { id, expanded: nextExpanded, prevScrollTop: el?.scrollTop ?? 0 };
      setExpandedIds((prev) => {
        const next = new Set(prev);
        if (nextExpanded) next.add(id);
        else next.delete(id);
        return next;
      });
    },
    [stopGlide],
  );
  useLayoutEffect(() => {
    const toggle = pendingToggle.current;
    const el = box.current;
    if (!toggle || !el) return;
    pendingToggle.current = null;
    const max = Math.max(0, el.scrollHeight - el.clientHeight);
    const node = el.querySelector(`[data-message-id="${toggle.id}"]`);
    // Animated (CollapsibleContent started it before this effect): the lane follows it.
    const motion = node ? toggleMotion(node) : null;
    const prev = toggle.prevScrollTop;
    const settle = () => {
      lastTop.current = el.scrollTop;
      const end = el.scrollHeight - el.scrollTop - el.clientHeight < AT_END_PX;
      atEnd.current = end;
      setAway(!end);
      if (end) {
        setUnseen(0);
        firstUnseen.current = null;
      }
    };
    const follow = (from: number, to: number) => {
      if (motion) stopFollow.current = followToggle(el, motion.anim, from, to, settle);
    };
    if (toggle.expanded) {
      // Expanding keeps the reader's current top position instead of jumping to the end.
      el.scrollTop = Math.min(prev, max);
      follow(el.scrollTop, el.scrollTop);
    } else {
      // Collapsing after scrolling down into a long message brings its top back into view.
      const pad = parseFloat(getComputedStyle(el).paddingTop) || 0;
      const mTop = messageTop(el, toggle.id);
      if (mTop !== null && mTop < prev) {
        const top = Math.max(0, mTop - pad);
        if (motion) {
          // Animated, the toggle stays where it was pressed while the text folds
          // up into it, unless that would leave the message's top above the lane.
          el.scrollTop = prev;
          follow(prev, Math.min(top, Math.max(0, prev + motion.delta)));
        } else el.scrollTop = Math.min(max, top);
      } else {
        el.scrollTop = Math.min(prev, max);
        follow(el.scrollTop, el.scrollTop);
      }
    }
    if (!motion) return settle();
    // Mid-animation the lane is not at its end: nothing pins it there while the
    // message grows or folds; settle() decides once the animation is done.
    lastTop.current = el.scrollTop;
    atEnd.current = false;
    setAway(el.scrollHeight + motion.delta - el.scrollTop - el.clientHeight >= AT_END_PX);
  }, [expandedIds]);
  const startArrival = useCallback(
    (el: HTMLElement, id: number | null, smooth: boolean) => {
      stopGlide();
      const g = toArrival(
        el,
        id,
        smooth,
        (next) => {
          lastTop.current = next;
        },
        () => {
          glide.current = null;
          burst.current = null;
          const boxEl = box.current;
          if (!boxEl) return;
          const end = boxEl.scrollHeight - boxEl.scrollTop - boxEl.clientHeight < AT_END_PX;
          atEnd.current = end;
          setAway(!end);
        },
      );
      glide.current = g;
      // Top-anchored on a tall arrival, the lane is no longer at its end:
      // what comes next while it is read waits behind the pill.
      atEnd.current = g === null ? el.scrollHeight - el.scrollTop - el.clientHeight < AT_END_PX : g.to === "end";
      if (g === null) burst.current = null;
      setAway(g === null && !atEnd.current);
    },
    [stopGlide],
  );
  useEffect(() => () => stopGlide(), [stopGlide]);
  useLayoutEffect(() => {
    const el = box.current;
    if (!list) return;
    const known = seen.current;
    // New means after the newest shown: older history loaded for a jump is not.
    let newest = -Infinity;
    known?.forEach((id) => (newest = Math.max(newest, id)));
    const fresh = known ? list.filter((m) => !known.has(m.id) && m.id > newest) : [];
    seen.current = new Set(list.map((m) => m.id));
    if (!el) return;
    if (!fresh.length) {
      // Edits, reactions, first load, older history: at the end, stay there
      // at once (a glide under way is left to finish).
      if (atEnd.current && !held.current && glide.current === null) pinLane(el);
      return;
    }
    const mine = fresh.some((m) => m.sender === me);
    const active = glide.current !== null;
    // At a match of find, the same as scrolled up, unless they fit below it.
    if (!mine && held.current && atEnd.current && !active) {
      if (el.scrollHeight - el.scrollTop - el.clientHeight < AT_END_PX) return;
      atEnd.current = false;
      setAway(true);
    }
    // Scrolled up to read: others' messages never move the lane.
    if (!mine && !atEnd.current && !active) {
      firstUnseen.current ??= fresh[0].id;
      setUnseen((n) => n + fresh.length);
      return;
    }
    // They rise into place while the lane glides to them; a burst (more
    // arriving mid-glide) is one glide, anchored on its first message.
    setEntering((e) => new Set([...(active ? e : []), ...fresh.map((m) => m.id)]));
    // One's own send anchors on itself (what came before it is passed). A
    // scroll from before it whose event is still to come is passed too: it is
    // not the reader taking over from this glide.
    if (mine) {
      burst.current = null;
      lastTop.current = el.scrollTop;
    }
    burst.current ??= (!mine && firstUnseen.current) || fresh[0].id;
    firstUnseen.current = null;
    setUnseen(0);
    startArrival(el, burst.current, true);
  }, [list, me, startArrival]);
  // Late growth (an image loading, a ref card resolving, the lane resizing):
  // pinned, follow it to the end (an active glide to "end" tracks scrollHeight live).
  useEffect(() => {
    const el = box.current;
    if (!el || typeof ResizeObserver !== "function") return;
    const ro = new ResizeObserver(() => {
      laneHeight.current = el.clientHeight;
      if (atEnd.current && !held.current && glide.current === null) pinLane(el);
    });
    ro.observe(el);
    if (column.current) ro.observe(column.current);
    return () => ro.disconnect();
  }, []);
  const attended = useWindowAttended();
  const hud = useHudStore();
  const suppressAutoRead = useHud(
    (s) => s.suppressAutoReadChatId === chat.id || s.form === "hidden" || (s.form === "side" && s.railTab === "inbox"),
  );
  useEffect(() => {
    if (!attended || !last || readOnly || last.sender === me || suppressAutoRead) return;
    void api.hubAction({ type: "markRead", chatId: chat.id, seq: last.id });
  }, [api, attended, chat.id, last, me, readOnly, suppressAutoRead]);
  useEffect(() => {
    if (!suppressAutoRead) return;
    const el = box.current;
    if (!el) return;
    const clear = () => {
      if (hud.getState().suppressAutoReadChatId === chat.id) {
        hud.getState().setSuppressAutoReadChatId(null);
      }
    };
    el.addEventListener("pointerdown", clear);
    return () => el.removeEventListener("pointerdown", clear);
  }, [chat.id, hud, suppressAutoRead]);
  // A jump: older pages may arrive first, and must not pull the list to its end.
  useEffect(() => {
    if (!goto) return;
    let live = true;
    atEnd.current = false;
    stopGlide();
    burst.current = null;
    void hubLoadUntil(api, chat.id, goto.id)
      .then((found) => live && found && setTarget({ id: goto.id }))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [api, chat.id, goto, stopGlide]);
  useLayoutEffect(() => {
    if (target === null) return;
    const el = box.current?.querySelector<HTMLElement>(`[data-message-id="${target.id}"]`);
    if (!el) return;
    setTarget(null);
    setAway(true);
    // Find goes to the words in it by itself.
    if (!target.quiet) el.scrollIntoView?.({ block: "center", behavior: reduced() ? "auto" : "smooth" });
    setFlash(target.quiet ? null : target.id);
  }, [target, list, shownCount]);
  useEffect(() => {
    if (flash === null) return;
    const t = setTimeout(() => setFlash(null), FLASH_MS);
    return () => clearTimeout(t);
  }, [flash]);
  // The press each message got (a `button` message names it): its buttons show as decided.
  const byId = useMemo(() => new Map((list ?? []).map((x) => [x.id, x])), [list]);
  const decided = useMemo(() => pressesIn(list ?? []), [list]);
  // A jump renders its target at once, with everything loaded: older rows drawn
  // later would push it out of sight, and each chunk restyles the whole list.
  const targetAt = target === null || !list ? -1 : list.findIndex((m) => m.id === target.id);
  if (targetAt >= 0 && list && list.length - targetAt > shownCount) {
    setRendered((r) => ({ ...r, chat: chat.id, n: list.length }));
  }
  const chatId = chat.id;
  const whole = draft || (!!list && !q.hasMore);
  /** Every message is in the page: a long chat is drawn in chunks. */
  const drawn = whole && shownCount >= total;
  const facts = useRef({ whole: drawn, root: root?.m.id ?? null });
  useLayoutEffect(() => {
    facts.current = { whole: drawn, root: root?.m.id ?? null };
  });
  const findSource = useCallback<FindSource>(
    (report) =>
      chatFind({
        box: () => box.current,
        root: () => facts.current.root,
        whole: () => facts.current.whole,
        older: canFind && !draft ? (words, before) => hubFindMessages(api, chatId, words, before) : null,
        bring: async (id) => {
          atEnd.current = false;
          stopGlide();
          burst.current = null;
          const res = await api.hubAction({ type: "loadMessagesUntil", chatId, targetId: id, limit: FIND_PAGE });
          if (!res.ok) throw new Error(res.error);
          if (res.value.found) setTarget({ id, quiet: true });
          return res.value.found;
        },
        expand: (id) => flushSync(() => setExpandedIds((ids) => new Set(ids).add(id))),
        hold: (on) => {
          if (held.current === on) return;
          held.current = on;
          const el = box.current;
          if (on) stopGlide();
          else if (el) atEnd.current = el.scrollHeight - el.scrollTop - el.clientHeight < AT_END_PX;
        },
      })(report),
    [api, chatId, canFind, draft, stopGlide],
  );
  useFindSource(findSource);
  let content: ReactNode;
  if (draft) content = <p className={styles.note}>{empty}</p>;
  else if (q.isPending) content = <p className={styles.note}>Loading…</p>;
  else if (q.isError)
    content = (
      <div className={styles.note} role="alert">
        <p>{q.error instanceof Error ? q.error.message : "Could not load messages"}</p>
        <button data-command="chat.expand" type="button" className={styles.textButton} onClick={() => void q.refetch()}>
          Retry
        </button>
      </div>
    );
  else if (!list?.length) content = <p className={styles.note}>{empty}</p>;
  else {
    const from = Math.max(0, list.length - shownCount);
    content = list.slice(from).map((m, j) => {
      const i = from + j;
      return (
        <MessageView
          key={m.id}
          chatId={chat.id}
          m={m}
          me={me}
          inThread={inThread}
          readOnly={readOnly}
          canThread={canThread}
          entering={entering.has(m.id) ? (m.sender === me ? "sent" : "received") : undefined}
          follows={i > 0 && list[i - 1].sender === m.sender}
          flash={m.id === flash}
          expanded={expandedIds.has(m.id)}
          onToggleExpand={handleToggleExpand}
          decided={decided.get(m.id)}
          quoted={m.reply_to != null ? byId.get(m.reply_to) : undefined}
          onShowQuoted={showQuoted}
          onOpenThread={handleOpenThread}
        />
      );
    });
  }
  const greets = greet && list && !q.hasMore && !list.some((m) => m.sender === me) ? greet : null;
  const hintOnly = !!greets && !list?.length;
  return (
    <div className={styles.lane}>
      <div
        ref={box}
        className={styles.stream}
        role="log"
        aria-label={inThread ? "Thread messages" : "Messages"}
        onWheel={() => {
          // The reader takes over from a running expand/collapse follow.
          stopFollow.current?.();
          if (glide.current !== null) {
            stopGlide();
            burst.current = null;
          }
        }}
        onTouchStart={() => {
          stopFollow.current?.();
          if (glide.current !== null) {
            stopGlide();
            burst.current = null;
          }
        }}
        onScroll={(e) => {
          const el = e.currentTarget;
          const end = el.scrollHeight - el.scrollTop - el.clientHeight < AT_END_PX;
          const up = el.scrollTop < lastTop.current - 1;
          lastTop.current = el.scrollTop;
          if (glide.current !== null) {
            // Mid-glide, the lane keeps its state (pinned, no pill) until the
            // glide finishes or the user takes over by scrolling up.
            if (!up) return;
            stopGlide();
            burst.current = null;
          }
          // Something under the lane has just grown (the tour's card), and the
          // observer above has yet to follow: nobody scrolled away.
          if (atEnd.current && !end && laneHeight.current !== null && laneHeight.current !== el.clientHeight) return;
          atEnd.current = end;
          setAway(!end);
          if (end) {
            setUnseen(0);
            firstUnseen.current = null;
          }
        }}
      >
        <div ref={column} className={styles.column} data-greeting={hintOnly || undefined}>
          {root && (
            <MessageView
              chatId={root.chat.id}
              m={root.m}
              me={me}
              inThread
              readOnly={root.readOnly}
              canThread={false}
              expanded={expandedIds.has(root.m.id)}
              onToggleExpand={handleToggleExpand}
              decided={root.decided}
              quoted={root.quoted}
              onShowQuoted={onShowInChat}
              onShowInChat={onShowInChat && (() => onShowInChat(root.m.id))}
              onOpenThread={() => {}}
            />
          )}
          {greets && <FirstChat chat={chat} bot={chatTitle(chat, me)} me={me} local={greets === "local"} />}
          {root && !!list?.length && <RepliesSeparator count={list.length} />}
          {hintOnly ? null : content}
        </div>
      </div>
      {away && !hintOnly && (
        <button data-command="chat.expand"
          data-control="chat-to-end"
          type="button"
          className={styles.toEnd}
          data-unseen={unseen > 0 || undefined}
          aria-label={unseen ? `${unseen} new ${unseen === 1 ? "message" : "messages"}, scroll to the latest` : "Scroll to the latest message"}
          onClick={() => {
            const el = box.current;
            if (!el) return;
            // To the first message that arrived meanwhile, by the arrival rule.
            const first = firstUnseen.current;
            firstUnseen.current = null;
            setUnseen(0);
            burst.current = first;
            startArrival(el, first, true);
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
});

/** Between a thread's root and its replies: "N replies" and a hairline rule. */
function RepliesSeparator({ count }: { count: number }) {
  const label = pluralReplies(count);
  return (
    <div className={styles.replies} role="separator" aria-label={label} data-testid="thread-replies">
      <span className={styles.repliesLabel}>{label}</span>
    </div>
  );
}

const THREAD_STEP = 16;

/** The wide layout's separator: drag (frame-coalesced, follows the pointer), arrows, Home/End, double-click resets. */
function ThreadResizer({ width, onWidth }: { width: number; onWidth: (w: number, keep: boolean) => void }) {
  const drag = useRef<{ x: number; w: number; lastW: number; rafId: number; pendingX: number | null } | null>(null);
  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture?.(e.pointerId);
    beginResizeDrag();
    drag.current = { x: e.clientX, w: width, lastW: width, rafId: 0, pendingX: null };
  };
  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d) return;
    const target = e.currentTarget;
    d.pendingX = e.clientX;
    const flush = () => {
      d.rafId = 0;
      if (d.pendingX === null) return;
      const x = d.pendingX;
      d.pendingX = null;
      // Leftwards widens the thread (it sits on the right).
      const next = clampWidth(d.w + d.x - x);
      d.lastW = next;
      target.setAttribute("aria-valuenow", String(next));
      onWidth(next, false);
    };
    if (typeof requestAnimationFrame !== "function") {
      flush();
    } else if (!d.rafId) {
      d.rafId = requestAnimationFrame(flush);
    }
  };
  const end = (e: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d) return;
    drag.current = null;
    if (d.rafId) cancelAnimationFrame(d.rafId);
    let finalW = d.lastW;
    if (d.pendingX !== null) {
      finalW = clampWidth(d.w + d.x - d.pendingX);
    }
    try {
      e.currentTarget.releasePointerCapture?.(e.pointerId);
    } catch {
      // Already released by the browser on pointerup/pointercancel.
    }
    endResizeDrag();
    onWidth(finalW, true);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const next =
      e.key === "ArrowLeft" ? width + THREAD_STEP : e.key === "ArrowRight" ? width - THREAD_STEP : e.key === "Home" ? THREAD_MIN : e.key === "End" ? THREAD_MAX : null;
    if (next === null) return;
    e.preventDefault();
    onWidth(clampWidth(next), true);
  };
  return (
    <div data-command="thread.width"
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
  const links = useLinkDispatch();
  const bot = botsOf(chat)[0];
  return (
    <p className={styles.readOnly}>
      Read-only view of bot-to-bot conversation ·{" "}
      <button data-command="portal.open"
        type="button"
        className={styles.textButton}
        onClick={(e) => {
          e.preventDefault();
          const ref = bot ? `bot:${bot}` : undefined;
          if (links) void links.openControlPlane({ ref, ...linkOptions(e) });
          else void api.openPortal(ref);
        }}
      >
        Open in Portal ↗
      </button>
    </p>
  );
}

function ArchivedThreadFooter({ parentTitle, onBack }: { parentTitle: string; onBack: () => void }) {
  return (
    <p className={styles.readOnly} data-testid="archived-thread-footer">
      This thread is archived and cannot receive messages.{" "}
      <button data-command="thread.close" type="button" className={styles.textButton} onClick={onBack} data-testid="archived-thread-back">
        Back to {parentTitle}
      </button>
    </p>
  );
}

function ArchiveGlyph() {
  return (
    <svg className={styles.headerActionGlyph} viewBox="0 0 16 16" aria-hidden="true">
      <IconShapes icon={actionIcons.archive} />
    </svg>
  );
}

/** The thread bar's focus toggle: maximize when beside the chat, minimize when focused. */
function FocusGlyph({ focused }: { focused: boolean }) {
  return (
    <svg className={styles.headerActionGlyph} viewBox="0 0 16 16" aria-hidden="true">
      <path d={focused ? RESTORE_PATH : EXPAND_PATH} />
    </svg>
  );
}

function PencilGlyph() {
  return (
    <svg className={styles.threadTitlePen} viewBox="0 0 16 16" aria-hidden="true">
      <IconShapes icon={actionIcons.rename} />
    </svg>
  );
}

export type ChatSurfaceProps = {
  chat: Chat;
  thread: Chat | null;
  me: string;
  capabilities: string[];
  /** Optional leading control in the primary header (e.g. full-area chat list toggle). */
  leading?: ReactNode;
  /** Header controls of the host (the HUD's expand and collapse). */
  actions?: ReactNode;
  status?: ReactNode;
  onSwitcher?: () => void;
  /** Optional subtitle next to the title trigger (e.g. `18 threads` in Full Area Option T1). */
  switcherMeta?: string;
  /** Whether the local title popover is currently open. */
  switcherOpen?: boolean;
  /** Ref attached to the title switcher button for outside-click & focus return. */
  switcherRef?: React.RefObject<HTMLButtonElement | null>;
  /** Renames the chat's one bot, where its title's menu does. */
  /** What the right-click menu of the title does to its bot. */
  botActions?: ItemActions;
  /** Anchored local chat/thread popover rendered directly under the title trigger. */
  titlePopover?: React.ReactNode;
  /** The root message of a draft thread (nothing stored yet) in `chat`; `"tour"`:
   * the tour's pane, which shows only its card until its first message. */
  draft?: number | "tour" | null;
  /** The tour's card: above its thread's message box, or alone in its draft. */
  tour?: { thread: number | null; card: ReactNode };
  onOpenThread: (thread: Chat, opener: HTMLElement | null) => void;
  /** Reply in thread on a message without a thread: a draft on it. */
  onDraftThread: (root: number, opener: HTMLElement) => void;
  onCloseThread: () => void;
  /** Expanded mode: render primary and thread panes as separate rounded cards with a gutter. */
  splitSurface?: boolean;
  /** The open thread fills the surface, the primary chat hidden under it (wide only). */
  threadFocus?: boolean;
  /** Shows the thread bar's focus button (Full chat): toggles `threadFocus`. */
  onThreadFocus?: (on: boolean) => void;
  /** A message of the chat or its open thread to scroll to; a new object is a new jump. */
  jumpTo?: { chat: number; id: number; n: number } | null;
  /** A new profile's only chat, on this Mac or elsewhere: it greets. */
  greet?: "local" | "remote";
  /** A strip under the header, above the messages. */
  notice?: ReactNode;
};

/** The width of the element `at` finds, measured again when `key` changes. */
function useWidthOf(at: () => Element | null | undefined, key: unknown): number {
  const [width, setWidth] = useState(0);
  const find = useRef(at);
  useLayoutEffect(() => {
    const el = find.current();
    if (!el || typeof ResizeObserver !== "function") return;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, [key]);
  return width;
}

/** What the thread pane shows: a thread, or a draft on message `root`. */
type Pane = { key: string; chat: number; thread: Chat | null; root: number | null };

export function ChatSurface({
  chat,
  thread,
  draft = null,
  me,
  capabilities,
  leading,
  actions,
  status,
  onSwitcher,
  switcherMeta,
  switcherOpen = false,
  switcherRef,
  botActions,
  titlePopover,
  onOpenThread,
  onDraftThread,
  onCloseThread,
  splitSurface = false,
  threadFocus = false,
  onThreadFocus,
  jumpTo = null,
  greet,
  notice,
  tour,
}: ChatSurfaceProps) {
  const api = useAxe();
  const [error, setError] = useState("");
  const readOnly = isReadOnly(chat, me);
  const canThread = takesThreads(chat, capabilities);
  const title = chatTitle(chat, me);
  const open: Pane | null = thread
    ? { key: String(thread.id), chat: thread.parent_chat_id ?? chat.id, thread, root: thread.root_message_id ?? null }
    : draft !== null
      ? { key: `draft:${draft}`, chat: chat.id, thread: null, root: draft === "tour" ? null : draft }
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
    if (rootMissing && rootId !== null) void hubLoadUntil(api, chat.id, rootId).catch(() => {});
  }, [api, chat.id, rootId, rootMissing]);
  // A jump belongs to its chat: a later chat's list never replays it.
  const [jump, setJump] = useState<(Jump & { chat: number }) | null>(jumpTo);
  const [hostJump, setHostJump] = useState(jumpTo);
  if (jumpTo !== hostJump) {
    setHostJump(jumpTo);
    if (jumpTo) setJump(jumpTo);
  }
  const showInChat = (id: number) => {
    // Narrow, the thread covers the chat: back to it first.
    const resizer = surface.current?.querySelector<HTMLElement>('[data-testid="thread-resizer"]');
    if (resizer && getComputedStyle(resizer).display === "none") onCloseThread();
    // Focused, the thread covers it too: back beside it.
    else if (threadFocus) onThreadFocus?.(false);
    setJump((j) => ({ id, n: (j?.n ?? 0) + 1, chat: chat.id }));
  };
  /** The tour's pane before its thread: its card alone. */
  const tourAlone = !!shown && !shown.thread && shown.root === null;
  const threadArchived = Boolean(shown?.thread?.archived_at);
  const threadReadOnly = threadArchived || (shown?.thread ? isReadOnly(shown.thread, me) : readOnly);
  const canManageThread = Boolean(shown?.thread && !threadReadOnly && !threadArchived);
  const currentThreadTitle = shown?.thread?.title ? cleanDisplayTitle(shown.thread.title) : shown && shown.root === null ? TOUR_TITLE : "Thread";
  const [editingTitleFor, setEditingTitleFor] = useState<number | null>(null);
  const [titleDraft, setTitleDraft] = useState("");
  const [titleSaving, setTitleSaving] = useState(false);
  const [threadErrorState, setThreadErrorState] = useState<{ id: number | null; message: string }>({ id: null, message: "" });
  const [archivingThreadId, setArchivingThreadId] = useState<number | null>(null);
  const titleInputRef = useRef<HTMLInputElement>(null);
  const titleBtnRef = useRef<HTMLButtonElement>(null);
  const titleCommitLock = useRef(false);
  const shownThreadId = shown?.thread?.id ?? null;
  const editingTitle = shownThreadId !== null && editingTitleFor === shownThreadId;
  const threadError = threadErrorState.id === shownThreadId ? threadErrorState.message : "";
  const archivingThread = shownThreadId !== null && archivingThreadId === shownThreadId;

  const hud = useHudStore();
  useEffect(() => {
    if (!editingTitle) return;
    titleInputRef.current?.focus();
    titleInputRef.current?.select();
  }, [editingTitle]);

  useEffect(() => {
    if (threadArchived && shownThreadId !== null && hud.getState().reply?.chat === shownThreadId) {
      hud.getState().replyTo(shownThreadId, null);
    }
  }, [threadArchived, shownThreadId, hud]);

  const setThreadError = (message: string) => setThreadErrorState({ id: shownThreadId, message });

  const startTitleEdit = () => {
    if (!canManageThread || !shown?.thread || titleSaving) return;
    titleCommitLock.current = false;
    setThreadError("");
    setTitleDraft(shown.thread.title || currentThreadTitle);
    setEditingTitleFor(shown.thread.id);
  };

  const cancelTitleEdit = (refocus: boolean) => {
    titleCommitLock.current = true;
    setEditingTitleFor(null);
    setThreadError("");
    if (refocus) requestAnimationFrame(() => titleBtnRef.current?.focus());
  };

  const commitTitleEdit = async (refocus: boolean) => {
    if (titleCommitLock.current || !shown?.thread) return;
    const problem = threadTitleProblem(titleDraft);
    if (problem) {
      setThreadError(problem);
      titleInputRef.current?.focus();
      return;
    }
    const next = titleDraft.trim();
    if (next === (shown.thread.title ?? "").trim()) {
      cancelTitleEdit(refocus);
      return;
    }
    titleCommitLock.current = true;
    setTitleSaving(true);
    setThreadError("");
    try {
      await hubUpdateChat(api, shown.thread.id, { title: next });
      setEditingTitleFor(null);
      if (refocus) requestAnimationFrame(() => titleBtnRef.current?.focus());
    } catch (e) {
      titleCommitLock.current = false;
      setThreadError(e instanceof Error ? e.message : "Could not rename thread");
      requestAnimationFrame(() => titleInputRef.current?.focus());
    } finally {
      setTitleSaving(false);
    }
  };

  useLayoutEffect(() => itemMenu(botActions ?? {})(switcherRef?.current ?? null));

  const archiveActiveThread = async () => {
    if (!canManageThread || !shown?.thread || archivingThread) return;
    setArchivingThreadId(shown.thread.id);
    setThreadError("");
    setEditingTitleFor(null);
    try {
      await hubUpdateChat(api, shown.thread.id, { archived: true });
    } catch (e) {
      setThreadError(e instanceof Error ? e.message : "Could not archive thread");
    } finally {
      setArchivingThreadId(null);
    }
  };

  /** What can be done with the open thread, for its header's buttons and right-click menu. */
  const threadActions: ItemActions = canManageThread ? { rename: startTitleEdit, archive: () => void archiveActiveThread() } : {};
  /** The thread a draft's first send created: shown once that send is in. */
  const created = useRef<Chat | null>(null);
  const createThread = async () => {
    const r = shown?.root;
    if (r == null) throw new Error("No message to start a thread on");
    try {
      created.current = await hubThreadOf(api, chat.id, r);
    } catch (e) {
      throw e instanceof ApiError && e.status === 403 ? new Error("Only members can start a thread here") : e;
    }
    return created.current.id;
  };
  const threadWidth = useThreadWidth();
  const surface = useRef<HTMLElement>(null);
  const [focusMotion, focusCap] = useThreadFocusMotion(surface, Boolean(open && threadFocus), Boolean(open && splitSurface && onThreadFocus));
  // The chosen width as a custom property; CSS clamps it to the card.
  useLayoutEffect(() => {
    surface.current?.style.setProperty("--thread-chosen", `${threadWidth}px`);
  }, [threadWidth]);
  const resize = (w: number, keep: boolean) => {
    const threadEl = surface.current?.querySelector<HTMLElement>('[data-pane="thread"]');
    if (!keep) {
      // Transient drag: update only the thread element so the primary chat lane
      // never suffers inherited custom-property style invalidation or React re-renders.
      threadEl?.style.setProperty("--thread-chosen", `${w}px`);
      return;
    }
    threadEl?.style.removeProperty("--thread-chosen");
    setThreadWidth(w);
  };

  const canFind = capabilities.includes(CAP.chatFind);
  const findId = useContext(FindContext)?.id ?? CHAT;
  const mainFind = useFind(`${findId} main`, `chat ${chat.id}`);
  const threadFind = useFind(`${findId} thread`, `chat ${shown?.thread?.id ?? `draft on ${rootId}`}`);
  const paneOf = (name: "primary" | "thread") => surface.current?.querySelector<HTMLElement>(`[data-pane="${name}"]`);
  const mainBar = useFindBar(mainFind, useWidthOf(() => paneOf("primary"), chat.id));
  const threadBar = useFindBar(threadFind, useWidthOf(() => paneOf("thread")?.querySelector("header"), !!shown));
  const mainScope = useMemo<FindScope>(() => ({ id: `${findId} main`, find: mainFind, box: surface }), [findId, mainFind]);
  const threadScope = useMemo<FindScope>(() => ({ id: `${findId} thread`, find: threadFind, box: surface }), [findId, threadFind]);
  /** Which of the two was clicked or typed in last. */
  const engaged = useRef<string | undefined>(undefined);
  const noteEngaged = (e: { target: EventTarget }) => {
    if (e.target instanceof Element) engaged.current = e.target.closest<HTMLElement>("[data-pane]")?.dataset.pane ?? engaged.current;
  };
  useChatFinds(findId, () => {
    const main = paneOf("primary");
    if (!open || !main) return mainFind;
    if (threadFocus || getComputedStyle(main).visibility === "hidden") return threadFind;
    const at = document.activeElement;
    const inThread = main.contains(at) ? false : paneOf("thread")?.contains(at) || engaged.current === "thread";
    return inThread ? threadFind : mainFind;
  });

  const openThread = useCallback(
    async (m: ChatMessage, opener: HTMLElement) => {
      setError("");
      // No replies yet: a draft; the thread is created by the first send.
      if (!hasReplies(m)) return onDraftThread(m.id, opener);
      try {
        onOpenThread(await hubThreadOf(api, chat.id, m.id), opener);
      } catch (e) {
        setError(e instanceof ApiError && e.status === 403 ? "Only members can start a thread here" : e instanceof Error ? e.message : "Could not open the thread");
      }
    },
    [api, chat.id, onDraftThread, onOpenThread],
  );
  const handlePrimaryOpenThread = useCallback((m: ChatMessage, o: HTMLElement) => void openThread(m, o), [openThread]);

  return (
    <section
      className={styles.surface}
      data-thread={open ? "open" : "closed"}
      data-moving={motion.phase || undefined}
      data-split={splitSurface || undefined}
      data-thread-focus={(open && threadFocus) || undefined}
      data-focus-motion={focusMotion || undefined}
      data-testid="chat-surface"
      ref={surface}
      onPointerDownCapture={noteEngaged}
      onFocusCapture={noteEngaged}
    >
      <div className={styles.primary} data-pane="primary" inert={focusMotion === "in" || undefined}>
        <header className={styles.header} data-find-full={mainBar.full ? "" : undefined}>
          {mainBar.open && <FindBar find={mainFind} name={title} newestFirst />}
          <div className={styles.headerLeft} hidden={mainBar.open}>
            {leading}
            <div className={styles.titleAnchor}>
              <button data-command="chat.switcher"
                ref={switcherRef}
                type="button"
                className={styles.switcher}
                onClick={onSwitcher}
                aria-label={`Switch chat (current: ${title})`}
                aria-haspopup="dialog"
                aria-expanded={switcherOpen}
                data-testid="chat-title-trigger"
              >
                <span className={styles.switcherTitle}>{title}</span>
                {switcherMeta && <span className={styles.switcherMeta}>· {switcherMeta}</span>}
                <span className={styles.switcherCaret} aria-hidden="true">▾</span>
              </button>
              {titlePopover}
            </div>
            {readOnly && <span className={styles.badge}>Read-only</span>}
            {status}
          </div>
          {actions && <div className={styles.headerRight} hidden={mainBar.full}>{actions}</div>}
        </header>
        {notice}
        {error && (
          <p role="alert" className={styles.banner}>
            {error}
          </p>
        )}
        {/* One list per chat: a switch starts at the new chat's end, never
            from the last chat's offset or with its messages taken as seen
            (newer messages from me would glide the whole lane, task 3790). */}
        <FindContext.Provider value={mainScope}>
        <MessageList
          key={chat.id}
          chat={chat}
          me={me}
          inThread={false}
          readOnly={readOnly}
          canThread={canThread}
          onOpenThread={handlePrimaryOpenThread}
          empty={readOnly ? "No messages yet" : startWith(title)}
          jump={jump?.chat === chat.id ? jump : null}
          greet={readOnly ? undefined : greet}
          canFind={canFind}
        />
        </FindContext.Provider>
        <div className={styles.dock} data-variant="primary">
          {!readOnly && (
            <StatusLine chat={chat} bot={title} placement={botsOf(chat)[0] ? <BotPlacement bot={botsOf(chat)[0]} /> : null} />
          )}
          {readOnly ? (
            <ReadOnlyFooter chat={chat} />
          ) : (
            <Composer
              chatId={chat.id}
              me={me}
              variant="primary"
              placeholder={greet ? `Message ${title}` : COMPOSER_PLACEHOLDER}
              ariaLabel="Message"
              ariaDescription={`Message ${title}`}
              composerContext={title}
              chatKind={chat.kind}
              canThread={canThread}
              onThreadStarted={(t) => onOpenThread(t, null)}
            />
          )}
        </div>
      </div>
      {open && <ThreadResizer width={threadWidth} onWidth={resize} />}
      {focusMotion && <div ref={focusCap} className={styles.focusCap} aria-hidden="true" data-testid="thread-focus-cap" />}
      {shown && (
        <SlidePane
          phase={motion.phase}
          className={styles.thread}
          innerClassName={styles.threadInner}
          data-pane="thread"
          role="region"
          aria-label="Thread"
        >
          <header ref={itemMenu(threadActions)} className={styles.header} data-find-full={threadBar.full ? "" : undefined}>
            {threadBar.open && <FindBar find={threadFind} name={currentThreadTitle} newestFirst />}
            <div className={styles.headerLeft} hidden={threadBar.open}>
              <button data-command="thread.close" data-control="thread-back" type="button" className={styles.back} onClick={onCloseThread} aria-label={`Back to ${title}`}>
                <span aria-hidden="true">←</span>
                <span className={styles.backLabel}>{title}</span>
              </button>
              <h2 className={styles.threadTitle} title={currentThreadTitle}>
                {editingTitle && canManageThread ? (
                  <input data-command="chat.rename"
                    ref={titleInputRef}
                    type="text"
                    className={styles.threadTitleInput}
                    value={titleDraft}
                    disabled={titleSaving}
                    aria-label="Edit thread title"
                    data-testid="thread-title-input"
                    onChange={(e) => {
                      setTitleDraft(e.target.value);
                      if (threadError) setThreadError("");
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        void commitTitleEdit(true);
                      } else if (e.key === "Escape") {
                        e.preventDefault();
                        e.stopPropagation();
                        e.nativeEvent.stopPropagation();
                        cancelTitleEdit(true);
                      }
                    }}
                    onBlur={() => {
                      if (!titleCommitLock.current) {
                        if (titleDraft.trim() !== (shown.thread?.title ?? "").trim()) void commitTitleEdit(false);
                        else cancelTitleEdit(false);
                      }
                    }}
                  />
                ) : canManageThread ? (
                  <button data-command="chat.rename"
                    ref={titleBtnRef}
                    type="button"
                    className={styles.threadTitleBtn}
                    aria-label={`Thread title: ${currentThreadTitle}. Edit`}
                    data-testid="thread-title-edit"
                    onClick={() => threadActions.rename?.()}
                  >
                    <span className={styles.threadTitleText}>{currentThreadTitle}</span>
                    <PencilGlyph />
                  </button>
                ) : (
                  <span className={styles.threadTitleText} data-tour={tourAlone || undefined}>{currentThreadTitle}</span>
                )}
              </h2>
              {threadArchived && (
                <span className={styles.badge} data-testid="thread-archived-badge">
                  Archived
                </span>
              )}
            </div>
            <div className={styles.headerRight} hidden={threadBar.full}>
              {canManageThread && (
                <button data-command="chat.rename"
                  type="button"
                  className={styles.headerAction}
                  disabled={archivingThread}
                  onClick={() => threadActions.archive?.()}
                  aria-label="Archive thread"
                  title="Archive thread"
                  data-testid="thread-archive-btn"
                >
                  <ArchiveGlyph />
                </button>
              )}
              {onThreadFocus && open && (
                <button data-command="thread.focus"
                  type="button"
                  className={`${styles.headerAction} ${styles.focusAction}`}
                  onClick={() => onThreadFocus(!threadFocus)}
                  aria-label={threadFocus ? "Show main chat" : "Focus thread"}
                  aria-pressed={threadFocus}
                  title={threadFocus ? "Show main chat" : "Focus thread"}
                  data-testid="thread-focus-btn"
                >
                  <FocusGlyph focused={threadFocus} />
                </button>
              )}
              <button data-command="thread.close" data-control="thread-close" type="button" className={styles.close} onClick={onCloseThread} aria-label="Close thread" title="Close thread pane">
                ×
              </button>
            </div>
          </header>
          {threadError && (
            <p role="alert" className={styles.banner} data-testid="thread-header-error">
              {threadError}
            </p>
          )}
          {tourAlone ? (
            <div className={styles.tourAlone}>{tour?.card}</div>
          ) : (
            <>
              <FindContext.Provider value={threadScope}>
              <MessageList
                key={shown.key}
                chat={shown.thread ?? chat}
                draft={!shown.thread}
                me={me}
                inThread
                readOnly={threadReadOnly}
                canThread={false}
                onOpenThread={() => {}}
                empty="No replies yet"
                root={root && { chat, m: root, readOnly, decided: pressesIn(parent.data ?? []).get(root.id), quoted: parent.data?.find((m) => m.id === root.reply_to) }}
                onShowInChat={showInChat}
                jump={shown.thread && jump?.chat === shown.thread.id ? jump : null}
                canFind={canFind}
              />
              </FindContext.Provider>
              <div className={styles.dock} data-variant="thread" data-tour={(tour && shown.thread?.id === tour.thread) || undefined}>
                {tour && shown.thread?.id === tour.thread && tour.card}
                {!threadReadOnly && shown.thread && <StatusLine chat={shown.thread} bot={title} />}
                {threadArchived ? (
                  <ArchivedThreadFooter parentTitle={title} onBack={onCloseThread} />
                ) : threadReadOnly ? (
                  <ReadOnlyFooter chat={shown.thread ?? chat} />
                ) : (
                  <Composer
                    chatId={shown.thread?.id ?? null}
                    create={shown.thread ? undefined : createThread}
                    onCreated={() => created.current && onOpenThread(created.current, null)}
                    me={me}
                    variant="thread"
                    placeholder={COMPOSER_PLACEHOLDER}
                    ariaLabel="Reply in thread"
                    ariaDescription={shown.thread ? `Reply in thread ${currentThreadTitle}` : `Reply in thread on ${title}`}
                    composerContext={shown.thread ? currentThreadTitle : title}
                    chatKind="thread"
                    canThread={false}
                  />
                )}
              </div>
            </>
          )}
        </SlidePane>
      )}
    </section>
  );
}
