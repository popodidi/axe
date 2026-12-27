/**
 * What a bot points at (`ui.highlight`): a ring around one control and a
 * short caption beside it, for some seconds or until the owner uses the
 * control. It takes no clicks and moves nothing.
 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useHud, useHudStore } from "../hud-store";
import { beside, findTarget, putAt, useTargetBox } from "../rc-targets";
import { makeBox, useAbovePanes, type PanesState } from "./above-panes";
import styles from "./rc-point.module.css";

/** Between the control and the ring; the canvas and the chat have the window's gutter there. */
const OUT = 4;
/** `--radius-md`. */
const MIN_RADIUS = 12;
const CAPTION_WIDTH = 260;
/** Two lines (`--rc-caption-height`). */
const CAPTION_HEIGHT = 56;

export function RcPointer({ stopped, ...panes }: PanesState & {
  /** The owner took over, or turned Remote control off: no bot points any more. */
  stopped: boolean;
}) {
  const store = useHudStore();
  const pointer = useHud((s) => s.pointer);
  const target = useTargetBox(pointer?.at ?? null);
  const at = pointer?.at ?? "";
  const home = useRef<HTMLDivElement>(null);
  const slot = useRef<HTMLDivElement>(null);
  const ring = useRef<HTMLDivElement>(null);
  const [box] = useState(() => makeBox(styles.box));

  useEffect(() => {
    if (!pointer) return;
    const end = () => store.getState().pointer === pointer && store.getState().pointAt(null);
    if (stopped && !pointer.own) return void end();
    const t = setTimeout(end, pointer.seconds * 1000);
    const press = (e: Event) => {
      if (findTarget(pointer.at)?.el.contains(e.target as Node)) end();
    };
    addEventListener("pointerdown", press, true);
    addEventListener("keydown", press, true);
    return () => {
      clearTimeout(t);
      removeEventListener("pointerdown", press, true);
      removeEventListener("keydown", press, true);
    };
  }, [pointer, stopped, store]);

  const caption = pointer && target ? pointer.caption : null;
  // Its words decide the height: two lines at most fit most captions.
  const size = { width: CAPTION_WIDTH, height: CAPTION_HEIGHT };
  const inside = target && { left: (target.left + target.right - size.width) / 2, top: target.bottom - size.height - 24 };
  const { left, top } = (target && (beside(target, size) ?? inside)) || { left: 0, top: 0 };
  useLayoutEffect(() => {
    putAt(home.current, { left, top, width: CAPTION_WIDTH });
    if (!target) return;
    const [x, y] = [Math.max(2, target.left - OUT), Math.max(2, target.top - OUT)];
    putAt(ring.current, { left: x, top: y, width: Math.min(innerWidth - 2, target.right + OUT) - x, height: Math.min(innerHeight - 2, target.bottom + OUT) - y });
    // The control's own shape, a step out.
    const el = findTarget(at)?.el;
    const radius = el ? parseFloat(getComputedStyle(el).borderTopLeftRadius) : 0;
    ring.current?.style.setProperty("border-radius", `${Math.max(MIN_RADIUS, (radius || 0) + OUT)}px`);
  }, [left, top, target, at]);
  useAbovePanes({ frame: "axe-point", filled: !!caption, ...panes, home, slot, box, at: `${left},${top}` });
  const above = !!target && top < target.top;

  return (
    <>
      {pointer && target && (
        <div
          ref={ring}
          className={styles.ring}
          data-testid="rc-highlight"
          aria-hidden="true"
        />
      )}
      <div ref={home} className={styles.layer}>
        <div ref={slot} className={styles.slot} />
        {createPortal(
          caption ? (
            <div className={styles.captionRow} data-above={above || undefined}>
              <p className={styles.caption} role="status" data-testid="rc-highlight-caption">
                {caption}
              </p>
            </div>
          ) : null,
          box,
        )}
      </div>
    </>
  );
}
