"use client";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { cx } from "./cx";
import styles from "./select.module.css";
export type Option = { value: string; label: string };
export const choices = (values: string[]) =>
  values.map((value) => ({ value, label: value }));
/** A multi-select's value (comma-joined in the URL) as its parts. */
export const splitValue = (value: string | null | undefined) =>
  (value || "").split(",").filter(Boolean);
// Styled listbox select. A combobox button opens an
// opaque menu. Keys: ArrowDown/ArrowUp open on the next/previous option and
// move; Home/End; Enter/Space commit; Escape/Tab close; typing jumps by prefix.
// Focus stays on the trigger (aria-activedescendant). `data-value` exposes the
// committed value for tests and styling.
// `multiple` (owner #8781): options toggle and the menu stays open; the value
// is the chosen values comma-joined, "" for none, and an option whose value is
// "" ("All ...") clears the choice. The trigger shows the first choice and
// "+N" for the rest.
// Opening never moves the page (owner #7885): the menu opens toward the side
// that fits inside its clipping panes (`placeMenu`), and the active option
// scrolls the menu only, never a pane.
export function Select({
  label,
  ariaLabel,
  value,
  options,
  onChange,
  className,
  multiple,
  disabled = false,
}: {
  label?: string;
  ariaLabel?: string;
  value: string;
  options: Option[];
  onChange: (value: string) => void;
  className?: string;
  multiple?: boolean;
  disabled?: boolean;
}) {
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const prefix = useRef("");
  const lastKey = useRef(0);
  const chosen = multiple ? splitValue(value) : [value];
  const picked = options.map((o) =>
    multiple && o.value ? chosen.includes(o.value) : o.value === value,
  );
  const current = Math.max(
    0,
    options.findIndex((o) => o.value === (multiple ? chosen[0] || "" : value)),
  );
  useEffect(() => {
    if (!open) return;
    const dismiss = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", dismiss);
    return () => document.removeEventListener("pointerdown", dismiss);
  }, [open]);
  useLayoutEffect(() => {
    if (open && root.current && menu.current)
      placeMenu(root.current, menu.current);
  }, [open]);
  useEffect(() => {
    const option = open && document.getElementById(`${id}-${active}`);
    const list = menu.current;
    if (!option || !list) return;
    const top = option.offsetTop;
    const bottom = top + option.offsetHeight;
    if (top < list.scrollTop) list.scrollTop = top;
    else if (bottom > list.scrollTop + list.clientHeight)
      list.scrollTop = bottom - list.clientHeight;
  }, [active, open, id]);
  const reveal = (at = current) => {
    setActive(Math.min(options.length - 1, Math.max(0, at)));
    setOpen(true);
  };
  const commit = (i: number) => {
    const o = options[i];
    if (multiple && o?.value) {
      // Toggle; the menu stays open.
      onChange(
        (chosen.includes(o.value)
          ? chosen.filter((v) => v !== o.value)
          : [...chosen, o.value]
        ).join(","),
      );
    } else {
      setOpen(false);
      if (o && o.value !== value) onChange(o.value);
    }
  };
  const selected = options[current];
  const shown =
    multiple && chosen.length > 1
      ? `${selected?.label ?? chosen[0]} +${chosen.length - 1}`
      : (selected?.label ?? value);
  const shownTitle = multiple
    ? chosen.map((v) => options.find((o) => o.value === v)?.label ?? v).join(", ") || selected?.label
    : selected?.label;
  return (
    <div
      ref={root}
      data-select=""
      className={cx(styles.field, className)}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) setOpen(false);
      }}
    >
      {label && (
        <span id={`${id}-label`} data-caption="" className={styles.caption}>
          {label}
        </span>
      )}
      <button
        type="button"
        role="combobox"
        className={styles.trigger}
        disabled={disabled}
        aria-label={ariaLabel}
        aria-labelledby={ariaLabel ? undefined : `${id}-label`}
        aria-expanded={open}
        aria-controls={`${id}-list`}
        aria-haspopup="listbox"
        aria-activedescendant={open ? `${id}-${active}` : undefined}
        data-value={value}
        onClick={() => (open ? setOpen(false) : reveal())}
        onKeyDown={(e) => {
          if (e.key === "Tab") return setOpen(false);
          if (e.key === "Escape") {
            if (!open) return;
            e.preventDefault();
            e.stopPropagation();
            return setOpen(false);
          }
          const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
          if (step) {
            e.preventDefault();
            e.stopPropagation();
            return open
              ? setActive((active + step + options.length) % options.length)
              : reveal(current + step);
          }
          if (["Home", "End", "Enter", " "].includes(e.key)) {
            e.preventDefault();
            e.stopPropagation();
            if (!open) return reveal();
            if (e.key === "Home") return setActive(0);
            if (e.key === "End") return setActive(options.length - 1);
            return commit(active);
          }
          if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
            e.stopPropagation();
            prefix.current =
              Date.now() - lastKey.current > 700 ? e.key : prefix.current + e.key;
            lastKey.current = Date.now();
            const found = options.findIndex((o) =>
              o.label.toLowerCase().startsWith(prefix.current.toLowerCase()),
            );
            if (found >= 0) reveal(found);
          }
        }}
      >
        <span className={styles.value} title={shownTitle}>
          {shown}
        </span>
        <svg aria-hidden="true" viewBox="0 0 16 16" className={styles.chevron}>
          <path d="M4 6l4 4 4-4" />
        </svg>
      </button>
      {open && !disabled && (
        <div
          ref={menu}
          id={`${id}-list`}
          role="listbox"
          className={styles.menu}
          aria-label={ariaLabel}
          aria-labelledby={ariaLabel ? undefined : `${id}-label`}
          aria-multiselectable={multiple || undefined}
        >
          {options.map((o, i) => (
            <div
              key={o.value}
              id={`${id}-${i}`}
              role="option"
              aria-selected={picked[i]}
              data-value={o.value}
              data-active={active === i}
              className={styles.option}
              onPointerMove={() => setActive(i)}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => commit(i)}
            >
              <span>{o.label}</span>
              <svg aria-hidden="true" viewBox="0 0 16 16" className={styles.check}>
                {picked[i] && <path d="M3 8.5l3 3 7-7" />}
              </svg>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// The area the menu can show in without widening a scroll container: the
// viewport cut by every ancestor that clips or scrolls.
function clipBox(el: HTMLElement) {
  let box = { left: 0, top: 0, right: innerWidth, bottom: innerHeight };
  for (let p = el.parentElement; p; p = p.parentElement) {
    const style = getComputedStyle(p);
    if (style.overflowX === "visible" && style.overflowY === "visible")
      continue;
    const r = p.getBoundingClientRect();
    box = {
      left: Math.max(box.left, r.left + p.clientLeft),
      top: Math.max(box.top, r.top + p.clientTop),
      right: Math.min(box.right, r.left + p.clientLeft + p.clientWidth),
      bottom: Math.min(box.bottom, r.top + p.clientTop + p.clientHeight),
    };
  }
  return box;
}
// Opens the menu toward the side with room: below and start-aligned by
// default, end-aligned when that overflows less on the right, above when
// there is more room there, and no taller than that room. An overflowing menu would grow its pane's
// scroll area, so the pane would scroll or gain a scrollbar and shift.
function placeMenu(field: HTMLElement, menu: HTMLElement) {
  const box = clipBox(field);
  const trigger = (field.querySelector('[role="combobox"]') ?? field)
    .getBoundingClientRect();
  const f = field.getBoundingClientRect();
  // Offsets, not rects: the open animation transforms the menu.
  const gap = menu.offsetTop - field.offsetHeight;
  const m = { width: menu.offsetWidth, height: menu.offsetHeight };
  const overRight = trigger.left + m.width - box.right;
  const overLeft = box.left - (trigger.right - m.width);
  if (overRight > 0 && overLeft < overRight) menu.dataset.align = "end";
  const below = box.bottom - trigger.bottom - gap;
  const above = trigger.top - box.top - gap;
  const up = m.height > below && above > below;
  if (up) {
    menu.style.top = "auto";
    menu.style.bottom = `${f.bottom - trigger.top + gap}px`;
  }
  // Neither side fits: the menu scrolls within the larger one.
  const room = Math.max(up ? above : below, trigger.height * 3);
  if (m.height > room) menu.style.maxHeight = `${room}px`;
}
