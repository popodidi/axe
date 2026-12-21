/**
 * Thread focus motion (task 4245): in Full chat, the thread card grows over
 * the main chat on Focus thread and shrinks back to its right-side split on
 * Show main chat, on the layout clock (275ms) like its slide-in (task 4130),
 * with nothing laid out per frame.
 *
 * The card's right end never moves, only its left edge, so the motion is two
 * compositor layers over content laid out once at the end state:
 *
 * - the thread itself, its card and content at the focused rect (growing) or
 *   its content pinned right at the split width (shrinking), clipped left of
 *   the moving edge plus one corner radius (the clip keeps its top, right
 *   and bottom edges, corners and shadow);
 * - the cap (the returned ref), a card's left end (rounded corners, edge, shadow),
 *   moved by transform to the moving edge.
 *
 * The main chat keeps its split width throughout (chat-surface.module.css),
 * so it never reflows: it holds under the growing card and is hidden once
 * covered. The thread's messages and composer, laid out once at their new
 * width, fade in (160ms) as a side panel's content enters; its bar stays. The newest toggle reverses from where the edge is; closing the
 * thread, leaving Full or reduced motion apply at once. The phase ends on a
 * timer, never on animation events.
 */
import { motionMs } from "@axe-os/ui";
import { useLayoutEffect, useRef, useState, type RefObject } from "react";

export type FocusMotion = "in" | "out" | null;


/** Where the moving edge is now (surface px), while a motion runs. */
function edgeOf(cap: HTMLElement | null): number | null {
  if (!cap || typeof cap.getAnimations !== "function" || !cap.getAnimations().length) return null;
  const t = getComputedStyle(cap).transform;
  return t && t !== "none" ? new DOMMatrixReadOnly(t).m41 : null;
}

/** The thread's clip: from one radius right of the moving edge, keeping its shadow (`tail`) elsewhere. */
const clip = (x: number, radius: number, tail: number) => `inset(-${tail}px -${tail}px -${tail}px ${x + radius}px)`;

/**
 * The surface's focus motion phase for a thread that is `focused` (open and
 * focused). `enabled` is false when the toggle cannot move (no thread, not
 * Full): the phase drops at once.
 */
export function useThreadFocusMotion(surface: RefObject<HTMLElement | null>, focused: boolean, enabled: boolean) {
  const [last, setLast] = useState(focused);
  const [phase, setPhase] = useState<FocusMotion>(null);
  if (focused !== last) {
    setLast(focused);
    setPhase(enabled ? (focused ? "in" : "out") : null);
  } else if (!enabled && phase) setPhase(null);
  const capRef = useRef<HTMLDivElement>(null);
  const anims = useRef<Animation[]>([]);

  useLayoutEffect(() => {
    const cap = capRef.current;
    const from = edgeOf(cap);
    for (const a of anims.current) a.cancel();
    anims.current = [];
    const el = surface.current;
    const thread = el?.querySelector<HTMLElement>('[data-pane="thread"]');
    if (!phase || !el || !thread) {
      thread?.style.removeProperty("--focus-inner-w");
      return;
    }
    const resizer = el.querySelector<HTMLElement>('[data-testid="thread-resizer"]');
    const ms = motionMs("--duration-layout");
    // Narrow (the thread already covers the chat), reduced motion, no WAAPI: at once.
    if (!cap || !resizer || getComputedStyle(resizer).display === "none" || ms <= 0 || typeof cap.animate !== "function") {
      setPhase(null);
      return;
    }
    // The split edge: the main chat keeps its split width, so the resizer
    // (in flow, hidden while focused) ends where the split card begins.
    const s = el.getBoundingClientRect();
    const r = resizer.getBoundingClientRect();
    const split = r.right + (parseFloat(getComputedStyle(resizer).marginRight) || 0) - s.left;
    const ts = getComputedStyle(thread);
    const radius = parseFloat(ts.borderTopLeftRadius) || 0;
    const tail = parseFloat(getComputedStyle(el).getPropertyValue("--focus-cap-tail")) || 0;
    if (phase === "out") {
      const border = (parseFloat(ts.borderLeftWidth) || 0) + (parseFloat(ts.borderRightWidth) || 0);
      thread.style.setProperty("--focus-inner-w", `${s.width - split - border}px`);
    } else thread.style.removeProperty("--focus-inner-w");
    const x0 = from ?? (phase === "in" ? split : 0);
    const x1 = phase === "in" ? 0 : split;
    const timing: KeyframeAnimationOptions = {
      duration: ms,
      easing: getComputedStyle(document.documentElement).getPropertyValue("--ease-layout").trim() || "ease",
      fill: "forwards",
    };
    anims.current = [
      cap.animate([{ transform: `translateX(${x0}px)` }, { transform: `translateX(${x1}px)` }], timing),
      thread.animate([{ clipPath: clip(x0, radius, tail) }, { clipPath: clip(x1, radius, tail) }], timing),
    ];
    // The messages and composer were laid out once at their new width: they
    // enter like a side panel's content (SlidePane), a fade on the feedback
    // clock, never a hard cut. The bar stays: its buttons do not move and the
    // edge sweeps over (or onto) its title.
    const fade: KeyframeAnimationOptions = {
      duration: Math.min(ms, motionMs("--duration-feedback")),
      easing: getComputedStyle(document.documentElement).getPropertyValue("--ease-standard").trim() || "ease",
    };
    for (const part of thread.firstElementChild?.children ?? []) {
      // To its own opacity: an idle overlay (the remote-control frame) stays unseen.
      const opacity = getComputedStyle(part).opacity;
      if (part.tagName !== "HEADER" && opacity !== "0") anims.current.push(part.animate([{ opacity: 0 }, { opacity }], fade));
    }
    // The phase ends on the clock, never on animationend (zero-duration safe).
    const done = setTimeout(() => setPhase((p) => (p === phase ? null : p)), ms);
    return () => clearTimeout(done);
  }, [phase, surface]);

  return [phase, capRef] as const;
}
