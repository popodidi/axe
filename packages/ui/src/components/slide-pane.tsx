"use client";
// The one side-panel motion (task 3640): every side panel in the portal (the
// task, store and cluster detail pane; the Routines, Services, Tunnels, Bots
// and Goals item panes; the doc comments drawer) and Axe Desktop's thread
// pane opens and closes like the task pane. On open the panel's edge slides in (275ms, --transition-layout)
// and its content enters by at most 4px (160ms); on close the content fades
// and the edge slides back, then the panel unmounts. With reduced motion
// (and for an inline panel on a phone) there are no phases: the panel opens
// and closes at once.
import { useEffect, useLayoutEffect, useState, type ComponentPropsWithRef, type ReactNode } from "react";
import { cx } from "./cx";
import styles from "./slide-pane.module.css";

// "enter" mounts the panel closed (zero width, or off-screen for an
// overlay), "opening"/"closing" run the 275ms transition, null is at rest
// (no transition, so resizing follows the pointer exactly).
export type PanePhase = "enter" | "opening" | "closing" | null;

// A duration token in ms. Reduced motion zeroes the tokens, and so every
// timer derived from them.
export function motionMs(token: string): number {
  if (typeof window === "undefined" || typeof matchMedia !== "function") return 0;
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) return 0;
  const value = getComputedStyle(document.documentElement).getPropertyValue(token).trim();
  const n = parseFloat(value);
  if (!Number.isFinite(n)) return 0;
  return value.endsWith("ms") ? n : n * 1000;
}

// Whether `variant` moves here: never with reduced motion (final geometry at
// once, not even one closed frame); an inline panel only beside the list
// (bp-wide, the stylesheet's own @value): on phones it replaces the list,
// so it opens and closes at once rather than linger beside it. An overlay
// (or a host that draws its own geometry for the phases) moves at every
// width.
function moves(variant: "inline" | "overlay") {
  if (typeof window === "undefined" || typeof matchMedia !== "function") return false;
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) return false;
  return variant === "overlay" || matchMedia(styles["bp-wide"]!).matches;
}

// The open item (any key, null when closed) and the item shown: a closing
// panel keeps the last item mounted until its transition ends. The newest
// open/close/reselect wins. `animate` false (a restored URL: first load,
// Back/Forward), reduced motion, an inline panel on a phone or a changed
// `scope` (another view) applies at once.
export function usePaneMotion(
  item: string | null,
  animate: boolean,
  scope = "",
  variant: "inline" | "overlay" = "inline",
): { shown: string | null; phase: PanePhase } {
  const [last, setLast] = useState(item);
  const [lastScope, setLastScope] = useState(scope);
  const [exiting, setExiting] = useState<string | null>(null);
  const [phase, setPhase] = useState<PanePhase>(null);
  if (item !== last || scope !== lastScope) {
    setLast(item);
    setLastScope(scope);
    if (!animate || scope !== lastScope || !moves(variant)) {
      setExiting(null);
      setPhase(null);
    } else if (item) {
      setExiting(null);
      // Reselecting an open panel swaps content without closing it.
      setPhase(!last && !exiting ? "enter" : exiting ? "opening" : phase);
    } else if (last) {
      setExiting(last);
      setPhase("closing");
    }
  }
  useEffect(() => {
    if (phase !== "enter") return;
    // Paint the closed panel once, then let the transition run.
    const frame = requestAnimationFrame(() =>
      // A queued frame can run after a newer close has committed, before
      // effect cleanup cancels it. Never reopen that closing panel.
      setPhase((current) => (current === "enter" ? "opening" : current)),
    );
    return () => cancelAnimationFrame(frame);
  }, [phase]);
  // A layout effect: the timer starts in the commit that shows the phase. A
  // passive effect can run a task later, after others already see the phase.
  useLayoutEffect(() => {
    if (phase !== "opening" && phase !== "closing") return;
    // Timer cleanup, never transitionend, so zero-duration motion still ends.
    // A timer can fire after a newer phase has committed, before effect
    // cleanup clears it (closing just as opening ends). End only its own phase.
    const done = setTimeout(() => {
      setPhase((current) => (current === phase ? null : current));
      if (phase === "closing") setExiting(null);
    }, motionMs("--duration-layout"));
    return () => clearTimeout(done);
  }, [phase]);
  return { shown: item || exiting, phase };
}

// The panel element. `inline` sits in the workspace row beside the list (its
// width moves the boundary, desktop only: on phones it replaces the list);
// `overlay` is a fixed drawer at the right edge that slides over the page at
// every width. A closing panel is inert, so Tab never reaches it.
export function SlidePane({
  as: Tag = "section",
  variant = "inline",
  phase,
  inert,
  className,
  innerClassName,
  children,
  ...props
}: {
  as?: "section" | "aside";
  variant?: "inline" | "overlay";
  phase: PanePhase;
  innerClassName?: string;
  children: ReactNode;
} & Omit<ComponentPropsWithRef<"section">, "children">) {
  return (
    <Tag
      {...props}
      className={cx(styles[variant], className)}
      data-slide-pane={variant}
      data-phase={phase || undefined}
      inert={phase === "closing" || inert}
    >
      <div className={cx(styles.inner, innerClassName)}>{children}</div>
    </Tag>
  );
}
