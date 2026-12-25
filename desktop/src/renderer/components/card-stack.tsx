/**
 * The cards at the top center of the window: a required update, the
 * notifications offer, a crash report, and under them the last remote
 * control change. They lie over the canvas and the chat.
 *
 * Native panes (web pages, store widgets) paint over this page, and a card
 * can stay up for long, so the panes are not hidden for it: while one is on
 * the canvas the cards move into a native view of their own above them
 * (main/cards-view.ts). It is a window this one opens, so the same nodes
 * move there with their state and React handlers. Under a dialog or menu
 * they are back in the page.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { CARDS_FRAME } from "../../shared/ipc";
import { useAxe } from "../api";
import { useOverlayCovers } from "../native-occlusion";
import { watchWindow } from "../telemetry";
import styles from "./activation-banner.module.css";

/** Room in the view for the cards' shadow (--shadow-pill). Above it ends at the chrome strip, which stays the window's to drag. */
const ROOM = { top: 12, side: 32, bottom: 44 };

type CardsWindow = Window & typeof globalThis;

/** Opens the cards' window with this page's styles and theme; calls `ready` once they are loaded. */
function openCards(ready: (win: CardsWindow) => void): () => void {
  const win = window.open("about:blank", CARDS_FRAME) as CardsWindow | null;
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

export function CardStack({ children, below, hasPanes, panesShown }: {
  /** The cards. */
  children: React.ReactNode;
  /** Shown under them; alone it stays in the page. */
  below?: React.ReactNode;
  /** A native pane is on the canvas, in any tab. */
  hasPanes: boolean;
  /** Nothing hides them: no dialog, menu or full chat over the canvas. */
  panesShown: boolean;
}) {
  const api = useAxe();
  const home = useRef<HTMLDivElement>(null);
  const slot = useRef<HTMLDivElement>(null);
  const cards = useRef<HTMLDivElement>(null);
  // One element for good: it moves between the two documents.
  const [box] = useState(() => {
    const el = document.createElement("div");
    el.className = styles.box;
    return el;
  });
  const [filled, setFilled] = useState(false);
  const [win, setWin] = useState<CardsWindow | null>(null);

  useLayoutEffect(() => {
    const check = () => setFilled(cards.current!.childElementCount > 0);
    check();
    const mo = new MutationObserver(check);
    mo.observe(cards.current!, { childList: true });
    return () => mo.disconnect();
  }, []);

  // A menu or popover over the cards, also one over the chat only.
  const covered = useOverlayCovers(filled, useCallback(() => {
    const at = slot.current!.getBoundingClientRect();
    return { left: at.left, right: at.right, top: at.top, bottom: at.top + box.offsetHeight };
  }, [box]));

  const wanted = filled && hasPanes && !!api.cardsPlace;
  useEffect(() => {
    if (!wanted) return;
    let unwatch = () => {};
    const close = openCards((w) => {
      unwatch = watchWindow(api, w, { freezes: false });
      setWin(w);
    });
    return () => {
      unwatch();
      setWin(null);
      close();
    };
  }, [api, wanted]);

  const above = wanted && panesShown && !covered ? win : null;
  useLayoutEffect(() => {
    const page = home.current!;
    if (!above) {
      page.append(box);
      return;
    }
    const place = () => {
      const at = slot.current!.getBoundingClientRect();
      const x = Math.max(0, Math.floor(at.left - ROOM.side));
      const y = Math.floor(at.top - ROOM.top);
      Object.assign(box.style, { boxSizing: "content-box", width: `${at.width}px`, padding: `${at.top - y}px 0 ${ROOM.bottom}px ${at.left - x}px` });
      const width = Math.min(window.innerWidth, Math.ceil(at.right + ROOM.side)) - x;
      api.cardsPlace!({ x, y, width, height: Math.ceil(box.getBoundingClientRect().height) });
    };
    above.document.body.append(box);
    place();
    const ro = new above.ResizeObserver(place);
    ro.observe(box);
    window.addEventListener("resize", place);
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", place);
      api.cardsPlace!(null);
      box.removeAttribute("style");
      page.append(box);
    };
  }, [above, api, box]);

  return (
    <div ref={home} className={styles.stack} data-under={covered || undefined}>
      <div ref={slot} className={styles.slot} />
      {createPortal(
        <>
          <div ref={cards} className={styles.cards}>
            {children}
          </div>
          {below}
        </>,
        box,
      )}
    </div>
  );
}
