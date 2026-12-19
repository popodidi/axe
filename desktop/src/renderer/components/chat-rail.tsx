/**
 * Left chat navigation column for full-area mode:
 * - Two-line primary chat rows with Option I1 typographic monogram tiles,
 *   honest metadata subtitles (from server `thread_summary` & status), and
 *   scoped `--pill-selected-*` liquid-glass selection pills.
 * - Stable unread-first, last-active-descending ordering with ID tiebreak for
 *   both chats and threads; no selected/focused promotion or injection at top.
 *   Actual unread dots are strictly distinct from selection pills.
 * - Single raised pill hierarchy: when a child thread is open, the child
 *   thread wears the raised pill and its parent wears a quiet active-ancestor
 *   tint.
 * - Bounded `K = 4` inline thread sublayer with interruptible height/opacity
 *   expand/collapse animation (instant under reduced motion, inert while
 *   collapsing so no hidden focus targets exist), per-profile collapse
 *   persistence in localStorage, and zero fetches for never-expanded chats.
 * - Full-sidebar sliding thread browser page (`All N threads · Filter…`):
 *   pushes in from the right to occupy 100% of the sidebar width, slides right
 *   out on Back or Escape, shares DataHub bounded cursor paging, and restores
 *   root scroll position, expanded state, and focus.
 * - Compact single-line read-only bot-to-bot rows with eye glyph.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { botsOf, isReadOnly, isThread, threadTitleProblem, type BotSummary, type Chat } from "../../shared/api-types";
import { useAxe } from "../api";
import { hubUpdateChat, useHubChatThreads } from "../hub-client";
import { botState, WorkingGlyph, type BotState } from "./bot-status";
import { BotMonogram } from "./bot-monogram";
import { chatTitle } from "./chat-surface";
import { ago } from "./cmdk";
import { displayThreadTitle } from "./title-popover";
import styles from "./chat-rail.module.css";

/** Maximum inline threads shown beneath an expanded chat in the sidebar. */
export const INLINE_THREAD_LIMIT = 4;

const THREAD_PAGE_SIZE = 50;
const NEAR_END_PX = 120;
const SECTION_UNMOUNT_MS = 220;
const PAGE_EXIT_MS = 290;
const PILL_TAU_MS = 52;
const PILL_TRACK_MS = 340;
const PILL_EPSILON_PX = 0.4;
const REORDER_DURATION_FALLBACK_MS = 275;
const REORDER_FADE_FALLBACK_MS = 160;
const REORDER_EASE_FALLBACK = "cubic-bezier(0.2, 0.8, 0.2, 1)";
const REORDER_MIN_DELTA_PX = 0.5;
const REORDER_MIN_CLAMP_PX = 480;

function prefersReducedMotion(): boolean {
  return typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function readMsToken(name: string, fallback: number): number {
  if (typeof document === "undefined" || typeof getComputedStyle !== "function") return fallback;
  const raw = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  if (!raw) return fallback;
  const n = parseFloat(raw);
  if (!Number.isFinite(n)) return fallback;
  return raw.endsWith("ms") ? n : raw.endsWith("s") ? n * 1000 : n;
}

function readCssToken(name: string, fallback: string): string {
  if (typeof document === "undefined" || typeof getComputedStyle !== "function") return fallback;
  const raw = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return raw || fallback;
}

function currentTranslateY(el: HTMLElement): number {
  if (typeof getComputedStyle !== "function") return 0;
  const t = getComputedStyle(el).transform;
  if (!t || t === "none") return 0;
  if (typeof DOMMatrix !== "undefined") {
    try {
      const m = new DOMMatrix(t);
      return Number.isFinite(m.m42) ? m.m42 : 0;
    } catch {
      // fall through to matrix regex
    }
  }
  const m2d = t.match(/^matrix\(([^)]+)\)$/);
  if (m2d) {
    const parts = m2d[1].split(",").map((s) => parseFloat(s.trim()));
    return parts.length === 6 && Number.isFinite(parts[5]) ? parts[5] : 0;
  }
  const m3d = t.match(/^matrix3d\(([^)]+)\)$/);
  if (m3d) {
    const parts = m3d[1].split(",").map((s) => parseFloat(s.trim()));
    return parts.length === 16 && Number.isFinite(parts[13]) ? parts[13] : 0;
  }
  return 0;
}

/**
 * Interruptible FLIP reorder animation for a keyed `<ul>` of sidebar rows:
 * - Animates rows smoothly when ordering or membership changes (unread/activity
 *   updates, arrivals/removals) via WAAPI `translate3d` on `<li>`, without
 *   interfering with `CollapsibleSublayer` height transitions when order is unchanged.
 * - Uses `offsetTop` relative to the `position: relative` list so nested thread
 *   sublayers never double-count a moving parent group's transform.
 * - Handles rapid bursts by reading the live interpolated `translateY`, canceling
 *   the prior animation, and retargeting from the current visual position with zero
 *   queued backlog.
 * - Preserves keyboard focus across DOM node reordering without scroll jumps.
 * - Snaps immediately with zero motion under `prefers-reduced-motion: reduce`.
 */
