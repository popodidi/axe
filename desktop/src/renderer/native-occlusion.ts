/**
 * Native `WebContentsView`s (browser and store-widget panes) paint above
 * the DOM, so they detach while a DOM dialog or menu covers the canvas.
 * Only an overlay that is actually rendered (laid out, not `visibility:
 * hidden`) and overlaps the canvas counts: a popup kept mounted while
 * closed, hidden with its anchor, or sitting inside a hidden canvas tab or
 * the side chat must never keep the panes paused.
 */
import { useEffect, useState } from "react";

export const OVERLAY_SELECTOR = '[role="dialog"], [role="alertdialog"], [role="menu"]';
/** The active tab's canvas (canvas-workspace.tsx); absent: the whole window. */
const CANVAS_SELECTOR = '[data-testid="canvas-workspace"]';
/** Attribute changes that can show or hide a mounted overlay. */
const WATCHED = ["hidden", "style", "class", "open", "inert", "aria-hidden", "data-open", "data-closed", "data-ending-style"];

type Box = { left: number; top: number; right: number; bottom: number };

const overlaps = (a: Box, b: Box) =>
  Math.min(a.right, b.right) - Math.max(a.left, b.left) > 0 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 0;

function rendered(el: Element): boolean {
  if (el.closest("[hidden], [inert]")) return false;
  const style = getComputedStyle(el);
  if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse") return false;
  const r = el.getBoundingClientRect();
  return r.width > 0 && r.height > 0;
}

const canvasBox = (doc: Document): Box =>
  doc.querySelector(CANVAS_SELECTOR)?.getBoundingClientRect() ?? {
    left: 0,
    top: 0,
    right: doc.defaultView?.innerWidth ?? 0,
    bottom: doc.defaultView?.innerHeight ?? 0,
  };

/** True when a rendered dialog or menu overlaps the canvas (or another `area`). */
export function overlayCoversCanvas(doc: Document = document, area: (doc: Document) => Box = canvasBox): boolean {
  const overlays = doc.querySelectorAll(OVERLAY_SELECTOR);
  if (overlays.length === 0) return false;
  const box = area(doc);
  for (const el of overlays) {
    if (rendered(el) && overlaps(el.getBoundingClientRect(), box)) return true;
  }
  return false;
}

/** Tracks `overlayCoversCanvas` while `enabled` (a native pane is mounted). */
export const useOverlayCoversCanvas = (enabled: boolean): boolean => useOverlayCovers(enabled, canvasBox);

/** Whether a dialog or menu covers `area` (a stable function), while `enabled`:
 * re-checks on DOM, attribute and window-size changes, once per microtask. */
export function useOverlayCovers(enabled: boolean, area: (doc: Document) => Box): boolean {
  const [covered, setCovered] = useState(false);
  useEffect(() => {
    if (!enabled || typeof document === "undefined" || typeof MutationObserver === "undefined") return;
    let queued = false;
    const check = () => {
      queued = false;
      setCovered(overlayCoversCanvas(document, area));
    };
    const schedule = () => {
      if (queued) return;
      queued = true;
      queueMicrotask(check);
    };
    check();
    const mo = new MutationObserver(schedule);
    mo.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: WATCHED });
    window.addEventListener("resize", schedule);
    return () => {
      mo.disconnect();
      window.removeEventListener("resize", schedule);
      setCovered(false);
    };
  }, [enabled, area]);
  return covered;
}
