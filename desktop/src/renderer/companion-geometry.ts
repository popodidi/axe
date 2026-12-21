/**
 * Shell geometry: the workspace rect and the companion's rect in each form,
 * in window pixels. The docked side form sits beside the workspace and the
 * workspace yields; hidden leaves full workspace width with zero gutter; full
 * fills the padded inset area with rounded corners. Values mirror
 * desktop-tokens.css (`--titlebar-height`, `--frame`, `--companion-radius-*`).
 */
import type { CompanionSide } from "../shared/profiles";
import type { Form } from "./hud-store";

export type Rect = { x: number; y: number; w: number; h: number };

/** The chrome strip's height (`--titlebar-height`). */
export const CHROME = 40;
/** The frame around the workspace, and the gap beside a docked companion (`--frame`). */
export const FRAME = 8;
/** Minimum margin kept by the centered search palette from window edges. */
const EDGE = 24;

/** Each form's corner radius (`--companion-radius-*`). */
export const RADIUS: Record<Form, number> = { hidden: 16, full: 16, side: 16 };

/** The workspace's left and right insets from the window's edges. */
export function workspaceInsets(form: Form, side: CompanionSide, width: number) {
  const yield_ = form === "side" ? width + FRAME : 0;
  return { left: FRAME + (side === "left" ? yield_ : 0), right: FRAME + (side === "right" ? yield_ : 0) };
}

export function workspaceRect(win: { w: number; h: number }, form: Form, side: CompanionSide, width: number): Rect {
  const i = workspaceInsets(form, side, width);
  return { x: i.left, y: CHROME, w: Math.max(0, win.w - i.left - i.right), h: Math.max(0, win.h - CHROME - FRAME) };
}

/** The companion's rect in `form` (off-edge beside `side` when `hidden` for smooth slide hide/open). */
export function companionRect(win: { w: number; h: number }, form: Form, side: CompanionSide, width: number): Rect {
  const h = Math.max(0, win.h - CHROME - FRAME);
  if (form === "side") return { x: side === "left" ? FRAME : win.w - FRAME - width, y: CHROME, w: width, h };
  if (form === "full") return { x: FRAME, y: CHROME, w: Math.max(0, win.w - 2 * FRAME), h };
  return { x: side === "left" ? -width - FRAME : win.w + FRAME, y: CHROME, w: width, h };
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
export function flipFrom(from: Rect, to: Rect, radius: number, opts?: { overflow?: boolean }) {
  const dx = from.x + from.w / 2 - (to.x + to.w / 2);
  const dy = from.y + from.h - (to.y + to.h);
  // `from` in the content's own (untransformed) box.
  const x = from.x - dx - to.x;
  const y = from.y - dy - to.y;
  // Clamped to the box unless `overflow`: then a `from` larger than `to`
  // shows the face overflowing the box (negative insets), as on Full's exit.
  const c = (n: number) => (opts?.overflow ? n : Math.max(0, n));
  const top = c(y);
  const left = c(x);
  const right = c(to.w - (x + from.w));
  const bottom = c(to.h - (y + from.h));
  const r = (n: number) => Math.round(n * 100) / 100;
  return {
    transform: `translate(${r(dx)}px, ${r(dy)}px)`,
    clipPath: `inset(${r(top)}px ${r(right)}px ${r(bottom)}px ${r(left)}px round ${radius}px)`,
  };
}
