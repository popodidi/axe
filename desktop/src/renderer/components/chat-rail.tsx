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
 *   root scroll position, expanded state, and focus. The open page and its
 *   filter are mirrored into the HUD store (`railPage`), so the list comes
 *   back on the same page after Full -> Side -> Full or hide -> show.
 * - Compact single-line read-only bot-to-bot rows with eye glyph.
 */
import { ago, allThreadsLabel, botState, canManageThread, type ChatRailItem, chatRailItems, chatSubtitle, displayThreadTitle, type InboxEventModel, type InboxRowModel, INLINE_THREAD_LIMIT, nextRetainedUnreadThread, noThreads, pluralThreads, rankInlineThreads, rankSidebarThreads, type RetainedUnreadThread, sameRetainedUnread, THREAD_PAGE_SIZE, railBot, withBots } from "@axe-os/client-core";
import type { InboxEvents, InboxGroup, Result } from "@axe-os/api-types";
import { actionIcons, kindIcons } from "@axe-os/tokens";
import { ActionMenu, IconShapes } from "@axe-os/ui";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentProps, type KeyboardEvent } from "react";
import { isThread, threadTitleProblem, type BotSummary, type Chat } from "../../shared/api-types";
import { useAxe } from "../api";
import { useSyncState } from "../use-connection";
import { hubUpdateChat, useHubChatThreads } from "../hub-client";
import { itemMenu, type ItemActions } from "../link-menu";
import { overlayLayerOpen, useHudStore, type HudStore, type RailPage, type RailTab } from "../hud-store";
import { chatOwnsKey } from "../key-scope";
import { menuItems, type BotActions } from "./bot-actions";
import { WorkingGlyph } from "./bot-status";
import { BotMonogram } from "./bot-monogram";
import { InboxRail, type WorkingBotStripItem } from "./inbox-rail";
import styles from "./chat-rail.module.css";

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

const SECTION_DURATION_FALLBACK_MS = 200;
const PILL_SAMPLE_MS = 1000 / 120;
const PILL_MAX_PLAN_MS = 1500;
const PILL_SIZE_ANIMATE_PX = 2;

/** Evaluates a CSS easing (`cubic-bezier(...)`, `linear` or a keyword) as y = f(progress). */
export function cssEasing(spec: string): (p: number) => number {
  const keywords: Record<string, [number, number, number, number]> = {
    ease: [0.25, 0.1, 0.25, 1],
    "ease-in": [0.42, 0, 1, 1],
    "ease-out": [0, 0, 0.58, 1],
    "ease-in-out": [0.42, 0, 0.58, 1],
  };
  const s = spec.trim();
  if (s === "linear") return (p) => p;
  const m = s.match(/^cubic-bezier\(([^)]+)\)$/);
  const pts = m ? m[1].split(",").map((v) => parseFloat(v)) : keywords[s];
  if (!pts || pts.length !== 4 || pts.some((v) => !Number.isFinite(v))) return cssEasing(REORDER_EASE_FALLBACK);
  const [x1, y1, x2, y2] = pts;
  const bez = (t: number, a: number, b: number) => 3 * a * t * (1 - t) ** 2 + 3 * b * t * t * (1 - t) + t ** 3;
  const dBez = (t: number, a: number, b: number) => 3 * a * (1 - t) ** 2 + 6 * (b - a) * t * (1 - t) + 3 * (1 - b) * t * t;
  return (p) => {
    if (p <= 0) return 0;
    if (p >= 1) return 1;
    let t = p;
    for (let i = 0; i < 8; i++) {
      const err = bez(t, x1, x2) - p;
      if (Math.abs(err) < 1e-6) break;
      const d = dBez(t, x1, x2);
      if (Math.abs(d) < 1e-6) break;
      t -= err / d;
    }
    if (t < 0 || t > 1 || Math.abs(bez(t, x1, x2) - p) > 1e-4) {
      let lo = 0;
      let hi = 1;
      t = p;
      for (let i = 0; i < 30; i++) {
        if (bez(t, x1, x2) < p) lo = t;
        else hi = t;
        t = (lo + hi) / 2;
      }
    }
    return bez(t, y1, y2);
  };
}

function canAnimate(): boolean {
  return typeof Element !== "undefined" && typeof Element.prototype.animate === "function";
}

function isRunning(a: Animation | null | undefined): a is Animation {
  return !!a && (a.playState === "running" || a.playState === "paused");
}

/**
 * Compositor-run vertical slides the rail starts (row FLIPs), recorded so the
 * selection pill can precompute where its target row will be on every frame
 * instead of measuring layout per frame on the main thread.
 */
type MotionPlan = { anim: Animation; from: number; duration: number; ease: (p: number) => number };
const motionPlans = new WeakMap<Element, MotionPlan>();

/** Remaining translateY of `el`'s own planned slide, `dt` ms from now (0 once settled). */
function planOffset(el: Element, dt: number): number {
  const p = motionPlans.get(el);
  if (!p || !isRunning(p.anim)) return 0;
  const ct = Number(p.anim.currentTime ?? 0);
  const prog = Math.max(0, Math.min(1, (ct + dt) / p.duration));
  return p.from * (1 - p.ease(prog));
}

/** Planned slides of `el` and its ancestors up to (not including) `stop`. */
function plannedAncestors(el: Element, stop: Element): Element[] {
  const out: Element[] = [];
  for (let cur: Element | null = el; cur && cur !== stop; cur = cur.parentElement) {
    const p = motionPlans.get(cur);
    if (p && isRunning(p.anim)) out.push(cur);
  }
  return out;
}

function planRemainingMs(els: Element[]): number {
  let ms = 0;
  for (const el of els) {
    const p = motionPlans.get(el);
    if (p && isRunning(p.anim)) ms = Math.max(ms, p.duration - Number(p.anim.currentTime ?? 0));
  }
  return Math.max(0, ms);
}