function useReorderFlip(
  listRef: React.RefObject<HTMLUListElement | null>,
  keys: string[],
  options: { resetKey?: string; onMotion?: (durationMs: number) => void } = {},
) {
  const { resetKey = "", onMotion } = options;
  const onMotionRef = useRef(onMotion);
  useLayoutEffect(() => {
    onMotionRef.current = onMotion;
  }, [onMotion]);

  const stateRef = useRef<{
    prevKeys: string[] | null;
    prevTops: Map<string, number>;
    anims: Map<string, Animation>;
    resetKey: string;
    lastFocused: HTMLElement | null;
  }>({
    prevKeys: null,
    prevTops: new Map(),
    anims: new Map(),
    resetKey,
    lastFocused: null,
  });

  // Keep layout baselines fresh across expand/collapse & resize, and track
  // focused descendants so DOM insertBefore reordering never drops focus.
  useEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const st = stateRef.current;

    const refreshTops = () => {
      const next = new Map<string, number>();
      for (const child of list.children) {
        if (child instanceof HTMLElement && child.dataset.reorderKey) {
          next.set(child.dataset.reorderKey, child.offsetTop);
        }
      }
      st.prevTops = next;
    };

    const onFocusIn = (e: FocusEvent) => {
      if (e.target instanceof HTMLElement) st.lastFocused = e.target;
    };
    const onFocusOut = (e: FocusEvent) => {
      const rel = e.relatedTarget;
      if (rel instanceof Node && !list.contains(rel)) {
        st.lastFocused = null;
      }
    };
    const onPointerDown = (e: PointerEvent) => {
      if (e.target instanceof Node && !list.contains(e.target)) {
        st.lastFocused = null;
      }
    };

    list.addEventListener("focusin", onFocusIn);
    list.addEventListener("focusout", onFocusOut);
    document.addEventListener("pointerdown", onPointerDown, true);

    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(refreshTops);
      ro.observe(list);
    }

    return () => {
      list.removeEventListener("focusin", onFocusIn);
      list.removeEventListener("focusout", onFocusOut);
      document.removeEventListener("pointerdown", onPointerDown, true);
      ro?.disconnect();
    };
  }, [listRef]);

  // Cancel any in-flight animations on unmount.
  useEffect(() => {
    const st = stateRef.current;
    return () => {
      for (const a of st.anims.values()) a.cancel();
      st.anims.clear();
    };
  }, []);

  useLayoutEffect(() => {
    const list = listRef.current;
    const st = stateRef.current;
    if (!list) {
      st.prevKeys = null;
      st.prevTops.clear();
      st.resetKey = resetKey;
      return;
    }

    const cancelAll = () => {
      for (const a of st.anims.values()) a.cancel();
      st.anims.clear();
    };

    const snapshot = () => {
      const tops = new Map<string, number>();
      for (const child of list.children) {
        if (child instanceof HTMLElement && child.dataset.reorderKey) {
          tops.set(child.dataset.reorderKey, child.offsetTop);
        }
      }
      st.prevTops = tops;
      st.prevKeys = keys;
      st.resetKey = resetKey;
    };

    // Initial mount, profile/filter switch, or first population from empty: snapshot only.
    if (st.prevKeys === null || st.resetKey !== resetKey || st.prevKeys.length === 0) {
      cancelAll();
      snapshot();
      return;
    }

    const sameOrder =
      st.prevKeys.length === keys.length && st.prevKeys.every((k, idx) => k === keys[idx]);
    if (sameOrder) {
      // Order unchanged (e.g., expand/collapse or badge update): keep baselines current without interrupting.
      snapshot();
      return;
    }

    // Preserve keyboard focus if DOM reordering caused the browser to blur to document.body.
    if (
      st.lastFocused &&
      st.lastFocused.isConnected &&
      list.contains(st.lastFocused) &&
      !st.lastFocused.closest("[inert]") &&
      document.activeElement === document.body
    ) {
      st.lastFocused.focus({ preventScroll: true });
    }

    const reduced = prefersReducedMotion();
    const duration = readMsToken("--rail-reorder-duration", REORDER_DURATION_FALLBACK_MS);
    const easing = readCssToken("--ease-layout", REORDER_EASE_FALLBACK);
    const fadeDuration = readMsToken("--rail-fade", REORDER_FADE_FALLBACK_MS);
    const fadeEasing = readCssToken("--ease-standard", "ease");

    if (reduced || duration <= 0 || typeof Element.prototype.animate !== "function") {
      cancelAll();
      snapshot();
      return;
    }

    const scrollParent = list.closest('[data-testid="chat-rail-scroll"], [data-testid="sidebar-threads-list"]');
    const maxTravel = Math.max(REORDER_MIN_CLAMP_PX, scrollParent instanceof HTMLElement ? scrollParent.clientHeight : 0);

    const presentKeys = new Set<string>();
    const nextTops = new Map<string, number>();
    let anyMoved = false;

    for (const child of list.children) {
      if (!(child instanceof HTMLElement)) continue;
      const key = child.dataset.reorderKey;
      if (!key) continue;
      presentKeys.add(key);

      const newTop = child.offsetTop;
      nextTops.set(key, newTop);

      const oldLayoutTop = st.prevTops.get(key);
      const prevAnim = st.anims.get(key);

      if (oldLayoutTop !== undefined) {
        const liveOffset = prevAnim ? currentTranslateY(child) : 0;
        if (prevAnim) {
          prevAnim.cancel();
          st.anims.delete(key);
        }
        const rawDelta = oldLayoutTop + liveOffset - newTop;
        if (Math.abs(rawDelta) >= REORDER_MIN_DELTA_PX) {
          const clamped = Math.max(-maxTravel, Math.min(maxTravel, rawDelta));
          const anim = child.animate(
            [
              { transform: `translate3d(0, ${clamped.toFixed(2)}px, 0)` },
              { transform: "translate3d(0, 0, 0)" },
            ],
            { duration, easing },
          );
          st.anims.set(key, anim);
          const clear = () => {
            if (st.anims.get(key) === anim) st.anims.delete(key);
          };
          anim.onfinish = clear;
          anim.oncancel = clear;
          anyMoved = true;
        }
      } else if (fadeDuration > 0) {
        // Newly arrived row: subtle opacity entrance without bounce or stagger.
        if (prevAnim) {
          prevAnim.cancel();
          st.anims.delete(key);
        }
        const anim = child.animate([{ opacity: 0 }, { opacity: 1 }], {
          duration: fadeDuration,
          easing: fadeEasing,
        });
        st.anims.set(key, anim);
        const clear = () => {
          if (st.anims.get(key) === anim) st.anims.delete(key);
        };
        anim.onfinish = clear;
        anim.oncancel = clear;
      }
    }

    for (const [key, anim] of st.anims) {
      if (!presentKeys.has(key)) {
        anim.cancel();
        st.anims.delete(key);
      }
    }

    st.prevTops = nextTops;
    st.prevKeys = keys;
    st.resetKey = resetKey;

    if (anyMoved) {
      onMotionRef.current?.(duration);
    }
  }, [listRef, keys, resetKey]);
}

type PillRect = { x: number; y: number; w: number; h: number; radius: "primary" | "compact" };

/**
 * Shared sliding selection surface behind stable sidebar row content:
 * - Animates smoothly from the previous selected row to the newly selected row
 *   using continuous rAF exponential damping against the live target rect.
 * - Retargets smoothly mid-flight on rapid clicks/reversals with zero jump or
 *   double-selected flash.
 * - Coordinates with concurrent bot-section expand/collapse height shifts and
 *   sidebar resize via live target re-measurement + ResizeObserver.
 * - Snaps immediately with zero motion under `prefers-reduced-motion: reduce`.
 */
