"use client";
// The one table of contents shared by Web Portal (/d doc page, rendered run
// prompts) and Axe Desktop (axe.doc preset): a compact numbered list of a
// body's headings with the section in view highlighted.
// `TocRail` is the sticky side list (collapsing to a dense mini-outline tick
// strip with dock magnification); `TocFold` is the "Contents" disclosure for
// narrow space.
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type FocusEvent,
  type MouseEvent,
  type PointerEvent,
  type RefObject,
} from "react";
import { activeHeading, TOC_LEVELS, type TocEntry, type TocHeading } from "../lib/doc-toc";
import { dockFocus, dockLayout } from "../lib/toc-dock";
import { useTocPinned } from "../lib/toc-pin";
import { cx } from "./cx";
import { motionMs } from "./slide-pane";
import styles from "./toc.module.css";

function scrollBehavior(): ScrollBehavior {
  if (typeof window === "undefined") return "instant";
  return matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth";
}

type TocProps = {
  entries: TocEntry[];
  active: string;
  onJump?: (id: string) => void;
};

function TocList({ entries, active, onJump, follow = false }: TocProps & { follow?: boolean }) {
  const list = useRef<HTMLOListElement>(null);
  useLayoutEffect(() => {
    const ol = list.current;
    const rail = follow ? ol?.closest<HTMLElement>(`.${styles.rail}`) : null;
    const a = ol?.querySelector<HTMLElement>("a[aria-current]");
    if (!rail || !a || rail.scrollHeight <= rail.clientHeight) return;
    const [r, l] = [rail.getBoundingClientRect(), a.getBoundingClientRect()];
    if (l.top < r.top) rail.scrollTop -= r.top - l.top;
    else if (l.bottom > r.bottom) rail.scrollTop += l.bottom - r.bottom;
  }, [active, follow]);
  const click = (e: MouseEvent<HTMLAnchorElement>, id: string) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.button) return;
    if (onJump) {
      e.preventDefault();
      onJump(id);
      return;
    }
    const heading = document.getElementById(id);
    if (!heading) return;
    e.preventDefault();
    const a = e.currentTarget;
    if (location.hash !== a.hash) history.pushState(history.state, "", a.href);
    heading.scrollIntoView({ behavior: scrollBehavior(), block: "start" });
  };
  return (
    <nav aria-label="Contents">
      <ol ref={list} className={styles.list}>
        {entries.map((h) => (
          <li key={h.id}>
            <a
              href={`#${encodeURIComponent(h.id)}`}
              data-depth={h.depth}
              title={h.text}
              className={cx(h.id === active && styles.active)}
              aria-current={h.id === active ? "location" : undefined}
              onClick={(e) => click(e, h.id)}
            >
              <span className={styles.tick} aria-hidden="true" />
              {h.number && (
                <span className={styles.number} aria-hidden="true">
                  {h.depth ? h.number : `${h.number}.`}
                </span>
              )}
              <span className={styles.text}>{h.text}</span>
            </a>
          </li>
        ))}
      </ol>
    </nav>
  );
}

