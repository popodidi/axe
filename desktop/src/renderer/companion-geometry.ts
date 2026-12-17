/**
 * Shell geometry: the workspace rect and the companion's rect in each form,
 * in window pixels. The companion knows one rect, the workspace: floating
 * forms center on it, the docked form sits beside it and the workspace
 * yields. Values mirror desktop-tokens.css (`--titlebar-height`, `--frame`,
 * `--pill-*`, `--hud-*`).
 */
import type { CompanionSide } from "../shared/profiles";
import type { Form } from "./hud-store";

export type Rect = { x: number; y: number; w: number; h: number };

/** The chrome strip's height (`--titlebar-height`). */
export const CHROME = 40;
/** The frame around the workspace, and the gap beside a docked companion (`--frame`). */
export const FRAME = 8;
/** What a floating form keeps clear of the workspace's sides (`--hud-edge`). */
const EDGE = 24;
const PILL = { w: 430, h: 48, bottom: 26 };
const CARD = { w: 688, h: 0.68, drop: 8 };
const FOCUS = { w: 1120, wf: 0.94, hf: 0.89, edge: 16 };

/** Each form's corner radius (`--companion-radius-*`). */
export const RADIUS: Record<Form, number> = { pill: 24, card: 24, focus: 22, side: 16 };

/** The workspace's left and right insets from the window's edges. */
export function workspaceInsets(form: Form, side: CompanionSide, width: number) {
  const yield_ = form === "side" ? width + FRAME : 0;
  return { left: FRAME + (side === "left" ? yield_ : 0), right: FRAME + (side === "right" ? yield_ : 0) };
}

export function workspaceRect(win: { w: number; h: number }, form: Form, side: CompanionSide, width: number): Rect {
  const i = workspaceInsets(form, side, width);
  return { x: i.left, y: CHROME, w: Math.max(0, win.w - i.left - i.right), h: Math.max(0, win.h - CHROME - FRAME) };
}

/** The companion's rect in `form`. */
export function companionRect(win: { w: number; h: number }, form: Form, side: CompanionSide, width: number): Rect {
  if (form === "side") return { x: side === "left" ? FRAME : win.w - FRAME - width, y: CHROME, w: width, h: Math.max(0, win.h - CHROME - FRAME) };
  const ws = workspaceRect(win, form, side, width);
  const fit = (w: number) => Math.max(0, Math.min(w, ws.w - 2 * EDGE));
  if (form === "pill") {
    const w = fit(PILL.w);
    return { x: ws.x + (ws.w - w) / 2, y: ws.y + ws.h - PILL.bottom - PILL.h, w, h: PILL.h };
  }
  if (form === "card") {
    const w = fit(CARD.w);
    const h = Math.round(ws.h * CARD.h);
    return { x: ws.x + (ws.w - w) / 2, y: ws.y + (ws.h - h) / 2 + CARD.drop, w, h };
  }
  const w = fit(Math.min(Math.round(ws.w * FOCUS.wf), FOCUS.w));
  const h = Math.max(0, Math.min(Math.round(ws.h * FOCUS.hf), ws.h - 2 * FOCUS.edge));
  return { x: ws.x + (ws.w - w) / 2, y: ws.y + (ws.h - h) / 2, w, h };
}

/** The global search palette: centered horizontally on the full window,
 * 16% of the window height below the chrome strip, regardless of companion
 * form, side or docked width. */
export function paletteRect(win: { w: number; h: number }, width = 600): { x: number; y: number; w: number } {
  const w = Math.max(0, Math.min(width, win.w - 2 * FRAME - 2 * EDGE));
  return { x: (win.w - w) / 2, y: CHROME + Math.round(win.h * 0.16), w };
}

/**
 * The FLIP start frame for the content layer, laid out at once at `to`:
 * the transform that puts its bottom center on `from`'s, and the clip
 * (in its own box) that shows only `from`, rounded like it. Animating both
 * to none moves the visible box from `from` to `to` without a reflow.
 */
export function flipFrom(from: Rect, to: Rect, radius: number) {
  const dx = from.x + from.w / 2 - (to.x + to.w / 2);
  const dy = from.y + from.h - (to.y + to.h);
  // `from` in the content's own (untransformed) box.
  const x = from.x - dx - to.x;
  const y = from.y - dy - to.y;
  const top = Math.max(0, y);
  const left = Math.max(0, x);
  const right = Math.max(0, to.w - (x + from.w));
  const bottom = Math.max(0, to.h - (y + from.h));
  const r = (n: number) => Math.round(n * 100) / 100;
  return {
    transform: `translate(${r(dx)}px, ${r(dy)}px)`,
    clipPath: `inset(${r(top)}px ${r(right)}px ${r(bottom)}px ${r(left)}px round ${radius}px)`,
  };
}