function useSlidingSelection(
  stageRef: React.RefObject<HTMLDivElement | null>,
  pillRef: React.RefObject<HTMLDivElement | null>,
  selectedKey: string | null,
  layoutDeps: unknown,
  reorderLockUntilRef: React.RefObject<number>,
) {
  const animRef = useRef<{
    x: number;
    y: number;
    w: number;
    h: number;
    radius: "primary" | "compact";
    visible: boolean;
    key: string | null;
    rafId: number | null;
    mode: "idle" | "slide" | "lock";
    lastTime: number;
    trackUntil: number;
  }>({
    x: 0,
    y: 0,
    w: 0,
    h: 0,
    radius: "primary",
    visible: false,
    key: null,
    rafId: null,
    mode: "idle",
    lastTime: 0,
    trackUntil: 0,
  });

  const measureTarget = useCallback((): PillRect | null => {
    const stage = stageRef.current;
    if (!stage || !selectedKey) return null;
    const candidates = stage.querySelectorAll<HTMLElement>("[data-selection-target]");
    let target: HTMLElement | null = null;
    for (const el of candidates) {
      if (el.dataset.selectionTarget === selectedKey && !el.closest("[inert]")) {
        target = el;
        break;
      }
    }
    if (!target) return null;
    const sr = stage.getBoundingClientRect();
    const tr = target.getBoundingClientRect();
    if (tr.width <= 0 || tr.height <= 0) return null;
    return {
      x: tr.left - sr.left,
      y: tr.top - sr.top,
      w: tr.width,
      h: tr.height,
      radius: target.dataset.selectionRadius === "compact" ? "compact" : "primary",
    };
  }, [stageRef, selectedKey]);

  const applyPill = useCallback(
    (rect: PillRect | null, moving = false) => {
      const stage = stageRef.current;
      const pill = pillRef.current;
      if (!stage || !pill) return;
      if (!rect) {
        pill.style.opacity = "0";
        pill.removeAttribute("data-moving");
        stage.removeAttribute("data-pill-managed");
        return;
      }
      pill.style.transform = `translate3d(${rect.x.toFixed(2)}px, ${rect.y.toFixed(2)}px, 0)`;
      pill.style.width = `${rect.w.toFixed(2)}px`;
      pill.style.height = `${rect.h.toFixed(2)}px`;
      pill.style.opacity = "1";
      pill.dataset.radius = rect.radius;
      if (moving) pill.setAttribute("data-moving", "true");
      else pill.removeAttribute("data-moving");
      stage.setAttribute("data-pill-managed", "true");
    },
    [stageRef, pillRef],
  );

  const startLockLoop = useCallback(
    (untilMs: number) => {
      const anim = animRef.current;
      if (prefersReducedMotion()) {
        const live = measureTarget();
        if (live) {
          anim.x = live.x;
          anim.y = live.y;
          anim.w = live.w;
          anim.h = live.h;
          anim.radius = live.radius;
          anim.visible = true;
          applyPill(live, false);
        }
        return;
      }
      if (anim.rafId !== null && anim.mode === "slide") {
        // Already sliding due to selection change: extend tracking until reorder settles.
        anim.trackUntil = Math.max(anim.trackUntil, untilMs);
        return;
      }
      anim.trackUntil = Math.max(anim.trackUntil, untilMs);
      anim.mode = "lock";
      const immediate = measureTarget();
      if (immediate) {
        anim.x = immediate.x;
        anim.y = immediate.y;
        anim.w = immediate.w;
        anim.h = immediate.h;
        anim.radius = immediate.radius;
        anim.visible = true;
        applyPill(immediate, false);
      }
      if (anim.rafId !== null) return;
      const step = (now: number) => {
        anim.rafId = null;
        const target = measureTarget();
        if (!target) {
          anim.visible = false;
          anim.mode = "idle";
          applyPill(null, false);
          return;
        }
        anim.x = target.x;
        anim.y = target.y;
        anim.w = target.w;
        anim.h = target.h;
        anim.radius = target.radius;
        anim.visible = true;
        applyPill(target, false);
        if (prefersReducedMotion() || now >= anim.trackUntil) {
          anim.mode = "idle";
          return;
        }
        anim.rafId = requestAnimationFrame(step);
      };
      anim.rafId = requestAnimationFrame(step);
    },
    [measureTarget, applyPill],
  );

  useLayoutEffect(() => {
    const anim = animRef.current;
    const stopLoop = () => {
      if (anim.rafId !== null) {
        cancelAnimationFrame(anim.rafId);
        anim.rafId = null;
      }
      anim.mode = "idle";
    };

    const snapTo = (rect: PillRect | null) => {
      stopLoop();
      if (!rect) {
        anim.visible = false;
        anim.key = selectedKey;
        applyPill(null, false);
        return;
      }
      anim.x = rect.x;
      anim.y = rect.y;
      anim.w = rect.w;
      anim.h = rect.h;
      anim.radius = rect.radius;
      anim.visible = true;
      anim.key = selectedKey;
      applyPill(rect, false);
    };

    const startTracking = (durationMs: number) => {
      if (anim.rafId !== null && anim.mode === "lock") {
        cancelAnimationFrame(anim.rafId);
        anim.rafId = null;
      }
      anim.mode = "slide";
      anim.trackUntil = Math.max(anim.trackUntil, performance.now() + durationMs, reorderLockUntilRef.current);
      if (anim.rafId !== null) return;
      anim.lastTime = performance.now();
      const step = (now: number) => {
        anim.rafId = null;
        const target = measureTarget();
        if (!target) {
          anim.visible = false;
          anim.mode = "idle";
          applyPill(null, false);
          return;
        }
        if (prefersReducedMotion()) {
          snapTo(target);
          return;
        }
        const dt = Math.max(1, Math.min(48, now - anim.lastTime));
        anim.lastTime = now;
        const alpha = 1 - Math.exp(-dt / PILL_TAU_MS);
        anim.x += (target.x - anim.x) * alpha;
        anim.y += (target.y - anim.y) * alpha;
        anim.w += (target.w - anim.w) * alpha;
        anim.h += (target.h - anim.h) * alpha;
        anim.radius = target.radius;
        anim.visible = true;

        const close =
          Math.abs(target.x - anim.x) < PILL_EPSILON_PX &&
          Math.abs(target.y - anim.y) < PILL_EPSILON_PX &&
          Math.abs(target.w - anim.w) < PILL_EPSILON_PX &&
          Math.abs(target.h - anim.h) < PILL_EPSILON_PX;
        if (close && now >= anim.trackUntil) {
          snapTo(target);
          return;
        }
        applyPill({ x: anim.x, y: anim.y, w: anim.w, h: anim.h, radius: anim.radius }, true);
        anim.rafId = requestAnimationFrame(step);
      };
      anim.rafId = requestAnimationFrame(step);
    };

    const target = measureTarget();
    const keyChanged = anim.key !== selectedKey;
    anim.key = selectedKey;
    const now = performance.now();
    const reorderActive = reorderLockUntilRef.current > now;

    if (!target) {
      snapTo(null);
    } else if (prefersReducedMotion() || !anim.visible) {
      snapTo(target);
    } else if (keyChanged) {
      startTracking(PILL_TRACK_MS);
    } else if (reorderActive) {
      // Selected row (or its ancestor) is gliding via reorder FLIP: stay pixel-locked per frame.
      startLockLoop(reorderLockUntilRef.current);
    } else if (anim.rafId === null) {
      // Layout/height changed without a selection change: keep pill locked to the selected row.
      snapTo(target);
    }

    const stage = stageRef.current;
    let ro: ResizeObserver | null = null;
    if (stage && typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(() => {
        const live = measureTarget();
        if (!live) {
          snapTo(null);
          return;
        }
        if (anim.rafId !== null) {
          // Concurrent section height shift while sliding/locking: extend tracking window slightly.
          anim.trackUntil = Math.max(anim.trackUntil, performance.now() + 120);
          return;
        }
        snapTo(live);
      });
      ro.observe(stage);
    }

    return () => {
      ro?.disconnect();
    };
  }, [stageRef, pillRef, selectedKey, layoutDeps, reorderLockUntilRef, measureTarget, applyPill, startLockLoop]);

  useEffect(() => {
    const anim = animRef.current;
    return () => {
      if (anim.rafId !== null) {
        cancelAnimationFrame(anim.rafId);
        anim.rafId = null;
      }
    };
  }, []);

  return startLockLoop;
}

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
 * Stable activity comparator for threads:
 * 1. Unread (`unread > 0`) first — or the currently active thread whose
 *    read-induced reorder is temporarily deferred until navigation away
 *    (`retainedUnreadThreadId`).
 * 2. Last active time descending (`updated_at DESC`).
 * 3. Stable ID tiebreak (`id DESC`).
 * Never promotes an already-read thread based on selection or focus.
 */
