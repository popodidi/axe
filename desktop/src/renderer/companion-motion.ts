/**
 * The companion's place and motion (FLIP). The companion is two layers:
 *
 * - the frame, an empty box with the surface, edge, radius and shadow: its
 *   rect and radius glide on the layout clock (CSS transitions; a new form
 *   mid-glide reverses from where it is);
 * - the content (the Pill face and the chat face) laid out at once at the
 *   new rect, then moved there with a transform and a clip from where the
 *   frame is now (`flipFrom`), so the chat never reflows per frame.
 *
 * The chat face keeps the size and layout of the last form that showed it
 * (`shown`, returned), so hiding from Full glides the whole Full surface
 * out (rail, split thread) instead of re-laying it out as hidden first,
 * on the enter's curve played backwards (`--companion-exit-ease`).
 * Under reduced motion the transitions are 0 ms and nothing is animated.
 */
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import { companionRect, flipFrom, RADIUS, type Rect } from "./companion-geometry";
import { reducedMotion } from "./components/dot-canvas";
import type { Form, HudStore } from "./hud-store";
import type { CompanionSide } from "../shared/profiles";

const subscribe = (cb: () => void) => {
  addEventListener("resize", cb);
  return () => removeEventListener("resize", cb);
};
let cached = { w: 0, h: 0 };
const snapshot = () => {
  if (cached.w !== innerWidth || cached.h !== innerHeight) cached = { w: innerWidth, h: innerHeight };
  return cached;
};

/** The window's inner size, following resizes. */
export function useWindowSize() {
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

const place = (el: HTMLElement | null, r: Rect) => {
  if (!el) return;
  el.style.left = `${r.x}px`;
  el.style.top = `${r.y}px`;
  el.style.width = `${r.w}px`;
  el.style.height = `${r.h}px`;
};
const size = (el: HTMLElement | null, r: Rect) => {
  if (!el) return;
  el.style.width = `${r.w}px`;
  el.style.height = `${r.h}px`;
};

/** A duration token in ms (`275ms`, `0.2s`). */
function ms(name: string, fallback: number) {
  const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  const n = parseFloat(v);
  if (!Number.isFinite(n)) return fallback;
  return v.endsWith("ms") ? n : v.endsWith("s") ? n * 1000 : n;
}

const token = (name: string) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

export type CompanionRefs = {
  frame: RefObject<HTMLDivElement | null>;
  content: RefObject<HTMLDivElement | null>;
  chat: RefObject<HTMLElement | null>;
  resizer?: RefObject<HTMLDivElement | null>;
};

export function useCompanionLayout(refs: CompanionRefs, form: Form, side: CompanionSide, store: HudStore): Exclude<Form, "hidden"> {
  const win = useWindowSize();
  // The form the chat face was last shown in: keeps its size while hidden so
  // hide/open glides smoothly without reflowing the conversation.
  const [chatForm, setChatForm] = useState<Exclude<Form, "hidden">>(form === "hidden" ? "side" : form);
  if (form !== "hidden" && form !== chatForm) setChatForm(form);
  const shown = form === "hidden" ? chatForm : form;
  const anim = useRef<Animation | null>(null);
  const last = useRef<string | null>(null);

  useLayoutEffect(() => {
    const applyWidth = (w: number, allowFlip: boolean) => {
      const target = companionRect(win, form, side, w);
      const frame = refs.frame.current;
      const content = refs.content.current;
      size(refs.chat.current, companionRect(win, shown, side, w));
      refs.resizer?.current?.setAttribute("aria-valuenow", String(w));
      const key = `${form} ${side}`;
      const moved = allowFlip && last.current !== null && last.current !== key;
      last.current = key;
      if (!moved || !frame || !content || typeof content.animate !== "function" || reducedMotion()) {
        anim.current?.cancel();
        anim.current = null;
        place(frame, target);
        place(content, target);
        return;
      }
      // Where the frame is now: its old rect, or mid-glide when interrupted.
      const b = frame.getBoundingClientRect();
      const parsedRadius = parseFloat(getComputedStyle(frame).borderTopLeftRadius);
      const radius = Number.isFinite(parsedRadius) ? parsedRadius : RADIUS[form];
      place(frame, target);
      place(content, target);
      // Hiding from Full: the Full face shrinks into the off-edge box as it leaves
      // (the show grows out of it), so its clip starts outside that box.
      const exit = form === "hidden" && shown === "full";
      const start = flipFrom({ x: b.left, y: b.top, w: b.width, h: b.height }, target, radius, { overflow: exit });
      anim.current?.cancel();
      anim.current = content.animate(
        [start, { transform: "translate(0px, 0px)", clipPath: `inset(0px 0px 0px 0px round ${RADIUS[form]}px)` }],
        { duration: ms("--companion-duration", 275), easing: token(exit ? "--companion-exit-ease" : "--companion-ease") || "ease" },
      );
      const a = anim.current;
      a.onfinish = () => {
        if (anim.current === a) anim.current = null;
      };
    };

    let lastWidth = store.getState().width;
    applyWidth(lastWidth, true);
    return store.subscribe((state) => {
      if (state.width !== lastWidth) {
        lastWidth = state.width;
        applyWidth(state.width, false);
      }
    });
  }, [refs, win, form, side, store, shown]);
  return shown;
}

/**
 * True while the companion glides out of Full after a hide (one
 * `--companion-duration`): native canvas panes stay occluded until then, or
 * they would draw over the exiting chat. Any other form change ends it.
 */
export function useFullExit(form: Form): boolean {
  const prev = useRef(form);
  const [exiting, setExiting] = useState(false);
  useEffect(() => {
    const from = prev.current;
    prev.current = form;
    const glide = from === "full" && form === "hidden" ? ms("--companion-duration", 275) : 0;
    if (glide <= 0 || reducedMotion()) {
      setExiting(false);
      return;
    }
    setExiting(true);
    const t = setTimeout(() => setExiting(false), glide);
    return () => clearTimeout(t);
  }, [form]);
  return exiting;
}