/**
 * Interruptible FLIP reorder animation for a keyed `<ul>` of sidebar rows:
 * - Animates rows smoothly when ordering or membership changes (unread/activity
 *   updates, arrivals/removals) via WAAPI `translate3d` on `<li>`.
 * - When `sectionKey` (the set of expanded chats) changes, slides the rows (and
 *   `trailRef`, the block after the list) from their old to their new place on
 *   the `CollapsibleSublayer` curve, so an expand/collapse is compositor-only
 *   (transform) instead of a per-frame layout of the whole list.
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
  options: {
    resetKey?: string;
    sectionKey?: string;
    trailRef?: React.RefObject<HTMLElement | null>;
    onMotion?: (durationMs: number) => void;
  } = {},
) {
  const { resetKey = "", sectionKey = "", trailRef, onMotion } = options;
  const onMotionRef = useRef(onMotion);
  useLayoutEffect(() => {
    onMotionRef.current = onMotion;
  }, [onMotion]);

  const stateRef = useRef<{
    prevKeys: string[] | null;
    prevTops: Map<string, number>;
    anims: Map<string, Animation>;
    resetKey: string;
    sectionKey: string;
    trailTop: number | null;
    trailAnim: Animation | null;
    lastFocused: HTMLElement | null;
  }>({
    prevKeys: null,
    prevTops: new Map(),
    anims: new Map(),
    resetKey,
    sectionKey,
    trailTop: null,
    trailAnim: null,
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
      const trail = trailRef?.current;
      st.trailTop = trail ? trail.offsetTop : null;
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
      const trail = trailRef?.current;
      if (trail) ro.observe(trail);
    }

    return () => {
      list.removeEventListener("focusin", onFocusIn);
      list.removeEventListener("focusout", onFocusOut);
      document.removeEventListener("pointerdown", onPointerDown, true);
      ro?.disconnect();
    };
  }, [listRef, trailRef]);

  // Cancel any in-flight animations on unmount.
  useEffect(() => {
    const st = stateRef.current;
    return () => {
      for (const a of st.anims.values()) a.cancel();
      st.anims.clear();
      st.trailAnim?.cancel();
      st.trailAnim = null;
    };
  }, []);

  useLayoutEffect(() => {
    const list = listRef.current;
    const st = stateRef.current;
    if (!list) {
      st.prevKeys = null;
      st.prevTops.clear();
      st.resetKey = resetKey;
      st.sectionKey = sectionKey;
      return;
    }
    const trail = trailRef?.current ?? null;

    const cancelAll = () => {
      for (const a of st.anims.values()) a.cancel();
      st.anims.clear();
      st.trailAnim?.cancel();
      st.trailAnim = null;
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
      st.sectionKey = sectionKey;
      st.trailTop = trail ? trail.offsetTop : null;
    };

    // Initial mount, profile/filter switch, or first population from empty: snapshot only.
    if (st.prevKeys === null || st.resetKey !== resetKey || st.prevKeys.length === 0) {
      cancelAll();
      snapshot();
      return;
    }

    const sameOrder =
      st.prevKeys.length === keys.length && st.prevKeys.every((k, idx) => k === keys[idx]);
    const sectionMotion = st.sectionKey !== sectionKey;
    if (sameOrder && !sectionMotion) {
      // Order and expanded set unchanged (e.g., badge update): keep baselines current without interrupting.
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
    // An expand/collapse moves rows on the sublayer's curve so row edges and the
    // sublayer's clip edge stay locked together.
    const duration = sectionMotion
      ? readMsToken("--rail-section-duration", SECTION_DURATION_FALLBACK_MS)
      : readMsToken("--rail-reorder-duration", REORDER_DURATION_FALLBACK_MS);
    const easing = readCssToken("--ease-layout", REORDER_EASE_FALLBACK);
    const ease = cssEasing(easing);
    const fadeDuration = readMsToken("--rail-fade", REORDER_FADE_FALLBACK_MS);
    const fadeEasing = readCssToken("--ease-standard", "ease");

    if (reduced || duration <= 0 || !canAnimate()) {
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
          motionPlans.set(child, { anim, from: clamped, duration, ease });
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

    // The block after the list (read-only section) slides with the rows on an expand/collapse.
    if (trail) {
      const newTrailTop = trail.offsetTop;
      const liveOffset = isRunning(st.trailAnim) ? currentTranslateY(trail) : 0;
      st.trailAnim?.cancel();
      st.trailAnim = null;
      const delta = st.trailTop === null ? 0 : st.trailTop + liveOffset - newTrailTop;
      if (sectionMotion && Math.abs(delta) >= REORDER_MIN_DELTA_PX) {
        const clamped = Math.max(-maxTravel, Math.min(maxTravel, delta));
        const anim = trail.animate(
          [{ transform: `translate3d(0, ${clamped.toFixed(2)}px, 0)` }, { transform: "translate3d(0, 0, 0)" }],
          { duration, easing },
        );
        st.trailAnim = anim;
        motionPlans.set(trail, { anim, from: clamped, duration, ease });
        anim.onfinish = anim.oncancel = () => {
          if (st.trailAnim === anim) st.trailAnim = null;
        };
      }
      st.trailTop = newTrailTop;
    }

    st.prevTops = nextTops;
    st.prevKeys = keys;
    st.resetKey = resetKey;
    st.sectionKey = sectionKey;

    // Section motion is followed by the pill's own precomputed plan, not the per-frame lock loop.
    if (anyMoved && !sectionMotion) {
      onMotionRef.current?.(duration);
    }
  }, [listRef, trailRef, keys, resetKey, sectionKey]);
}

type PillRect = { x: number; y: number; w: number; h: number; radius: "primary" | "compact" };
type PillBox = { x: number; y: number; w: number; h: number };

/**
 * Shared sliding selection surface behind stable sidebar row content:
 * - On a selection change, chases the newly selected row with the same
 *   exponential damping as before (tau `PILL_TAU_MS`, tracked for at least
 *   `PILL_TRACK_MS`), but the chase is precomputed: the target row's motion is
 *   known from the rail's planned row slides (`motionPlans`), so the whole
 *   path is sampled up front into one WAAPI transform animation that runs on
 *   the compositor. No per-frame layout reads or main-thread work, so a busy
 *   main thread (the chat pane rendering the new chat) cannot stutter it.
 * - While its row slides without a selection change (expand/collapse above it,
 *   reorder), the pill follows the row's exact planned path.
 * - Retargets mid-flight from its live position on rapid clicks/reversals and
 *   on layout changes (ResizeObserver), with zero jump or double-selected flash.
 * - Snaps immediately with zero motion under `prefers-reduced-motion: reduce`.
 */