export function compareThreadsByActivity(
  a: Chat,
  b: Chat,
  retainedUnreadThreadId: number | null = null,
): number {
  const aUnread = a.unread > 0 || (retainedUnreadThreadId !== null && a.id === retainedUnreadThreadId) ? 1 : 0;
  const bUnread = b.unread > 0 || (retainedUnreadThreadId !== null && b.id === retainedUnreadThreadId) ? 1 : 0;
  if (aUnread !== bUnread) return bUnread - aUnread;
  return b.updated_at.localeCompare(a.updated_at) || b.id - a.id;
}

/**
 * Shared thread filtering and ordering for both inline thread sublayers and
 * the full-sidebar thread browser page:
 * - Genuine removal, archive exclusion, and filter exclusion always win over
 *   temporary read-sort retention (never leaves ghost rows).
 * - Unread first (plus at most one active `retainedUnreadThreadId`), then
 *   last-active descending, with stable ID tiebreak.
 */
export function rankSidebarThreads(
  threads: Chat[],
  parentChatId: number,
  options: {
    query?: string;
    includeArchived?: boolean;
    limit?: number;
    retainedUnreadThreadId?: number | null;
  } = {},
): Chat[] {
  const { query = "", includeArchived = false, limit, retainedUnreadThreadId = null } = options;
  const term = query.trim().toLowerCase();
  const byId = new Map<number, Chat>();
  for (const t of threads) {
    if (t.parent_chat_id !== parentChatId) continue;
    if (!includeArchived && t.archived_at) continue;
    if (t.last_message == null) continue;
    if (term && !displayThreadTitle(t).toLowerCase().includes(term)) continue;
    byId.set(t.id, t);
  }
  const sorted = [...byId.values()].sort((a, b) => compareThreadsByActivity(a, b, retainedUnreadThreadId));
  return limit !== undefined ? sorted.slice(0, limit) : sorted;
}

/**
 * Ranks up to `limit` (`K = 4`) inline threads for a parent chat:
 * - Non-archived, non-empty threads belonging to `parentChatId`.
 * - Unread first (respecting deferred read-sort retention for an active
 *   previously-unread thread), then last-active descending, with stable ID tiebreak.
 * - Never injects or promotes an already-read selected/focused thread.
 */
export function rankInlineThreads(
  threads: Chat[],
  parentChatId: number,
  _activeThread?: Chat | null,
  limit = INLINE_THREAD_LIMIT,
  retainedUnreadThreadId: number | null = null,
): Chat[] {
  return rankSidebarThreads(threads, parentChatId, {
    includeArchived: false,
    limit,
    retainedUnreadThreadId,
  });
}

/**
 * Local-only presentation state that defers read-induced reordering for an
 * active thread that was unread when opened, until the user navigates away
 * (or the thread is archived / profile switches). Never persisted.
 */
export type RetainedUnreadThread = {
  profileId: string | undefined;
  threadId: number;
  parentChatId: number | null;
};

export function sameRetainedUnread(a: RetainedUnreadThread | null, b: RetainedUnreadThread | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.profileId === b.profileId && a.threadId === b.threadId && a.parentChatId === b.parentChatId;
}

export function nextRetainedUnreadThread(
  prev: RetainedUnreadThread | null,
  params: {
    profileId: string | undefined;
    activeThread: Chat | null;
    chats: Chat[];
  },
): RetainedUnreadThread | null {
  const { profileId, activeThread, chats } = params;
  const scopedPrev = prev && prev.profileId === profileId ? prev : null;
  if (!activeThread) return null;

  const live = chats.find((c) => c.id === activeThread.id) ?? activeThread;
  if (live.archived_at) return null;

  const parentChatId = live.parent_chat_id ?? activeThread.parent_chat_id ?? null;
  if (scopedPrev && scopedPrev.threadId === activeThread.id) {
    return scopedPrev.parentChatId === parentChatId
      ? scopedPrev
      : { profileId, threadId: activeThread.id, parentChatId };
  }

  if (live.unread > 0 || activeThread.unread > 0) {
    return { profileId, threadId: activeThread.id, parentChatId };
  }
  return null;
}

/**
 * Writable primary chats first (unread first, then last-active descending,
 * stable ID tiebreak), then unchatted bots, then read-only bot-to-bot chats
 * (last-active descending, stable ID tiebreak).
 */
