/**
 * Caret-anchored, Quiet slash-command dropdown reusing the shared
 * visible-boundary collision solver from `mention-picker.tsx`.
 */
import { useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { createPortal } from "react-dom";
import {
  computePickerPlacement,
  type CaretRect,
  type PickerPlacement,
  type RectBox,
} from "./mention-picker";
import type { SlashCommandMatch } from "./slash-commands";
import styles from "./slash-command-picker.module.css";

function HighlightedCommand({ text, needle }: { text: string; needle: string }) {
  const q = needle.trim();
  if (!q) return <>{text}</>;
  const idx = text.toLowerCase().indexOf(q.toLowerCase());
  if (idx === -1) return <>{text}</>;
  return (
    <>
      {text.slice(0, idx)}
      <mark className={styles.mark}>{text.slice(idx, idx + q.length)}</mark>
      {text.slice(idx + q.length)}
    </>
  );
}

export interface SlashCommandPickerProps {
  id: string;
  open: boolean;
  caret: CaretRect | null;
  paneRect: RectBox | null;
  query: string;
  items: SlashCommandMatch[];
  activeIndex: number;
  onSelect: (match: SlashCommandMatch) => void;
  onHover: (index: number) => void;
}

export function SlashCommandPicker({
  id,
  open,
  caret,
  paneRect,
  query,
  items,
  activeIndex,
  onSelect,
  onHover,
}: SlashCommandPickerProps) {
  const popupRef = useRef<HTMLDivElement>(null);

  const pos = useMemo<PickerPlacement | null>(() => {
    if (!open || !caret || items.length === 0) return null;
    const viewport: RectBox = {
      left: 0,
      top: 0,
      right: window.innerWidth,
      bottom: window.innerHeight,
    };
    const desiredH = Math.min(248, Math.max(56, items.length * 46 + 14));
    return computePickerPlacement(caret, viewport, paneRect, desiredH);
  }, [open, caret, paneRect, items.length]);

  useLayoutEffect(() => {
    const el = popupRef.current;
    if (!open || !pos || !el) return;
    el.style.left = `${pos.left}px`;
    el.style.top = `${pos.top}px`;
    el.style.width = `${pos.width}px`;
    el.style.maxHeight = `${pos.maxHeight}px`;
  }, [open, pos]);

  useEffect(() => {
    const el = popupRef.current;
    if (!open || !pos || !el) return;
    const active = el.querySelector<HTMLElement>('[aria-selected="true"]');
    if (active && typeof active.scrollIntoView === "function") {
      active.scrollIntoView({ block: "nearest" });
    }
  }, [open, pos, activeIndex, items.length]);

  if (!open || !caret || !pos || items.length === 0) return null;

  const popup = (
    <div data-command="chat.write"
      ref={popupRef}
      id={id}
      role="listbox"
      aria-label="Slash commands"
      className={styles.popup}
      data-slash-picker="true"
      data-side={pos.side}
      // Keep focus in the composer editor when selecting with pointer.
      onMouseDown={(e) => {
        e.preventDefault();
      }}
    >
      {items.map((match, idx) => {
        const { descriptor, availability } = match;
        const active = idx === activeIndex;
        const disabled = !availability.available;
        return (
          <div data-command="chat.write"
            key={descriptor.name}
            id={`${id}-opt-${idx}`}
            role="option"
            aria-selected={active}
            aria-disabled={disabled || undefined}
            className={`${styles.row}${active ? ` ${styles.rowActive}` : ""}${disabled ? ` ${styles.rowDisabled}` : ""}`}
            data-slash-option={descriptor.name}
            // Not mouseenter: that also fires when the list opens under a still mouse.
            onMouseMove={() => onHover(idx)}
            onMouseDown={(e) => {
              e.preventDefault();
              onSelect(match);
            }}
          >
            <div className={styles.head}>
              <span className={styles.command}>
                /<HighlightedCommand text={descriptor.name} needle={query} />
              </span>
              {descriptor.usage !== `/${descriptor.name}` && <span className={styles.usage}>{descriptor.usage}</span>}
            </div>
            <span className={disabled ? styles.reason : styles.description}>
              {disabled ? availability.reason : descriptor.description}
            </span>
          </div>
        );
      })}
    </div>
  );

  return createPortal(popup, document.body);
}
