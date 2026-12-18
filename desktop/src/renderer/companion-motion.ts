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
 * The chat face keeps the size of the last form that showed it, so it
 * fades out whole while the companion shrinks to the Pill. Under reduced
 * motion the transitions are 0 ms and nothing is animated.
 */
import { useLayoutEffect, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import { companionRect, flipFrom, RADIUS, type Rect } from "./companion-geometry";
import { reducedMotion } from "./components/dot-canvas";
import type { Form } from "./hud-store";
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
  el.style.setProperty("--x", `${r.x}px`);
  el.style.setProperty("--y", `${r.y}px`);
  el.style.setProperty("--w", `${r.w}px`);
  el.style.setProperty("--h", `${r.h}px`);
};
const size = (el: HTMLElement | null, r: Rect) => {
  if (!el) return;
  el.style.setProperty("--face-w", `${r.w}px`);
  el.style.setProperty("--face-h", `${r.h}px`);
};

/** A duration token in ms (`275ms`, `0.2s`). */
function ms(name: string, fallback: number) {
  const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  const n = parseFloat(v);
  if (!Number.isFinite(n)) return fallback;
  return v.endsWith("ms") ? n : v.endsWith("s") ? n * 1000 : n;
}

export type CompanionRefs = {
  frame: RefObject<HTMLDivElement | null>;
  content: RefObject<HTMLDivElement | null>;
  pill: RefObject<HTMLElement | null>;
  chat: RefObject<HTMLElement | null>;
};

export function useCompanionLayout(refs: CompanionRefs, form: Form, side: CompanionSide, width: number) {
  const win = useWindowSize();
  // The form the chat face was last shown in: its size while the Pill shows.
  const [chatForm, setChatForm] = useState<Exclude<Form, "pill">>(form === "pill" ? "focus" : form);
  if (form !== "pill" && form !== chatForm) setChatForm(form);
  const shown = form === "pill" ? chatForm : form;
  const anim = useRef<Animation | null>(null);
  const last = useRef<string | null>(null);

  useLayoutEffect(() => {
    const target = companionRect(win, form, side, width);
    const frame = refs.frame.current;
    const content = refs.content.current;
    size(refs.pill.current, companionRect(win, "pill", side, width));
    size(refs.chat.current, companionRect(win, shown, side, width));
    const key = `${form} ${side}`;
    const moved = last.current !== null && last.current !== key;
    last.current = key;
    place(frame, target);
    place(content, target);
    if (!moved || !frame || !content || typeof content.animate !== "function" || reducedMotion()) return;
    // Where the frame is now: its old rect, or mid-glide.
    const b = frame.getBoundingClientRect();
    const parsedRadius = parseFloat(getComputedStyle(frame).borderTopLeftRadius);
    const radius = Number.isFinite(parsedRadius) ? parsedRadius : RADIUS[form];
    const start = flipFrom({ x: b.left, y: b.top, w: b.width, h: b.height }, target, radius);
    anim.current?.cancel();
    anim.current = content.animate(
      [start, { transform: "translate(0px, 0px)", clipPath: `inset(0px 0px 0px 0px round ${RADIUS[form]}px)` }],
      { duration: ms("--companion-duration", 275), easing: getComputedStyle(document.documentElement).getPropertyValue("--companion-ease").trim() || "ease" },
    );
    const a = anim.current;
    a.onfinish = () => {
      if (anim.current === a) anim.current = null;
    };
  }, [refs, win, form, side, width, shown]);
}