function useDock(rail: RefObject<HTMLDivElement | null>, on: boolean) {
  const dock = useRef({ y: 0, u: 0, h: 0, target: 0, frame: 0, last: 0, hovered: -1 });
  const clear = () => {
    const s = dock.current;
    cancelAnimationFrame(s.frame);
    Object.assign(s, { h: 0, target: 0, frame: 0, last: 0, hovered: -1 });
    const ol = rail.current?.querySelector("ol");
    ol?.querySelectorAll("li").forEach((li) => {
      for (const p of ["--dock-size", "--dock-zoom"]) li.style.removeProperty(p);
    });
    ol?.querySelector("[data-dock]")?.removeAttribute("data-dock");
    const label = peekOf(rail.current);
    if (label?.matches(":popover-open")) label.hidePopover();
  };
  const step = (now: number) => {
    const s = dock.current;
    s.frame = 0;
    const ol = rail.current?.querySelector("ol");
    if (!ol) return;
    const pitch = parseFloat(getComputedStyle(ol).getPropertyValue("--toc-pitch")) || 6;
    const tau = motionMs("--duration-feedback") / 3;
    const dt = s.last ? now - s.last : 16;
    s.last = now;
    s.h = tau ? s.h + (s.target - s.h) * (1 - Math.exp(-dt / tau)) : 0;
    if (Math.abs(s.target - s.h) < 0.005) s.h = tau ? s.target : 0;
    const items = ol.querySelectorAll("li");
    const o = ol.getBoundingClientRect();
    if (s.target) s.u = dockFocus((s.y - o.top) / pitch, s.h);
    const { rows } = dockLayout(items.length, s.u, s.h);
    if (!s.target && !s.h) return clear();
    items.forEach((li, i) => {
      const row = rows[i];
      if (!row) return;
      li.style.setProperty("--dock-size", `${row.size * pitch}px`);
      li.style.setProperty("--dock-zoom", row.zoom.toFixed(3));
    });
    const hovered = s.target ? Math.min(items.length - 1, Math.max(0, Math.floor(s.u))) : -1;
    if (hovered !== s.hovered) {
      ol.querySelector("[data-dock]")?.removeAttribute("data-dock");
      items[hovered]?.querySelector("a")?.setAttribute("data-dock", "");
      s.hovered = hovered;
    }
    const label = peekOf(rail.current);
    const hoveredItem = hovered >= 0 ? items[hovered] : undefined;
    const hoveredRow = hovered >= 0 ? rows[hovered] : undefined;
    if (label && hoveredItem && hoveredRow) {
      const a = hoveredItem.querySelector("a");
      if (a) {
        label.textContent = [styles.number, styles.text]
          .map((c) => a.querySelector(`.${c}`)?.textContent)
          .filter(Boolean)
          .join(" ");
        label.style.left = `${o.right}px`;
        label.style.top = `${o.top + (hoveredRow.top + hoveredRow.size / 2) * pitch}px`;
        if (!label.matches(":popover-open")) label.showPopover();
      }
    } else if (label?.matches(":popover-open")) label.hidePopover();
    if (s.h !== s.target) s.frame = requestAnimationFrame(step);
    else s.last = 0;
  };
  const schedule = () => {
    if (!dock.current.frame) dock.current.frame = requestAnimationFrame(step);
  };
  const move = (e: PointerEvent<HTMLDivElement>) => {
    const ol = rail.current?.querySelector("ol");
    if (!on || e.pointerType !== "mouse" || !ol) return;
    const o = ol.getBoundingClientRect();
    const s = dock.current;
    s.y = e.clientY;
    s.target = s.y >= o.top && s.y < o.bottom && e.clientX < o.right ? 1 : 0;
    schedule();
  };
  const leave = () => {
    dock.current.target = 0;
    schedule();
  };
  useEffect(() => {
    if (!on) return clear();
    const scroll = () => dock.current.target && schedule();
    document.addEventListener("scroll", scroll, { capture: true, passive: true });
    return () => {
      document.removeEventListener("scroll", scroll, { capture: true });
      clear();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [on]);
  return { move, leave };
}

const peekOf = (rail: HTMLElement | null) => rail?.querySelector<HTMLElement>(`.${styles.peek}`);

export function TocRail({
  className,
  fixed = false,
  pinned: controlledPinned,
  onPinnedChange,
  ...props
}: TocProps & {
  className?: string;
  fixed?: boolean;
  pinned?: boolean;
  onPinnedChange?: (pinned: boolean) => void;
}) {
  const [uncontrolledPinned, setUncontrolledPinned] = useTocPinned();
  const pinned = controlledPinned !== undefined ? controlledPinned : uncontrolledPinned;
  const setPinned = (next: boolean) => {
    if (onPinnedChange) onPinnedChange(next);
    else setUncontrolledPinned(next);
  };
  const [focus, setFocus] = useState(false);
  const [reveal, setReveal] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const leave = useRef(0);
  useEffect(() => () => clearTimeout(leave.current), []);
  const rail = useRef<HTMLDivElement>(null);
  const shown = pinned || leaving;
  const open = !shown && focus && props.entries.length > 0;
  const dock = useDock(rail, !shown && !open);
  useEffect(() => {
    if (!open) return;
    const key = (e: globalThis.KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      setFocus(false);
    };
    document.addEventListener("keydown", key, true);
    return () => document.removeEventListener("keydown", key, true);
  }, [open]);
  if (!props.entries.length) return null;
  const focusIn = (e: FocusEvent<HTMLDivElement>) => {
    if (!e.target.matches(":focus-visible")) return;
    setFocus(true);
    if (fixed) setReveal(true);
  };
  const focusOut = (e: FocusEvent<HTMLDivElement>) => {
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setFocus(false);
  };
  const label = pinned ? "Collapse contents" : "Pin contents open";
  return (
    <div
      ref={rail}
      className={cx(styles.rail, className)}
      data-toc-rail=""
      data-fixed={fixed ? "" : undefined}
      data-pinned={shown ? "" : undefined}
      data-leaving={leaving ? "" : undefined}
      data-open={open ? "" : undefined}
      data-reveal={reveal ? "" : undefined}
      onPointerMove={dock.move}
      onPointerLeave={dock.leave}
      onFocus={focusIn}
      onBlur={focusOut}
    >
      <div className={styles.head}>
        <span className={styles.label} aria-hidden="true">
          Contents
        </span>
        <button
          type="button"
          className={styles.pin}
          aria-pressed={pinned}
          aria-label={label}
          title={label}
          onClick={() => {
            clearTimeout(leave.current);
            setPinned(!pinned);
            setFocus(false);
            setReveal(true);
            const ms = fixed && pinned ? motionMs("--duration-layout") : 0;
            setLeaving(ms > 0);
            if (ms) leave.current = window.setTimeout(() => setLeaving(false), ms);
          }}
        >
          <svg aria-hidden="true" viewBox="0 0 16 16">
            <rect x="1.5" y="2.5" width="13" height="11" rx="2" />
            <path d="M6 2.5v11" />
            {pinned && <rect x="1.5" y="2.5" width="4.5" height="11" rx="1" fill="currentColor" />}
          </svg>
        </button>
      </div>
      <TocList {...props} follow />
      <span className={styles.peek} popover="manual" aria-hidden="true" />
    </div>
  );
}

export function TocFold({ className, ...props }: TocProps & { className?: string }) {
  if (!props.entries.length) return null;
  return (
    <details className={cx(styles.fold, className)} data-toc-fold="">
      <summary>Contents</summary>
      <TocList {...props} />
    </details>
  );
}

const NONE: TocHeading[] = [];

export function useHeadings(root: { current: HTMLElement | null }, key: unknown, on = true) {
  const [headings, setHeadings] = useState<TocHeading[]>([]);
  useEffect(() => {
    const el = root.current;
    if (!on || !el) return;
    const read = () => {
      const sel = TOC_LEVELS.map((t) => `${t}[id]`).join(",");
      setHeadings(
        Array.from(el.querySelectorAll<HTMLElement>(sel)).map((e) => ({
          id: e.id,
          level: Number(e.tagName.slice(1)),
          text: e.textContent || "",
        })),
      );
    };
    read();
  }, [root, key, on]);
  return on ? headings : NONE;
}

export function useScrollSpy(
  entries: TocEntry[],
  box?: { current: HTMLElement | null },
  scope?: { current: HTMLElement | null },
) {
  const [active, setActive] = useState("");
  useEffect(() => {
    if (!entries.length) return;
    const el = box ? box.current : null;
    if (box && !el) return;
    const target: HTMLElement | Window = el || window;
    let frame = 0;
    const update = () => {
      frame = 0;
      const root = el || document.scrollingElement!;
      const top = el ? el.getBoundingClientRect().top : 0;
      const height = el ? el.clientHeight : innerHeight;
      const searchRoot = scope?.current ?? el;
      const tops = entries.map((h) => {
        const node = searchRoot
          ? Array.from(searchRoot.querySelectorAll<HTMLElement>("[id]")).find((n) => n.id === h.id)
          : document.getElementById(h.id);
        return (node?.getBoundingClientRect().top ?? Infinity) - top;
      });
      const atEnd = root.scrollTop > 0 && root.scrollTop + height >= root.scrollHeight - 2;
      const i = activeHeading(tops, height * 0.2, atEnd);
      setActive(i < 0 ? "" : (entries[i]?.id ?? ""));
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(update);
    };
    update();
    target.addEventListener("scroll", schedule, { passive: true });
    addEventListener("resize", schedule);
    return () => {
      target.removeEventListener("scroll", schedule);
      removeEventListener("resize", schedule);
      cancelAnimationFrame(frame);
    };
  }, [entries, box, scope]);
  return entries.length ? active : "";
}