export function chatRailItems(
  chats: Chat[],
  me: string,
  fresh: BotSummary[] = [],
  retainedUnreadParentId: number | null = null,
): ChatRailItem[] {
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
  writable.sort((a, b) => {
    const aUnread =
      a.unread + a.threadUnread > 0 || (retainedUnreadParentId !== null && a.chatId === retainedUnreadParentId) ? 1 : 0;
    const bUnread =
      b.unread + b.threadUnread > 0 || (retainedUnreadParentId !== null && b.chatId === retainedUnreadParentId) ? 1 : 0;
    if (aUnread !== bUnread) return bUnread - aUnread;
    const byAt = (b.at ?? "").localeCompare(a.at ?? "");
    if (byAt !== 0) return byAt;
    return (b.chatId ?? 0) - (a.chatId ?? 0);
  });
  readOnly.sort((a, b) => {
    const byAt = (b.at ?? "").localeCompare(a.at ?? "");
    if (byAt !== 0) return byAt;
    return (b.chatId ?? 0) - (a.chatId ?? 0);
  });
  const unchattedItems: ChatRailItem[] = fresh.map((b) => ({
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
  }));
  return [...writable, ...unchattedItems, ...readOnly];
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

function BackGlyph() {
  return (
    <svg className={styles.backGlyph} viewBox="0 0 14 14" aria-hidden="true">
      <path d="M8.75 3.25 5 7l3.75 3.75" />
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

function RenameMiniGlyph() {
  return (
    <svg className={styles.miniGlyph} viewBox="0 0 16 16" aria-hidden="true">
      <path d="M10.5 2.5l3 3-8 8H2.5v-3z" />
    </svg>
  );
}

function ArchiveMiniGlyph() {
  return (
    <svg className={styles.miniGlyph} viewBox="0 0 16 16" aria-hidden="true">
      <rect x="2" y="2.5" width="12" height="3" rx="0.75" />
      <path d="M3.25 5.5v7.25a1 1 0 0 0 1 1h7.5a1 1 0 0 0 1-1V5.5" />
      <path d="M6.25 8.5h3.5" />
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
 * Interruptible height/opacity collapse wrapper for a bot's inline thread
 * sublayer. Never mounts collapsed sublayers until expanded (zero thread
 * fetches for collapsed chats), marks collapsing subtrees `inert` and
 * `aria-hidden` immediately so no hidden focus targets exist, and collapses/
 * expands immediately under `prefers-reduced-motion: reduce`.
 */
function CollapsibleSublayer({
  expanded,
  parentChatId,
  children,
}: {
  expanded: boolean;
  parentChatId: number;
  children: React.ReactNode;
}) {
  const [mounted, setMounted] = useState(expanded);
  const [open, setOpen] = useState(expanded);
  const [prevExpanded, setPrevExpanded] = useState(expanded);

  if (prevExpanded !== expanded) {
    setPrevExpanded(expanded);
    const reduced = prefersReducedMotion();
    if (expanded) {
      if (mounted) {
        setOpen(true);
      } else {
        setMounted(true);
        if (reduced) setOpen(true);
      }
    } else if (mounted) {
      setOpen(false);
      if (reduced) setMounted(false);
    }
  }

  useEffect(() => {
    if (expanded && mounted && !open) {
      let innerRaf: number | null = null;
      const outerRaf = requestAnimationFrame(() => {
        innerRaf = requestAnimationFrame(() => {
          setOpen(true);
        });
      });
      return () => {
        cancelAnimationFrame(outerRaf);
        if (innerRaf !== null) cancelAnimationFrame(innerRaf);
      };
    }
    if (!expanded && mounted) {
      const id = window.setTimeout(() => {
        setMounted(false);
      }, SECTION_UNMOUNT_MS);
      return () => clearTimeout(id);
    }
    return undefined;
  }, [expanded, mounted, open]);

  if (!mounted) return null;

  return (
    <div
      className={styles.sublayerCollapse}
      data-expanded={open || undefined}
      data-testid={`chat-threads-collapse-${parentChatId}`}
      aria-hidden={!open}
      inert={!open}
    >
      <div className={styles.sublayerInner}>{children}</div>
    </div>
  );
}

/**
 * Mounted ONLY for expanded (or mid-collapse) chats so collapsed chats make
 * zero thread fetches. Shares DataHub's deduplicated `chat.threads` cache.
 */
function ChatThreadSublayer({
  parentChatId,
  parentTitle,
  me,
  threadTotal,
  fallbackThreads,
  activeThread,
  retainedUnreadThreadId,
  onSelectThread,
  onOpenAllThreads,
  onReorderMotion,
}: {
  parentChatId: number;
  parentTitle: string;
  me: string;
  threadTotal: number;
  fallbackThreads: Chat[];
  activeThread: Chat | null;
  retainedUnreadThreadId: number | null;
  onSelectThread: (thread: Chat) => void;
  onOpenAllThreads: (parentChatId: number, parentTitle: string, total: number, triggerEl: HTMLButtonElement | null) => void;
  onReorderMotion?: (durationMs: number) => void;
}) {
  const api = useAxe();
  const hubThreads = useHubChatThreads(parentChatId, { limit: 12, enabled: true });
  const [editingId, setEditingId] = useState<number | null>(null);
  const [draft, setDraft] = useState("");
  const [savingId, setSavingId] = useState<number | null>(null);
  const [archivingId, setArchivingId] = useState<number | null>(null);
  const [rowError, setRowError] = useState<{ id: number; message: string } | null>(null);
  const editInputRef = useRef<HTMLInputElement>(null);
  const threadListRef = useRef<HTMLUListElement>(null);
  const commitLockRef = useRef(false);

  useEffect(() => {
    if (editingId === null) return;
    editInputRef.current?.focus();
    editInputRef.current?.select();
  }, [editingId]);

  const source = useMemo(() => {
    const map = new Map<number, Chat>();
    for (const t of fallbackThreads) map.set(t.id, t);
    for (const t of hubThreads.chats) map.set(t.id, t);
    return [...map.values()];
  }, [fallbackThreads, hubThreads.chats]);

  const ranked = useMemo(
    () => rankInlineThreads(source, parentChatId, activeThread, INLINE_THREAD_LIMIT, retainedUnreadThreadId),
    [source, parentChatId, activeThread, retainedUnreadThreadId],
  );
  const rankedKeys = useMemo(() => ranked.map((t) => `t${t.id}`), [ranked]);
  useReorderFlip(threadListRef, rankedKeys, {
    resetKey: String(parentChatId),
    onMotion: onReorderMotion,
  });
  const count = Math.max(threadTotal, ranked.length);
  if (ranked.length === 0 && count === 0) return null;

  const startEdit = (t: Chat) => {
    commitLockRef.current = false;
    setRowError(null);
    setDraft(t.title || displayThreadTitle(t));
    setEditingId(t.id);
  };

  const cancelEdit = (threadId: number, refocus: boolean) => {
    commitLockRef.current = true;
    setEditingId(null);
    setRowError((cur) => (cur?.id === threadId ? null : cur));
    if (refocus) {
      requestAnimationFrame(() => {
        document.querySelector<HTMLButtonElement>(`button[data-thread-id="${threadId}"]`)?.focus();
      });
    }
  };

  const commitEdit = async (t: Chat, refocus: boolean) => {
    if (commitLockRef.current) return;
    const problem = threadTitleProblem(draft);
    if (problem) {
      setRowError({ id: t.id, message: problem });
      editInputRef.current?.focus();
      return;
    }
    const next = draft.trim();
    if (next === (t.title ?? "").trim()) {
      cancelEdit(t.id, refocus);
      return;
    }
    commitLockRef.current = true;
    setSavingId(t.id);
    setRowError(null);
    try {
      await hubUpdateChat(api, t.id, { title: next });
      setEditingId(null);
      if (refocus) {
        requestAnimationFrame(() => {
          document.querySelector<HTMLButtonElement>(`button[data-thread-id="${t.id}"]`)?.focus();
        });
      }
    } catch (e) {
      commitLockRef.current = false;
      setRowError({ id: t.id, message: e instanceof Error ? e.message : "Could not rename thread" });
      requestAnimationFrame(() => editInputRef.current?.focus());
    } finally {
      setSavingId(null);
    }
  };

  const archiveThread = async (t: Chat) => {
    if (archivingId !== null) return;
    setArchivingId(t.id);
    setRowError(null);
    if (editingId === t.id) setEditingId(null);
    try {
      await hubUpdateChat(api, t.id, { archived: true });
    } catch (e) {
      setRowError({ id: t.id, message: e instanceof Error ? e.message : "Could not archive thread" });
    } finally {
      setArchivingId(null);
    }
  };

  return (
    <div className={styles.sublayer} data-testid={`chat-threads-${parentChatId}`}>
      <ul ref={threadListRef} className={styles.threadList}>
        {ranked.map((t) => {
          const selected = activeThread?.id === t.id;
          const title = displayThreadTitle(t);
          const working = botState(t.status) === "working";
          const time = ago(t.updated_at);
          const canManage = !isReadOnly(t, me) && !t.archived_at;
          const isEditing = editingId === t.id;
          const err = rowError?.id === t.id ? rowError.message : null;
          return (
            <li key={t.id} data-reorder-key={`t${t.id}`} className={styles.row}>
              {isEditing ? (
                <div className={styles.threadEditWrap}>
                  <input
                    ref={editInputRef}
                    type="text"
                    className={styles.threadEditInput}
                    value={draft}
                    disabled={savingId === t.id}
                    aria-label={`Rename thread ${title}`}
                    data-testid={`thread-rename-input-${t.id}`}
                    onChange={(e) => {
                      setDraft(e.target.value);
                      if (err) setRowError(null);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        void commitEdit(t, true);
                      } else if (e.key === "Escape") {
                        e.preventDefault();
                        e.stopPropagation();
                        e.nativeEvent.stopPropagation();
                        cancelEdit(t.id, true);
                      }
                    }}
                    onBlur={() => {
                      if (!commitLockRef.current) {
                        if (draft.trim() !== (t.title ?? "").trim()) void commitEdit(t, false);
                        else cancelEdit(t.id, false);
                      }
                    }}
                  />
                  {err && (
                    <p role="alert" className={styles.threadEditError} data-testid={`thread-error-${t.id}`}>
                      {err}
                    </p>
                  )}
                </div>
              ) : (
                <>
                  <div className={styles.threadRowWrap} data-has-actions={canManage || undefined}>
                    <button
                      type="button"
                      className={styles.threadItem}
                      aria-current={selected ? "true" : undefined}
                      data-chat-rail-item=""
                      data-thread-id={t.id}
                      data-selected={selected || undefined}
                      data-selection-target={selected ? `t:${t.id}` : undefined}
                      data-selection-radius="compact"
                      data-unread={t.unread > 0 || undefined}
                      title={title}
                      onClick={() => onSelectThread(t)}
                      onKeyDown={(e) => {
                        if (e.key === "F2" && canManage) {
                          e.preventDefault();
                          startEdit(t);
                        }
                      }}
                    >
                      <span
                        className={styles.threadDot}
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
                    {canManage && (
                      <div className={styles.threadRowActions}>
                        <button
                          type="button"
                          className={styles.threadActionBtn}
                          aria-label={`Rename thread ${title}`}
                          title="Rename thread"
                          data-testid={`thread-rename-${t.id}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            startEdit(t);
                          }}
                        >
                          <RenameMiniGlyph />
                        </button>
                        <button
                          type="button"
                          className={styles.threadActionBtn}
                          disabled={archivingId === t.id}
                          aria-label={`Archive thread ${title}`}
                          title="Archive thread"
                          data-testid={`thread-archive-${t.id}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            void archiveThread(t);
                          }}
                        >
                          <ArchiveMiniGlyph />
                        </button>
                      </div>
                    )}
                  </div>
                  {err && (
                    <p role="alert" className={styles.threadEditError} data-testid={`thread-error-${t.id}`}>
                      {err}
                    </p>
                  )}
                </>
              )}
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
          onClick={(e) => onOpenAllThreads(parentChatId, parentTitle, count, e.currentTarget)}
        >
          <SearchMiniGlyph />
          <span className={styles.allThreadsLabel}>
            All {count} {count === 1 ? "thread" : "threads"} · Filter…
          </span>
        </button>
      )}
    </div>
  );
}

/**
 * Full-sidebar pushed thread browser page: occupies 100% of the sidebar width,
 * slides in from the right on push and right out on Back / Escape, backed by
 * DataHub's bounded cursor-paged `useHubChatThreads`.
 */
function SidebarThreadsPage({
  parentChatId,
  parentTitle,
  totalThreads,
  activeThread,
  retainedUnreadThreadId,
  fallbackThreads,
  phase,
  overlay,
  onSelectThread,
  onBack,
  onClose,
}: {
  parentChatId: number;
  parentTitle: string;
  totalThreads: number;
  activeThread: Chat | null;
  retainedUnreadThreadId: number | null;
  fallbackThreads: Chat[];
  phase: "enter" | "open" | "closing";
  overlay: boolean;
  onSelectThread: (thread: Chat) => void;
  onBack: () => void;
  onClose?: () => void;
}) {
  const [q, setQ] = useState("");
  const [includeArchived, setIncludeArchived] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const threadListRef = useRef<HTMLUListElement>(null);

  useEffect(() => {
    if (phase === "open") {
      inputRef.current?.focus();
    }
  }, [phase]);

  // Escape pops the sidebar thread page before HUD's window Escape handler can
  // dismiss the narrow overlay or collapse Full mode.
  useEffect(() => {
    if (phase === "closing") return;
    const onWindowKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      if (document.querySelector('[data-axe-layer]:not([data-hud-layer])')) return;
      e.preventDefault();
      e.stopPropagation();
      onBack();
    };
    window.addEventListener("keydown", onWindowKey, true);
    return () => window.removeEventListener("keydown", onWindowKey, true);
  }, [phase, onBack]);

  const pages = useHubChatThreads(parentChatId, {
    q,
    archived: includeArchived,
    limit: THREAD_PAGE_SIZE,
    debounceMs: 200,
    enabled: true,
  });

  const threads = useMemo(() => {
    const source = pages.chats.length > 0 || pages.loaded ? pages.chats : fallbackThreads;
    return rankSidebarThreads(source, parentChatId, {
      query: q,
      includeArchived,
      retainedUnreadThreadId,
    });
  }, [pages.chats, pages.loaded, fallbackThreads, parentChatId, includeArchived, q, retainedUnreadThreadId]);

  const threadKeys = useMemo(() => threads.map((t) => `t${t.id}`), [threads]);
  useReorderFlip(threadListRef, threadKeys, {
    resetKey: `${parentChatId}:${q}:${includeArchived ? "1" : "0"}`,
  });

  const maybeLoadMore = () => {
    const el = listRef.current;
    if (!el || !pages.next || pages.loadingMore) return;
    if (el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_END_PX) {
      pages.more();
    }
  };

  const onPageKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      onBack();
      return;
    }
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp" && e.key !== "Home" && e.key !== "End") return;
    if (document.activeElement === inputRef.current && (e.key === "Home" || e.key === "End")) return;
    const buttons = [...(listRef.current?.querySelectorAll<HTMLButtonElement>("button[data-sidebar-thread-item]") ?? [])];
    if (!buttons.length) return;
    const idx = buttons.indexOf(document.activeElement as HTMLButtonElement);
    e.preventDefault();
    if (e.key === "Home") buttons[0]?.focus();
    else if (e.key === "End") buttons[buttons.length - 1]?.focus();
    else if (e.key === "ArrowDown") {
      const next = idx < 0 ? 0 : Math.min(idx + 1, buttons.length - 1);
      buttons[next]?.focus();
      if (buttons.length - next <= 5 && pages.next && !pages.loadingMore) pages.more();
    } else if (e.key === "ArrowUp") {
      if (idx <= 0) inputRef.current?.focus();
      else buttons[idx - 1]?.focus();
    }
  };

  const isVisible = phase !== "closing";
  const displayCount = Math.max(totalThreads, threads.length);

  return (
    <div
      className={styles.pageThreads}
      data-phase={phase}
      data-testid="sidebar-threads-page"
      role="region"
      aria-label={`Threads in ${parentTitle}`}
      aria-hidden={!isVisible}
      inert={!isVisible}
      onKeyDown={onPageKeyDown}
    >
      <div className={styles.pageHeader}>
        <button
          type="button"
          className={styles.backBtn}
          data-testid="sidebar-threads-back"
          aria-label="Back to chats"
          onClick={onBack}
        >
          <BackGlyph />
          <span>Back</span>
        </button>
        {overlay && onClose && (
          <button type="button" className={styles.close} aria-label="Close chat list" onClick={onClose}>
            ×
          </button>
        )}
      </div>
      <div className={styles.pageContext}>
        <BotMonogram name={parentTitle} size="cmdk" />
        <span className={styles.pageContextText}>
          <span className={styles.pageContextTitle} title={parentTitle}>
            {parentTitle}
          </span>
          <span className={styles.pageContextSub}>{pluralThreads(displayCount)}</span>
        </span>
      </div>
      <div className={styles.pageSearchBox}>
        <input
          ref={inputRef}
          type="text"
          className={styles.pageSearchInput}
          data-testid="sidebar-threads-search"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder={`Filter ${parentTitle} threads…`}
          aria-label={`Filter threads in ${parentTitle}`}
        />
      </div>
      <div
        ref={listRef}
        className={styles.pageScroll}
        data-testid="sidebar-threads-list"
        onScroll={maybeLoadMore}
      >
        {pages.loading && threads.length === 0 ? (
          <div className={styles.pageEmpty} role="status">
            Loading threads…
          </div>
        ) : pages.error && threads.length === 0 ? (
          <div className={styles.pageEmpty} role="alert">
            {pages.error}
          </div>
        ) : threads.length === 0 ? (
          <div className={styles.pageEmpty} data-testid="sidebar-threads-empty">
            {q.trim() ? `No threads matching "${q.trim()}"` : "No threads yet"}
          </div>
        ) : (
          <>
            <ul ref={threadListRef} className={styles.threadList}>
              {threads.map((t) => {
                const selected = activeThread?.id === t.id;
                const title = displayThreadTitle(t);
                const working = botState(t.status) === "working";
                const time = ago(t.updated_at);
                return (
                  <li key={t.id} data-reorder-key={`t${t.id}`} className={styles.row}>
                    <button
                      type="button"
                      className={styles.threadItem}
                      aria-current={selected ? "true" : undefined}
                      data-sidebar-thread-item=""
                      data-thread-id={t.id}
                      data-selected={selected || undefined}
                      data-unread={t.unread > 0 || undefined}
                      data-archived={t.archived_at ? "" : undefined}
                      title={t.archived_at ? `${title} · Archived` : title}
                      onClick={() => onSelectThread(t)}
                    >
                      <span className={styles.threadDot} data-unread={t.unread > 0 || undefined} aria-hidden="true" />
                      <span className={styles.threadLabel}>{title}</span>
                      <span className={styles.side}>
                        {t.archived_at && <span className={styles.hint}>Archived</span>}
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
            {pages.next && (
              <button
                type="button"
                className={styles.loadMore}
                disabled={pages.loadingMore}
                onClick={() => pages.more()}
                data-testid="sidebar-threads-load-more"
              >
                {pages.loadingMore ? "Loading more…" : "Load more threads…"}
              </button>
            )}
          </>
        )}
      </div>
      <div className={styles.pageFooter}>
        <label className={styles.archiveToggle}>
          <input
            type="checkbox"
            checked={includeArchived}
            onChange={(e) => setIncludeArchived(e.target.checked)}
            data-testid="sidebar-threads-include-archived"
          />
          <span>Include archived</span>
        </label>
      </div>
    </div>
  );
}

type ThreadsPageTarget = { parentChatId: number; parentTitle: string; total: number };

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
  const [retainedUnread, setRetainedUnread] = useState<RetainedUnreadThread | null>(() =>
    nextRetainedUnreadThread(null, { profileId, activeThread, chats }),
  );
  const effectiveRetainedUnread = nextRetainedUnreadThread(retainedUnread, {
    profileId,
    activeThread,
    chats,
  });
  if (!sameRetainedUnread(retainedUnread, effectiveRetainedUnread)) {
    setRetainedUnread(effectiveRetainedUnread);
  }
  const retainedUnreadThreadId = effectiveRetainedUnread?.threadId ?? null;
  const retainedUnreadParentId = effectiveRetainedUnread?.parentChatId ?? null;

  const handleSelectThread = useCallback(
    (thread: Chat) => {
      // Capture pre-read unread status before selection triggers markRead to avoid any one-frame flash.
      if (!thread.archived_at && thread.unread > 0) {
        setRetainedUnread({
          profileId,
          threadId: thread.id,
          parentChatId: thread.parent_chat_id ?? null,
        });
      } else if (effectiveRetainedUnread?.threadId !== thread.id) {
        setRetainedUnread(null);
      }
      onSelectThread?.(thread);
    },
    [profileId, effectiveRetainedUnread, onSelectThread],
  );

  const items = useMemo(
    () => chatRailItems(chats, me, fresh, retainedUnreadParentId),
    [chats, me, fresh, retainedUnreadParentId],
  );
  const writable = useMemo(() => items.filter((i) => !i.readOnly), [items]);
  const readOnly = useMemo(() => items.filter((i) => i.readOnly), [items]);
  const navRef = useRef<HTMLElement>(null);
  const rootScrollRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const pillRef = useRef<HTMLDivElement>(null);
  const writableListRef = useRef<HTMLUListElement>(null);
  const readOnlyListRef = useRef<HTMLUListElement>(null);
  const reorderLockUntilRef = useRef<number>(0);
  const startPillLockRef = useRef<(untilMs: number) => void>(() => {});
  const returnFocusElRef = useRef<HTMLButtonElement | null>(null);
  const savedRootScrollRef = useRef<number>(0);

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

  // Full-sidebar pushed thread browser page state & transition phase.
  const [pageState, setPageState] = useState<{
    profileId?: string;
    target: ThreadsPageTarget | null;
    phase: "enter" | "open" | "closing" | null;
  }>(() => ({ profileId, target: null, phase: null }));
  if (pageState.profileId !== profileId) {
    setPageState({ profileId, target: null, phase: null });
  }
  const pageTarget = pageState.target;
  const pagePhase = pageState.phase;
  const pageTimerRef = useRef<number | null>(null);
  const pageRafRef = useRef<number | null>(null);

  const clearPageTimers = useCallback(() => {
    if (pageTimerRef.current !== null) {
      clearTimeout(pageTimerRef.current);
      pageTimerRef.current = null;
    }
    if (pageRafRef.current !== null) {
      cancelAnimationFrame(pageRafRef.current);
      pageRafRef.current = null;
    }
  }, []);

  useEffect(() => clearPageTimers, [clearPageTimers, profileId]);

  const openThreadsPage = useCallback(
    (parentChatId: number, parentTitle: string, total: number, triggerEl: HTMLButtonElement | null) => {
      clearPageTimers();
      returnFocusElRef.current = triggerEl;
      savedRootScrollRef.current = rootScrollRef.current?.scrollTop ?? 0;
      const target = { parentChatId, parentTitle, total };
      if (prefersReducedMotion()) {
        setPageState({ profileId, target, phase: "open" });
      } else {
        setPageState({ profileId, target, phase: "enter" });
        pageRafRef.current = requestAnimationFrame(() => {
          pageRafRef.current = requestAnimationFrame(() => {
            pageRafRef.current = null;
            setPageState((prev) => (prev.target?.parentChatId === parentChatId ? { ...prev, phase: "open" } : prev));
          });
        });
      }
    },
    [clearPageTimers, profileId],
  );

  const closeThreadsPage = useCallback(() => {
    clearPageTimers();
    const restoreRoot = () => {
      if (rootScrollRef.current) {
        rootScrollRef.current.scrollTop = savedRootScrollRef.current;
      }
      const target = returnFocusElRef.current;
      if (target && target.isConnected) {
        target.focus();
      } else if (pageTarget) {
        navRef.current?.querySelector<HTMLButtonElement>(`[data-testid="all-threads-${pageTarget.parentChatId}"]`)?.focus();
      }
    };
    if (prefersReducedMotion()) {
      setPageState({ profileId, target: null, phase: null });
      requestAnimationFrame(restoreRoot);
      return;
    }
    setPageState((prev) => (prev.target ? { ...prev, phase: "closing" } : prev));
    requestAnimationFrame(restoreRoot);
    pageTimerRef.current = window.setTimeout(() => {
      pageTimerRef.current = null;
      setPageState((prev) => (prev.phase === "closing" ? { profileId: prev.profileId, target: null, phase: null } : prev));
    }, PAGE_EXIT_MS);
  }, [clearPageTimers, pageTarget, profileId]);

  const isPageActive = pageTarget !== null && pagePhase !== null && pagePhase !== "closing";

  const notifyReorderMotion = useCallback((durationMs: number) => {
    const until = performance.now() + durationMs + 48;
    reorderLockUntilRef.current = Math.max(reorderLockUntilRef.current, until);
    startPillLockRef.current(until);
  }, []);

  const writableKeys = useMemo(() => writable.map((i) => i.id), [writable]);
  const readOnlyKeys = useMemo(() => readOnly.map((i) => i.id), [readOnly]);
  const railResetKey = profileId ?? "default";
  useReorderFlip(writableListRef, writableKeys, { resetKey: railResetKey, onMotion: notifyReorderMotion });
  useReorderFlip(readOnlyListRef, readOnlyKeys, { resetKey: railResetKey, onMotion: notifyReorderMotion });

  const selectedTargetKey = useMemo(() => {
    if (activeThread && activeThread.parent_chat_id === activeChatId) return `t:${activeThread.id}`;
    if (activeChatId !== null) return `c:${activeChatId}`;
    return null;
  }, [activeChatId, activeThread]);

  const layoutDeps = useMemo(() => ({ items, overrides }), [items, overrides]);
  const startPillLock = useSlidingSelection(stageRef, pillRef, selectedTargetKey, layoutDeps, reorderLockUntilRef);
  useLayoutEffect(() => {
    startPillLockRef.current = startPillLock;
  }, [startPillLock]);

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
    if (isPageActive) return;
    if (e.target instanceof HTMLElement && e.target.closest("input, textarea, [contenteditable]")) return;
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp" && e.key !== "Home" && e.key !== "End") return;
    const buttons = [...(navRef.current?.querySelectorAll<HTMLButtonElement>("button[data-chat-rail-item]") ?? [])].filter(
      (b) => !b.closest("[inert]"),
    );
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
        <li key={item.id} data-reorder-key={item.id} className={styles.row}>
          <button
            type="button"
            className={styles.roItem}
            aria-current={selected ? "true" : undefined}
            data-chat-rail-item=""
            data-selected={selected || undefined}
            data-selection-target={selected ? `c:${item.chatId}` : undefined}
            data-selection-radius="compact"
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
      item.chatId !== null &&
      (item.threadTotal > 0 || (activeThread !== null && !activeThread.archived_at && activeThread.parent_chat_id === item.chatId));
    const override = item.chatId !== null ? overrides[String(item.chatId)] : undefined;
    const isExpanded = hasThreads && (override !== undefined ? override : isActiveChat);
    const totalUnread = item.unread + (isExpanded ? 0 : item.threadUnread);
    const working = item.state === "working" || item.threadWorking > 0;
    const subtitle = chatSubtitle(item);

    return (
      <li key={item.id} data-reorder-key={item.id} className={styles.row}>
        <div
          className={styles.primaryWrap}
          data-selected={selected || undefined}
          data-active-ancestor={activeAncestor || undefined}
          data-has-threads={hasThreads || undefined}
          data-selection-target={selected && item.chatId !== null ? `c:${item.chatId}` : undefined}
          data-selection-radius="primary"
        >
          <button
            type="button"
            className={styles.item}
            aria-current={selected ? "true" : undefined}
            data-chat-rail-item=""
            data-chat-id={item.chatId ?? undefined}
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
        {hasThreads && item.chatId !== null && onSelectThread && (
          <CollapsibleSublayer expanded={isExpanded} parentChatId={item.chatId}>
            <ChatThreadSublayer
              parentChatId={item.chatId}
              parentTitle={item.label}
              me={me}
              threadTotal={item.threadTotal}
              fallbackThreads={threadsByParent.get(item.chatId) ?? []}
              activeThread={activeThread && activeThread.parent_chat_id === item.chatId ? activeThread : null}
              retainedUnreadThreadId={retainedUnreadParentId === item.chatId ? retainedUnreadThreadId : null}
              onSelectThread={handleSelectThread}
              onOpenAllThreads={openThreadsPage}
              onReorderMotion={notifyReorderMotion}
            />
          </CollapsibleSublayer>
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
      <div className={styles.viewport}>
        <div
          className={styles.pageRoot}
          data-pushed={isPageActive || undefined}
          data-testid="sidebar-root-page"
          aria-hidden={isPageActive}
          inert={isPageActive}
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
          <div ref={rootScrollRef} className={styles.scroll} data-testid="chat-rail-scroll">
            <div ref={stageRef} className={styles.listStage} data-testid="chat-rail-stage">
              <div ref={pillRef} className={styles.selectionSurface} data-testid="sidebar-selection-pill" aria-hidden="true" />
              <ul ref={writableListRef} className={styles.list}>{writable.map(renderItem)}</ul>
              {readOnly.length > 0 && (
                <>
                  <div className={styles.section}>
                    <span>Read-only</span>
                    <span className={styles.count}>{readOnly.length}</span>
                  </div>
                  <ul ref={readOnlyListRef} className={styles.list}>{readOnly.map(renderItem)}</ul>
                </>
              )}
            </div>
          </div>
        </div>
        {pageTarget && pagePhase && onSelectThread && (
          <SidebarThreadsPage
            key={pageTarget.parentChatId}
            parentChatId={pageTarget.parentChatId}
            parentTitle={pageTarget.parentTitle}
            totalThreads={pageTarget.total}
            activeThread={activeThread && activeThread.parent_chat_id === pageTarget.parentChatId ? activeThread : null}
            retainedUnreadThreadId={retainedUnreadParentId === pageTarget.parentChatId ? retainedUnreadThreadId : null}
            fallbackThreads={threadsByParent.get(pageTarget.parentChatId) ?? []}
            phase={pagePhase}
            overlay={overlay}
            onSelectThread={handleSelectThread}
            onBack={closeThreadsPage}
            onClose={onClose}
          />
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