function useSlidingSelection(
  stageRef: React.RefObject<HTMLDivElement | null>,
  pillRef: React.RefObject<HTMLDivElement | null>,
  selectedKey: string | null,
  layoutDeps: unknown,
) {
  const animRef = useRef<{
    x: number;
    y: number;
    w: number;
    h: number;
    visible: boolean;
    key: string | null;
    mode: "idle" | "slide" | "lock";
    anims: Animation[];
    movers: (Animation | undefined)[];
    slideEnd: number;
  }>({ x: 0, y: 0, w: 0, h: 0, visible: false, key: null, mode: "idle", anims: [], movers: [], slideEnd: 0 });

  const findTarget = useCallback((): HTMLElement | null => {
    const stage = stageRef.current;
    if (!stage || !selectedKey) return null;
    for (const el of stage.querySelectorAll<HTMLElement>("[data-selection-target]")) {
      if (el.dataset.selectionTarget === selectedKey && !el.closest("[inert]")) return el;
    }
    return null;
  }, [stageRef, selectedKey]);

  const boxOf = useCallback(
    (el: Element): PillBox | null => {
      const stage = stageRef.current;
      if (!stage) return null;
      const sr = stage.getBoundingClientRect();
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return null;
      return { x: r.left - sr.left, y: r.top - sr.top, w: r.width, h: r.height };
    },
    [stageRef],
  );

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

  /** Plans the pill's path to the selected row: a damped chase (`slide`) or the row's own path (`lock`). */
  const plan = useCallback(
    (mode: "slide" | "lock", trackMs = 0) => {
      const a = animRef.current;
      const stage = stageRef.current;
      const pill = pillRef.current;
      if (!stage || !pill) return;
      const running = a.anims.some(isRunning);
      const target = findTarget();
      const live = target ? boxOf(target) : null;
      if (!target || !live) {
        for (const an of a.anims) an.cancel();
        a.anims = [];
        a.mode = "idle";
        a.visible = false;
        applyPill(null);
        return;
      }
      const radius = target.dataset.selectionRadius === "compact" ? "compact" : "primary";
      const movers = canAnimate() && !prefersReducedMotion() ? plannedAncestors(target, stage) : [];
      const offAt = (dt: number) => movers.reduce((sum, el) => sum + planOffset(el, dt), 0);
      const final: PillRect = { ...live, y: live.y - offAt(0), radius };
      // Same destination and same row motion: the running path is already right. Re-creating it
      // would hold the pill still until the next commit (e.g. behind the chat pane's render).
      const moverAnims = movers.map((el) => motionPlans.get(el)?.anim);
      if (
        running &&
        a.mode === mode &&
        Math.abs(final.x - a.x) < 0.5 &&
        Math.abs(final.y - a.y) < 0.5 &&
        Math.abs(final.w - a.w) < 0.5 &&
        Math.abs(final.h - a.h) < 0.5 &&
        moverAnims.length === a.movers.length &&
        moverAnims.every((an, i) => an === a.movers[i])
      ) {
        return;
      }
      // Live position first (mid-flight retarget), then drop the old path.
      const cur = a.visible && running ? boxOf(pill) : a.visible ? { x: a.x, y: a.y, w: a.w, h: a.h } : null;
      for (const an of a.anims) an.cancel();
      a.anims = [];
      a.mode = "idle";
      a.movers = moverAnims;
      a.x = final.x;
      a.y = final.y;
      a.w = final.w;
      a.h = final.h;
      a.visible = true;

      const frames: PillBox[] = [];
      if (mode === "slide" && cur && canAnimate() && !prefersReducedMotion()) {
        const horizon = Math.max(trackMs, planRemainingMs(movers));
        const alpha = 1 - Math.exp(-PILL_SAMPLE_MS / PILL_TAU_MS);
        let { x, y, w, h } = cur;
        frames.push({ x, y, w, h });
        for (let t = PILL_SAMPLE_MS; t <= PILL_MAX_PLAN_MS; t += PILL_SAMPLE_MS) {
          const ty = final.y + offAt(t);
          x += (final.x - x) * alpha;
          y += (ty - y) * alpha;
          w += (final.w - w) * alpha;
          h += (final.h - h) * alpha;
          const close =
            Math.abs(final.x - x) < PILL_EPSILON_PX &&
            Math.abs(ty - y) < PILL_EPSILON_PX &&
            Math.abs(final.w - w) < PILL_EPSILON_PX &&
            Math.abs(final.h - h) < PILL_EPSILON_PX;
          if (close && t >= horizon) break;
          frames.push({ x, y, w, h });
        }
        frames.push(final);
      } else if (canAnimate() && !prefersReducedMotion()) {
        // Locked to the row's own path; only a size still settling from an interrupted slide keeps
        // converging (a sidebar resize snaps, as before).
        const alpha = 1 - Math.exp(-PILL_SAMPLE_MS / PILL_TAU_MS);
        let w = running && cur ? cur.w : final.w;
        let h = running && cur ? cur.h : final.h;
        const horizon = planRemainingMs(movers);
        for (let t = 0; t <= PILL_MAX_PLAN_MS; t += PILL_SAMPLE_MS) {
          const sized = Math.abs(final.w - w) < PILL_EPSILON_PX && Math.abs(final.h - h) < PILL_EPSILON_PX;
          if (sized && t >= horizon) break;
          frames.push({ x: final.x, y: final.y + offAt(t), w, h });
          w += (final.w - w) * alpha;
          h += (final.h - h) * alpha;
        }
        if (frames.length) frames.push(final);
      }

      const moving = frames.length > 1 && mode === "slide";
      applyPill(final, moving);
      if (frames.length < 2) return;
      const duration = (frames.length - 1) * PILL_SAMPLE_MS;
      const move = pill.animate(
        frames.map((f) => ({ transform: `translate3d(${f.x.toFixed(2)}px, ${f.y.toFixed(2)}px, 0)` })),
        { duration, easing: "linear" },
      );
      a.anims = [move];
      // Size only visibly changes between row kinds (chat row <-> thread row, a main-thread width/height
      // animation of the pill alone); a sub-2px difference snaps, so bot-to-bot stays transform-only.
      if (Math.abs(frames[0].w - final.w) >= PILL_SIZE_ANIMATE_PX || Math.abs(frames[0].h - final.h) >= PILL_SIZE_ANIMATE_PX) {
        a.anims.push(
          pill.animate(
            frames.map((f) => ({ width: `${f.w.toFixed(2)}px`, height: `${f.h.toFixed(2)}px` })),
            { duration, easing: "linear" },
          ),
        );
      }
      a.mode = mode;
      a.slideEnd = mode === "slide" ? performance.now() + trackMs : 0;
      move.onfinish = () => {
        if (a.anims[0] !== move) return;
        a.anims = [];
        a.mode = "idle";
        pill.removeAttribute("data-moving");
      };
    },
    [stageRef, pillRef, findTarget, boxOf, applyPill],
  );

  /** Re-plans after a layout change that is not a selection change, keeping a running chase a chase. */
  const replan = useCallback(() => {
    const a = animRef.current;
    const pill = pillRef.current;
    const target = findTarget();
    if (a.mode === "slide" && a.anims.some(isRunning) && pill && target) {
      // A chase that has not reached its row yet keeps chasing; once on the row, it follows it exactly.
      const p = boxOf(pill);
      const r = boxOf(target);
      if (p && r && (Math.abs(p.x - r.x) > 1.5 || Math.abs(p.y - r.y) > 1.5)) {
        plan("slide", Math.max(0, a.slideEnd - performance.now()));
        return;
      }
    }
    plan("lock");
  }, [plan, pillRef, findTarget, boxOf]);

  useLayoutEffect(() => {
    const a = animRef.current;
    const keyChanged = a.key !== selectedKey;
    a.key = selectedKey;
    if (keyChanged && a.visible && findTarget()) plan("slide", PILL_TRACK_MS);
    else replan();

    const stage = stageRef.current;
    let ro: ResizeObserver | null = null;
    if (stage && typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(() => replan());
      ro.observe(stage);
    }
    return () => {
      ro?.disconnect();
    };
  }, [stageRef, selectedKey, layoutDeps, findTarget, plan, replan]);

  useEffect(() => {
    const a = animRef.current;
    return () => {
      for (const an of a.anims) an.cancel();
      a.anims = [];
    };
  }, []);

  return replan;
}

