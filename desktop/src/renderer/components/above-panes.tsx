/**
 * Lifts something of this page above the native panes. Web pages and store
 * widgets paint over the page, so while one is on the canvas `box` moves
 * into a native view of its own above them (main/cards-view.ts). It is a
 * window this one opens, so the same nodes move there with their state and
 * React handlers. Under a dialog or menu, and with no such pane, they are in
 * the page.
 */
import { useEffect, useLayoutEffect, useState, type RefObject } from "react";
import type { CardsFrame } from "../../shared/ipc";
import { useAxe } from "../api";
import { useOverlayCovers } from "../native-occlusion";
import { watchWindow } from "../telemetry";

/** Room in the view for the shadow (--shadow-pill, --shadow-docked). Above the cards it ends at the chrome strip, which stays the window's to drag. */
const ROOM = { cards: 12, top: 16, side: 32, bottom: 44 };

type OwnWindow = Window & typeof globalThis;

/** Opens the view's window with this page's styles and theme; calls `ready` once they are loaded. */
function openView(frame: CardsFrame, ready: (win: OwnWindow) => void): () => void {
  const win = window.open("about:blank", frame) as OwnWindow | null;
  if (!win) return () => {};
  const root = win.document.documentElement;
  const theme = () => {
    for (const name of root.getAttributeNames()) if (!document.documentElement.hasAttribute(name)) root.removeAttribute(name);
    for (const a of document.documentElement.attributes) root.setAttribute(a.name, a.value);
    for (const el of [root, win.document.body]) el.style.setProperty("background", "transparent", "important");
  };
  theme();
  win.document.body.style.margin = "0";
  const themed = new MutationObserver(theme);
  themed.observe(document.documentElement, { attributes: true });
  const loads = [...document.querySelectorAll<HTMLElement>('style, link[rel="stylesheet"]')].map((el) => {
    const copy = win.document.importNode(el, true);
    const link = el instanceof HTMLLinkElement;
    if (link) (copy as HTMLLinkElement).href = el.href;
    const loaded = link ? new Promise((done) => (copy.onload = copy.onerror = done)) : null;
    win.document.head.append(copy);
    return loaded;
  });
  let live = true;
  void Promise.all(loads).then(() => live && ready(win));
  return () => {
    live = false;
    themed.disconnect();
    win.close();
  };
}

/** Panes of this window, for what may have to lie above them. */
export type PanesState = {
  /** A native pane is on the canvas, in any tab. */
  hasPanes: boolean;
  /** Nothing hides them: no dialog, menu or full chat over the canvas. */
  panesShown: boolean;
};

/**
 * Keeps `box` (made once, by `makeBox`) in `home`, or above the panes at
 * `slot`, whose place and width it takes. `at` changes when `slot` moves.
 * Returns whether a menu or popover covers it.
 */
export function useAbovePanes({ frame, filled, hasPanes, panesShown, home, slot, box, at = "", onHeight }: PanesState & {
  frame: CardsFrame;
  filled: boolean;
  home: RefObject<HTMLElement | null>;
  slot: RefObject<HTMLElement | null>;
  box: HTMLDivElement;
  at?: string;
  /** What is in `box` has a new height, in the page or above the panes. Stable. */
  onHeight?: (height: number) => void;
}): boolean {
  const api = useAxe();
  const [win, setWin] = useState<OwnWindow | null>(null);

  const [area] = useState(() => () => {
    const r = slot.current!.getBoundingClientRect();
    return { left: r.left, right: r.right, top: r.top, bottom: r.top + box.offsetHeight };
  });
  // A menu or popover over it, also one over the chat only.
  const covered = useOverlayCovers(filled, area);

  const wanted = filled && hasPanes && !!api.cardsPlace;
  useEffect(() => {
    if (!wanted) return;
    let unwatch = () => {};
    const close = openView(frame, (w) => {
      unwatch = watchWindow(api, w, { freezes: false });
      setWin(w);
    });
    return () => {
      unwatch();
      setWin(null);
      close();
    };
  }, [api, frame, wanted]);

  const above = wanted && panesShown && !covered ? win : null;
  useLayoutEffect(() => {
    const page = home.current!;
    if (!above) {
      page.append(box);
      return;
    }
    above.document.body.append(box);
    return () => {
      api.cardsPlace!(frame, null);
      box.removeAttribute("style");
      page.append(box);
    };
  }, [above, api, box, frame, home]);

  useLayoutEffect(() => {
    if (!above) return;
    const place = () => {
      const r = slot.current!.getBoundingClientRect();
      const x = Math.max(0, Math.floor(r.left - ROOM.side));
      const y = Math.max(0, Math.floor(r.top - (frame === "axe-cards" ? ROOM.cards : ROOM.top)));
      Object.assign(box.style, { boxSizing: "content-box", width: `${r.width}px`, padding: `${r.top - y}px 0 ${ROOM.bottom}px ${r.left - x}px` });
      const width = Math.min(window.innerWidth, Math.ceil(r.right + ROOM.side)) - x;
      api.cardsPlace!(frame, { x, y, width, height: Math.ceil(box.getBoundingClientRect().height) });
    };
    place();
    const ro = new above.ResizeObserver(place);
    ro.observe(box);
    window.addEventListener("resize", place);
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", place);
    };
  }, [above, api, at, box, frame, slot]);

  useLayoutEffect(() => {
    const inner = box.firstElementChild as HTMLElement | null;
    if (!onHeight || !filled || !inner) return;
    const measure = () => {
      if (inner.offsetHeight) onHeight(inner.offsetHeight);
    };
    measure();
    // Of the window it is in: another one's never fires.
    const Observer = (above ?? window).ResizeObserver;
    if (!Observer) return;
    const ro = new Observer(measure);
    ro.observe(inner);
    return () => ro.disconnect();
  }, [above, box, filled, onHeight]);

  return covered;
}

export function makeBox(className: string): HTMLDivElement {
  const el = document.createElement("div");
  el.className = className;
  return el;
}