/** The ··· of a row: there on hover, while it has the focus and while its menu is open. */
function MoreButton(props: ComponentProps<"button">) {
  return (
    <button {...props} data-command="bot.manage" data-control="sidebar-bot-menu" type="button" className={styles.more}>
      <svg viewBox="0 0 16 16" aria-hidden="true">
        <circle cx="3.5" cy="8" r="1" />
        <circle cx="8" cy="8" r="1" />
        <circle cx="12.5" cy="8" r="1" />
      </svg>
    </button>
  );
}

function EyeGlyph() {
  return (
    <svg className={styles.eyeGlyph} viewBox="0 0 16 16" aria-hidden="true">
      <IconShapes icon={kindIcons.readonly} />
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
      <IconShapes icon={actionIcons.rename} />
    </svg>
  );
}

function ArchiveMiniGlyph() {
  return (
    <svg className={styles.miniGlyph} viewBox="0 0 16 16" aria-hidden="true">
      <IconShapes icon={actionIcons.archive} />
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
 * Interruptible expand/collapse wrapper for a bot's inline thread sublayer.
 * Never mounts collapsed sublayers until expanded (zero thread fetches for
 * collapsed chats), marks collapsing subtrees `inert` and `aria-hidden`
 * immediately so no hidden focus targets exist, and collapses/expands
 * immediately under `prefers-reduced-motion: reduce`.
 *
 * The reveal is compositor-only: layout switches to the end height at once
 * (rows below slide via `useReorderFlip`'s section motion on the same curve),
 * and the visible part is a clip window (`clip`, overflow hidden) sliding by
 * -hidden px over content counter-slid by +hidden px, so the content stays put
 * while its bottom edge grows or shrinks exactly like the former
 * `grid-template-rows: 0fr <-> 1fr` height transition, plus the same opacity
 * fade.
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
  const [prevExpanded, setPrevExpanded] = useState(expanded);
  const rootRef = useRef<HTMLDivElement>(null);
  const clipRef = useRef<HTMLDivElement>(null);
  const innerRef = useRef<HTMLDivElement>(null);
  const motionRef = useRef<{ shown: boolean; anims: Animation[] }>({ shown: expanded, anims: [] });

  if (prevExpanded !== expanded) {
    setPrevExpanded(expanded);
    if (expanded) {
      if (!mounted) setMounted(true);
    } else if (mounted && prefersReducedMotion()) {
      setMounted(false);
    }
  }

  useLayoutEffect(() => {
    const m = motionRef.current;
    const root = rootRef.current;
    const clip = clipRef.current;
    const inner = innerRef.current;
    if (m.shown === expanded) return;
    m.shown = expanded;
    if (!root || !clip || !inner) return;
    const running = m.anims.some(isRunning);
    const hidden = clip.offsetHeight;
    // Mid-flight reversal starts from the live clip edge and opacity.
    const fromY = running ? currentTranslateY(clip) : expanded ? -hidden : 0;
    const fromOpacity = running ? parseFloat(getComputedStyle(root).opacity) || 0 : expanded ? 0 : 1;
    for (const an of m.anims) an.cancel();
    m.anims = [];
    root.removeAttribute("data-animating");
    const duration = readMsToken("--rail-section-duration", SECTION_DURATION_FALLBACK_MS);
    if (prefersReducedMotion() || duration <= 0 || !canAnimate()) return;
    const easing = readCssToken("--ease-layout", REORDER_EASE_FALLBACK);
    const toY = expanded ? 0 : -hidden;
    root.setAttribute("data-animating", "true");
    const slide = clip.animate([{ transform: `translate3d(0, ${fromY}px, 0)` }, { transform: `translate3d(0, ${toY}px, 0)` }], {
      duration,
      easing,
    });
    const counter = inner.animate(
      [{ transform: `translate3d(0, ${-fromY}px, 0)` }, { transform: `translate3d(0, ${-toY}px, 0)` }],
      { duration, easing },
    );
    const fade = root.animate([{ opacity: fromOpacity }, { opacity: expanded ? 1 : 0 }], {
      duration: readMsToken("--rail-fade", REORDER_FADE_FALLBACK_MS),
      easing: readCssToken("--ease-standard", "ease"),
    });
    m.anims = [slide, counter, fade];
    slide.onfinish = () => {
      if (m.anims[0] === slide) root.removeAttribute("data-animating");
    };
  }, [expanded, mounted]);

  useEffect(() => {
    if (!expanded && mounted) {
      const id = window.setTimeout(() => {
        setMounted(false);
      }, SECTION_UNMOUNT_MS);
      return () => clearTimeout(id);
    }
    return undefined;
  }, [expanded, mounted]);

  useEffect(() => {
    const m = motionRef.current;
    return () => {
      for (const an of m.anims) an.cancel();
      m.anims = [];
    };
  }, []);

  if (!mounted) return null;

  return (
    <div
      ref={rootRef}
      className={styles.sublayerCollapse}
      data-expanded={expanded || undefined}
      data-testid={`chat-threads-collapse-${parentChatId}`}
      aria-hidden={!expanded}
      inert={!expanded}
    >
      <div ref={clipRef} className={styles.sublayerClip}>
        <div ref={innerRef} className={styles.sublayerInner}>
          {children}
        </div>
      </div>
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
          const canManage = canManageThread(t, me);
          // The row's buttons and its right-click menu.
          const actions: ItemActions = { open: () => onSelectThread(t) };
          if (canManage) {
            actions.rename = () => startEdit(t);
            if (archivingId !== t.id) actions.archive = () => void archiveThread(t);
          }
          const isEditing = editingId === t.id;
          const err = rowError?.id === t.id ? rowError.message : null;
          return (
            <li key={t.id} data-reorder-key={`t${t.id}`} className={styles.row}>
              {isEditing ? (
                <div className={styles.threadEditWrap}>
                  <input data-command="chat.rename"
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
                  <div ref={itemMenu(actions)} className={styles.threadRowWrap} data-has-actions={canManage || undefined}>
                    <button data-command="chat.open"
                      data-control="sidebar-thread"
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
                      onClick={() => actions.open?.()}
                      onKeyDown={(e) => {
                        if (e.key === "F2" && actions.rename) {
                          e.preventDefault();
                          actions.rename();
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
                        <button data-command="chat.rename"
                          type="button"
                          className={styles.threadActionBtn}
                          aria-label={`Rename thread ${title}`}
                          title="Rename thread"
                          data-testid={`thread-rename-${t.id}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            actions.rename?.();
                          }}
                        >
                          <RenameMiniGlyph />
                        </button>
                        <button data-command="chat.rename"
                          type="button"
                          className={styles.threadActionBtn}
                          disabled={!actions.archive}
                          aria-label={`Archive thread ${title}`}
                          title="Archive thread"
                          data-testid={`thread-archive-${t.id}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            actions.archive?.();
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
        <button data-command="sidebar.threads"
          type="button"
          className={styles.allThreads}
          data-chat-rail-item=""
          data-testid={`all-threads-${parentChatId}`}
          onClick={(e) => onOpenAllThreads(parentChatId, parentTitle, count, e.currentTarget)}
        >
          <SearchMiniGlyph />
          <span className={styles.allThreadsLabel}>
            {allThreadsLabel(count)}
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
  autoFocus,
  q,
  includeArchived,
  onFilter,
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
  /** Focus the filter once open: a fresh push, not a page restored on remount. */
  autoFocus: boolean;
  q: string;
  includeArchived: boolean;
  onFilter: (patch: { q?: string; includeArchived?: boolean }) => void;
  onSelectThread: (thread: Chat) => void;
  onBack: () => void;
  onClose?: () => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const threadListRef = useRef<HTMLUListElement>(null);

  useEffect(() => {
    if (phase === "open" && autoFocus) {
      // The page is still sliding in from the right: a scrolling focus would
      // scroll the rail viewport to it and skip the slide.
      inputRef.current?.focus({ preventScroll: true });
    }
  }, [phase, autoFocus]);

  // Escape pops the sidebar thread page before HUD's window Escape handler can
  // dismiss the narrow overlay or collapse Full mode, but after any layer
  // drawn over it (preview modal, ⌘K, title popover, recording), which HUD
  // closes first: topmost layer first.
  const hudStore = useHudStore();
  useEffect(() => {
    if (phase === "closing") return;
    const onWindowKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      if (document.querySelector('[data-axe-layer]:not([data-hud-layer])')) return;
      if (overlayLayerOpen(hudStore.getState())) return;
      if (!chatOwnsKey(e, hudStore.getState().form)) return;
      e.preventDefault();
      e.stopPropagation();
      onBack();
    };
    window.addEventListener("keydown", onWindowKey, true);
    return () => window.removeEventListener("keydown", onWindowKey, true);
  }, [phase, onBack, hudStore]);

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
      if (overlayLayerOpen(hudStore.getState())) return;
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
    <div data-command="sidebar.threads"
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
        <button data-command="sidebar.threads"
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
          <button data-command="sidebar.toggle" data-control="sidebar-close" type="button" className={styles.close} aria-label="Close chat list" onClick={onClose}>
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
        <input data-command="sidebar.threads"
          ref={inputRef}
          type="text"
          className={styles.pageSearchInput}
          data-testid="sidebar-threads-search"
          value={q}
          onChange={(e) => onFilter({ q: e.target.value })}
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
            {noThreads(q)}
          </div>
        ) : (
          <>
            <ul ref={threadListRef} className={styles.threadList}>
              {threads.map((t) => {
                const selected = activeThread?.id === t.id;
                const title = displayThreadTitle(t);
                const working = botState(t.status) === "working";
                const time = ago(t.updated_at);
                const open = () => onSelectThread(t);
                return (
                  <li key={t.id} ref={itemMenu({ open })} data-reorder-key={`t${t.id}`} className={styles.row}>
                    <button data-command="chat.open"
                      data-control="sidebar-thread"
                      type="button"
                      className={styles.threadItem}
                      aria-current={selected ? "true" : undefined}
                      data-sidebar-thread-item=""
                      data-thread-id={t.id}
                      data-selected={selected || undefined}
                      data-unread={t.unread > 0 || undefined}
                      data-archived={t.archived_at ? "" : undefined}
                      title={t.archived_at ? `${title} · Archived` : title}
                      onClick={open}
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
              <button data-command="sidebar.threads"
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
          <input data-command="sidebar.threads"
            type="checkbox"
            checked={includeArchived}
            onChange={(e) => onFilter({ includeArchived: e.target.checked })}
            data-testid="sidebar-threads-include-archived"
          />
          <span>Include archived</span>
        </label>
      </div>
    </div>
  );
}

type ThreadsPageTarget = { parentChatId: number; parentTitle: string; total: number; q: string; includeArchived: boolean };
type PageState = {
  profileId?: string;
  target: ThreadsPageTarget | null;
  phase: "enter" | "open" | "closing" | null;
  autoFocus: boolean;
};

/** The page this profile's list was on when it last unmounted (`railPage`), shown open with no motion. */
function restoredPageState(store: HudStore, profileId: string | undefined): PageState {
  const p = store.getState().railPage;
  if (!p || p.profileId !== (profileId ?? null)) return { profileId, target: null, phase: null, autoFocus: false };
  const { parentChatId, parentTitle, total, q, includeArchived } = p;
  return { profileId, target: { parentChatId, parentTitle, total, q, includeArchived }, phase: "open", autoFocus: false };
}

export type ChatRailInboxProps = {
  enabled: boolean;
  tab: RailTab;
  count: number;
  groups: readonly InboxGroup[] | null;
  isPending: boolean;
  isError: boolean;
  error: string | null;
  selectedGroup: string | null;
  openedGroup: string | null;
  archivedView: boolean;
  unfoldedGroups: ReadonlySet<string>;
  scrollTop: number;
  keysActive: boolean;
  previewKeysActive: boolean;
  onTabChange: (tab: RailTab) => void;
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
  onToggleArchivedView: () => void;
  onExitArchivedView: () => void;
  onMarkAllRead: () => void;
  onRetry: () => void;
};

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
  bots,
  botActions,
  onNewBot,
  onClose,
  inbox,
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
  /** Every bot, once known: a paused one's row says so, an archived one's is not here. */
  bots?: readonly BotSummary[];
  /** What a row's menus offer. */
  botActions?: Pick<BotActions, "items" | "native">;
  /** Opens the page that makes a bot. */
  onNewBot?: () => void;
  onClose?: () => void;
  /** Optional Inbox tab state and callbacks (omitted when server lacks `inbox` ability). */
  inbox?: ChatRailInboxProps;
}) {
  const sync = useSyncState();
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

  // Clicking a chat shows the new selection in the rail at once (its own small commit, so the
  // compositor-run expand/collapse and pill motion start on the next frame) and switches the
  // store one frame later: the chat pane's render then runs while the rail motion is already
  // running on the compositor, instead of delaying its first frame.
  const [pendingSelect, setPendingSelect] = useState<{ id: number; from: number | null } | null>(null);
  if (pendingSelect && activeChatId !== pendingSelect.from) {
    setPendingSelect(null);
  }
  const railChatId = pendingSelect ? pendingSelect.id : activeChatId;
  const onSelectChatRef = useRef(onSelectChat);
  const activeChatIdRef = useRef(activeChatId);
  useLayoutEffect(() => {
    onSelectChatRef.current = onSelectChat;
    activeChatIdRef.current = activeChatId;
  }, [onSelectChat, activeChatId]);
  const selectTimerRef = useRef<{ raf: number | null; timeout: number | null }>({ raf: null, timeout: null });
  const cancelPendingSelect = useCallback(() => {
    const t = selectTimerRef.current;
    if (t.raf !== null) cancelAnimationFrame(t.raf);
    if (t.timeout !== null) clearTimeout(t.timeout);
    t.raf = null;
    t.timeout = null;
  }, []);
  useEffect(() => cancelPendingSelect, [cancelPendingSelect]);
  const selectChat = useCallback(
    (chatId: number, readOnly: boolean) => {
      cancelPendingSelect();
      const from = activeChatIdRef.current;
      if (chatId === from || !canAnimate() || prefersReducedMotion()) {
        setPendingSelect(null);
        onSelectChatRef.current(chatId, readOnly);
        return;
      }
      setPendingSelect({ id: chatId, from });
      const t = selectTimerRef.current;
      t.raf = requestAnimationFrame(() => {
        t.raf = null;
        t.timeout = window.setTimeout(() => {
          t.timeout = null;
          // Dropped if something else (e.g. ⌘K) changed the chat in between.
          if (activeChatIdRef.current === from) onSelectChatRef.current(chatId, readOnly);
          // If the switch did not happen after all, the rail falls back to the real selection.
          t.timeout = window.setTimeout(() => {
            t.timeout = null;
            if (activeChatIdRef.current === from) setPendingSelect(null);
          }, 0);
        }, 0);
      });
    },
    [cancelPendingSelect],
  );

  const items = useMemo(
    () => withBots(chatRailItems(chats, me, fresh, retainedUnreadParentId), bots),
    [chats, me, fresh, retainedUnreadParentId, bots],
  );
  const writable = useMemo(() => items.filter((i) => !i.readOnly), [items]);
  const readOnly = useMemo(() => items.filter((i) => i.readOnly), [items]);
  const navRef = useRef<HTMLElement>(null);
  const rootScrollRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const pillRef = useRef<HTMLDivElement>(null);
  const writableListRef = useRef<HTMLUListElement>(null);
  const readOnlyListRef = useRef<HTMLUListElement>(null);
  const trailRef = useRef<HTMLDivElement>(null);
  const replanPillRef = useRef<() => void>(() => {});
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

  // Full-sidebar pushed thread browser page state & transition phase. The
  // page and its filter are mirrored into the HUD store so a remount (Side or
  // hidden and back) restores them.
  const hudStore = useHudStore();
  const [pageState, setPageState] = useState<PageState>(() => restoredPageState(hudStore, profileId));
  if (pageState.profileId !== profileId) {
    setPageState(restoredPageState(hudStore, profileId));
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
      const target = { parentChatId, parentTitle, total, q: "", includeArchived: false };
      hudStore.getState().setRailPage({ profileId: profileId ?? null, ...target } satisfies RailPage);
      if (prefersReducedMotion()) {
        setPageState({ profileId, target, phase: "open", autoFocus: true });
      } else {
        setPageState({ profileId, target, phase: "enter", autoFocus: true });
        pageRafRef.current = requestAnimationFrame(() => {
          pageRafRef.current = requestAnimationFrame(() => {
            pageRafRef.current = null;
            setPageState((prev) => (prev.target?.parentChatId === parentChatId ? { ...prev, phase: "open" } : prev));
          });
        });
      }
    },
    [clearPageTimers, hudStore, profileId],
  );

  const filterThreadsPage = useCallback(
    (patch: { q?: string; includeArchived?: boolean }) => {
      hudStore.getState().patchRailPage(patch);
      setPageState((prev) => (prev.target ? { ...prev, target: { ...prev.target, ...patch } } : prev));
    },
    [hudStore],
  );

  const closeThreadsPage = useCallback(() => {
    clearPageTimers();
    hudStore.getState().setRailPage(null);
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
      setPageState({ profileId, target: null, phase: null, autoFocus: false });
      requestAnimationFrame(restoreRoot);
      return;
    }
    setPageState((prev) => (prev.target ? { ...prev, phase: "closing" } : prev));
    requestAnimationFrame(restoreRoot);
    pageTimerRef.current = window.setTimeout(() => {
      pageTimerRef.current = null;
      setPageState((prev) => (prev.phase === "closing" ? { profileId: prev.profileId, target: null, phase: null, autoFocus: false } : prev));
    }, PAGE_EXIT_MS);
  }, [clearPageTimers, hudStore, pageTarget, profileId]);

  const isPageActive = pageTarget !== null && pagePhase !== null && pagePhase !== "closing";

  // A row reorder (also inside an expanded sublayer) re-plans the pill onto its row's planned path.
  const notifyReorderMotion = useCallback(() => {
    replanPillRef.current();
  }, []);

  const writableKeys = useMemo(() => writable.map((i) => i.id), [writable]);
  const readOnlyKeys = useMemo(() => readOnly.map((i) => i.id), [readOnly]);
  const railResetKey = profileId ?? "default";
  const itemHasThreads = (item: ChatRailItem) =>
    item.chatId !== null &&
    (item.threadTotal > 0 || (activeThread !== null && !activeThread.archived_at && activeThread.parent_chat_id === item.chatId));
  const itemExpanded = (item: ChatRailItem) => {
    if (!itemHasThreads(item)) return false;
    const override = overrides[String(item.chatId)];
    return override !== undefined ? override : item.chatId === railChatId;
  };
  // The expanded set: when it changes, rows slide on the sublayer curve (compositor-only).
  const expandedKey = writable
    .filter(itemExpanded)
    .map((i) => i.id)
    .join(",");
  useReorderFlip(writableListRef, writableKeys, {
    resetKey: railResetKey,
    sectionKey: expandedKey,
    trailRef,
    onMotion: notifyReorderMotion,
  });
  useReorderFlip(readOnlyListRef, readOnlyKeys, { resetKey: railResetKey, onMotion: notifyReorderMotion });

  const selectedTargetKey = useMemo(() => {
    if (activeThread && activeThread.parent_chat_id === railChatId) return `t:${activeThread.id}`;
    if (railChatId !== null) return `c:${railChatId}`;
    return null;
  }, [railChatId, activeThread]);

  const layoutDeps = useMemo(() => ({ items, overrides }), [items, overrides]);
  const replanPill = useSlidingSelection(stageRef, pillRef, selectedTargetKey, layoutDeps);
  useLayoutEffect(() => {
    replanPillRef.current = replanPill;
  }, [replanPill]);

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
    const isActiveChat = item.chatId !== null && item.chatId === railChatId;
    const hasActiveChildThread = isActiveChat && activeThread !== null && activeThread.parent_chat_id === item.chatId;
    // Single raised pill rule: parent wears active-ancestor tint when a child thread wears the raised pill.
    const selected = isActiveChat && !hasActiveChildThread;
    const activeAncestor = hasActiveChildThread;
    const time = ago(item.at);

    const about = bots?.find((b) => b.name === railBot(item));
    const actions: ItemActions = {
      ...(about ? botActions?.native(about) : {}),
      open: () => {
        if (item.bot !== null) onSelectBot(item.bot);
        else if (item.chatId !== null) selectChat(item.chatId, item.readOnly);
      },
    };

    if (item.readOnly) {
      return (
        <li key={item.id} ref={itemMenu(actions)} data-reorder-key={item.id} className={styles.row}>
          <button data-command="chat.open"
            data-control="sidebar-archived-chat"
            type="button"
            className={styles.roItem}
            aria-current={selected ? "true" : undefined}
            data-chat-rail-item=""
            data-selected={selected || undefined}
            data-selection-target={selected ? `c:${item.chatId}` : undefined}
            data-selection-radius="compact"
            data-readonly=""
            title={`${item.label} · Read-only`}
            onClick={() => actions.open?.()}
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

    const hasThreads = itemHasThreads(item);
    const isExpanded = itemExpanded(item);
    const totalUnread = item.unread + (isExpanded ? 0 : item.threadUnread);
    const offline = sync.phase === "offline";
    const working = item.state === "working" || item.threadWorking > 0;
    const liveWorking = working && !offline;
    const subtitle = chatSubtitle(item, offline);
    const menu = about && botActions ? botActions.items(about, "menu") : [];

    return (
      <li key={item.id} data-reorder-key={item.id} className={styles.row}>
        <div
          ref={itemMenu(actions)}
          className={styles.primaryWrap}
          data-selected={selected || undefined}
          data-active-ancestor={activeAncestor || undefined}
          data-has-threads={hasThreads || undefined}
          data-has-menu={menu.length > 0 || undefined}
          data-selection-target={selected && item.chatId !== null ? `c:${item.chatId}` : undefined}
          data-selection-radius="primary"
        >
          <button data-command="chat.open"
            data-control="sidebar-chat"
            type="button"
            className={styles.item}
            aria-current={selected ? "true" : undefined}
            data-chat-rail-item=""
            data-chat-id={item.chatId ?? undefined}
            data-selected={selected || undefined}
            data-active-ancestor={activeAncestor || undefined}
            data-unread={totalUnread > 0 || undefined}
            title={item.label}
            onClick={() => actions.open?.()}
          >
            <BotMonogram name={item.label} size="rail" working={liveWorking} selected={selected || activeAncestor} />
            <span className={styles.textCol}>
              <span className={styles.label}>{item.label}</span>
              <span className={styles.subtitle}>{subtitle}</span>
            </span>
            <span className={styles.trailCol}>
              <span className={styles.trailTop}>
                {liveWorking && (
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
          {menu.length > 0 && <ActionMenu data-command="bot.manage" label={`Actions for ${item.label}`} items={menuItems(menu)} trigger={<MoreButton />} />}
          {hasThreads && item.chatId !== null && (
            <button data-command="chat.expand"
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

  const showInboxTab = Boolean(inbox?.enabled);
  const activeTab: RailTab = showInboxTab && inbox?.tab === "inbox" ? "inbox" : "bots";
  const workingBots: WorkingBotStripItem[] = useMemo(
    () =>
      writable
        .filter((item) => item.chatId !== null && (item.state === "working" || item.threadWorking > 0))
        .map((item) => ({ chatId: item.chatId!, name: item.label })),
    [writable],
  );

  const rail = (
    <nav data-command="chat.open"
      ref={navRef}
      className={styles.rail}
      data-overlay={overlay || undefined}
      data-rail-tab={activeTab}
      data-testid="chat-rail"
      aria-label={activeTab === "inbox" ? "Inbox" : "Bots"}
      onKeyDown={activeTab === "bots" ? onListKeyDown : undefined}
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
            {showInboxTab && inbox ? (
              <div className={styles.tabSwitch} role="tablist" aria-label="Sidebar view" data-testid="rail-tab-switch">
                <button
                  data-command="chat.expand"
                  type="button"
                  role="tab"
                  className={styles.tabBtn}
                  aria-selected={activeTab === "bots"}
                  aria-label="Bots"
                  data-testid="rail-tab-bots"
                  onClick={() => inbox.onTabChange("bots")}
                >
                  Bots
                </button>
                <button
                  data-command="chat.expand"
                  type="button"
                  role="tab"
                  className={styles.tabBtn}
                  aria-selected={activeTab === "inbox"}
                  aria-label={inbox.count > 0 ? `Inbox, ${inbox.count} new` : "Inbox"}
                  data-testid="rail-tab-inbox"
                  onClick={() => inbox.onTabChange("inbox")}
                >
                  <span>Inbox</span>
                  {inbox.count > 0 && (
                    <span className={styles.tabBadge} data-testid="rail-inbox-count" aria-hidden="true">
                      {inbox.count}
                    </span>
                  )}
                </button>
              </div>
            ) : (
              <span className={styles.title}>Bots</span>
            )}
            <span className={styles.headerRight}>
              {activeTab === "bots" ? (
                <>
                  {!showInboxTab && <span className={styles.count}>{writable.length}</span>}
                  {onNewBot && (
                    <button data-command="bot.view" data-control="sidebar-new-bot" type="button" className={styles.plus} aria-label="New bot" title="New bot" onClick={onNewBot}>
                      <svg viewBox="0 0 16 16" aria-hidden="true">
                        <path d="M8 3.25v9.5M3.25 8h9.5" />
                      </svg>
                    </button>
                  )}
                </>
              ) : (
                inbox && (
                  <>
                    {!inbox.archivedView && inbox.count > 0 && (
                      <button
                        data-command="chat.expand"
                        type="button"
                        className={styles.markAllRead}
                        aria-label="Mark all read"
                        title="Mark all read"
                        data-testid="inbox-mark-all-read"
                        onClick={inbox.onMarkAllRead}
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
                      className={styles.markAllRead}
                      data-active={inbox.archivedView || undefined}
                      aria-label={inbox.archivedView ? "Back to Inbox" : "Archived"}
                      aria-pressed={inbox.archivedView}
                      title={inbox.archivedView ? "Back to Inbox" : "Archived"}
                      data-testid="inbox-archived-toggle"
                      onClick={inbox.onToggleArchivedView}
                    >
                      <svg viewBox="0 0 16 16" aria-hidden="true">
                        <rect x="2.2" y="2.8" width="11.6" height="2.8" rx="0.8" />
                        <path d="M3.4 5.6v6.8a1 1 0 0 0 1 1h7.2a1 1 0 0 0 1-1V5.6" />
                        <path d="M6.4 8.8h3.2" />
                      </svg>
                    </button>
                  </>
                )
              )}
              {overlay && onClose && (
                <button data-command="sidebar.toggle" data-control="sidebar-close" type="button" className={styles.close} aria-label="Close chat list" onClick={onClose}>
                  ×
                </button>
              )}
            </span>
          </div>
          {activeTab === "inbox" && inbox ? (
            <InboxRail
              groups={inbox.groups}
              isPending={inbox.isPending}
              isError={inbox.isError}
              error={inbox.error}
              offline={sync.phase === "offline"}
              selectedGroup={inbox.selectedGroup}
              openedGroup={inbox.openedGroup}
              archivedView={inbox.archivedView}
              unfoldedGroups={inbox.unfoldedGroups}
              scrollTop={inbox.scrollTop}
              workingBots={workingBots}
              keysActive={inbox.keysActive && !isPageActive}
              previewKeysActive={inbox.previewKeysActive && !isPageActive}
              onSelectGroup={inbox.onSelectGroup}
              onToggleUnfolded={inbox.onToggleUnfolded}
              onSetUnfolded={inbox.onSetUnfolded}
              onScrollTop={inbox.onScrollTop}
              onOpenRow={inbox.onOpenRow}
              onOpenEvent={inbox.onOpenEvent}
              onLoadMoreEvents={inbox.onLoadMoreEvents}
              onArchiveRow={inbox.onArchiveRow}
              onUnarchiveRow={inbox.onUnarchiveRow}
              onReadRow={inbox.onReadRow}
              onUnreadRow={inbox.onUnreadRow}
              onUndoArchive={inbox.onUndoArchive}
              onExitArchived={inbox.onExitArchivedView}
              onRetry={inbox.onRetry}
              onEscape={() => (overlay && onClose ? onClose() : inbox.onTabChange("bots"))}
              onOpenWorkingBot={(chatId) => {
                onSelectChat(chatId, false);
              }}
            />
          ) : (
            <div ref={rootScrollRef} className={styles.scroll} data-testid="chat-rail-scroll">
              <div ref={stageRef} className={styles.listStage} data-testid="chat-rail-stage">
                <div ref={pillRef} className={styles.selectionSurface} data-testid="sidebar-selection-pill" aria-hidden="true" />
                <ul ref={writableListRef} className={styles.list}>{writable.map(renderItem)}</ul>
                {readOnly.length > 0 && (
                  <div ref={trailRef} className={styles.trail}>
                    <div className={styles.section}>
                      <span>Read-only</span>
                      <span className={styles.count}>{readOnly.length}</span>
                    </div>
                    <ul ref={readOnlyListRef} className={styles.list}>{readOnly.map(renderItem)}</ul>
                  </div>
                )}
              </div>
            </div>
          )}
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
            autoFocus={pageState.autoFocus}
            q={pageTarget.q}
            includeArchived={pageTarget.includeArchived}
            onFilter={filterThreadsPage}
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
    <div data-command="sidebar.toggle"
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
