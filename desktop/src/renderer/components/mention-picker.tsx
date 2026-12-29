/**
 * Caret-anchored, list-only `@` primitive picker with visible-boundary
 * collision clamping (flips above/below, shifts horizontally inward, clamps
 * width/height with internal list scroll, dismisses if caret scrolls out of view).
 *
 * Strictly one compact Quiet list: no filter tabs, toolbars, section headers,
 * or shortcut footers.
 */
import { RefGlyph, refView } from "@axe-os/ui";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { SearchFacet } from "../../shared/api-types";
import type { MentionItem, MentionKind } from "@axe-os/client-core";
import styles from "./mention-picker.module.css";

export const PICKER_MAX_HEIGHT = 248;
export const PICKER_MAX_WIDTH = 380;
export const PICKER_MIN_WIDTH = 200;
export const PICKER_MARGIN = 8;
export const PICKER_OFFSET = 6;
const SKELETON_DELAY_MS = 150;

export type CaretRect = {
  left: number;
  right: number;
  top: number;
  bottom: number;
};

export type RectBox = {
  left: number;
  right: number;
  top: number;
  bottom: number;
};

export type PickerPlacement = {
  left: number;
  top: number;
  width: number;
  maxHeight: number;
  side: "above" | "below";
};

/**
 * Pure visible-boundary collision solver: intersects enclosing visible pane
 * and viewport (inset by `PICKER_MARGIN`), prefers placing above the caret,
 * flips below when constrained near top, shifts horizontally inward, and
 * clamps width and height so the popup never escapes visible boundaries.
 */
export function computePickerPlacement(
  caret: CaretRect,
  viewport: RectBox,
  pane: RectBox | null,
  desiredHeight = PICKER_MAX_HEIGHT,
): PickerPlacement {
  const safeLeft = Math.max(viewport.left, pane ? pane.left : viewport.left) + PICKER_MARGIN;
  const safeRight = Math.min(viewport.right, pane ? pane.right : viewport.right) - PICKER_MARGIN;
  const safeTop = Math.max(viewport.top, pane ? pane.top : viewport.top) + PICKER_MARGIN;
  const safeBottom = Math.min(viewport.bottom, pane ? pane.bottom : viewport.bottom) - PICKER_MARGIN;

  const safeWidth = Math.max(PICKER_MIN_WIDTH, safeRight - safeLeft);
  const width = Math.min(PICKER_MAX_WIDTH, safeWidth);
  const left = Math.max(safeLeft, Math.min(caret.left, safeRight - width));

  const spaceAbove = Math.max(0, caret.top - PICKER_OFFSET - safeTop);
  const spaceBelow = Math.max(0, safeBottom - (caret.bottom + PICKER_OFFSET));
  const targetH = Math.min(PICKER_MAX_HEIGHT, Math.max(48, desiredHeight));

  let side: "above" | "below" = "above";
  if (spaceAbove < targetH && spaceBelow > spaceAbove) {
    side = "below";
  }

  const maxHeight = Math.max(
    44,
    Math.min(PICKER_MAX_HEIGHT, side === "above" ? spaceAbove : spaceBelow),
  );
  const actualH = Math.min(targetH, maxHeight);
  const top =
    side === "above"
      ? Math.max(safeTop, caret.top - PICKER_OFFSET - actualH)
      : Math.min(safeBottom - actualH, caret.bottom + PICKER_OFFSET);

  return { left, top, width, maxHeight, side };
}

/**
 * Moves the popup to `pos`. Above the caret its bottom edge is pinned: the
 * solver's height is an estimate, so its `top` would leave an uneven gap.
 */
export function applyPickerPlacement(el: HTMLElement, pos: PickerPlacement, caret: CaretRect) {
  const above = pos.side === "above";
  el.style.left = `${Math.round(pos.left)}px`;
  el.style.top = above ? "auto" : `${Math.round(pos.top)}px`;
  el.style.bottom = above ? `${Math.round(window.innerHeight - caret.top + PICKER_OFFSET)}px` : "auto";
  el.style.width = `${Math.round(pos.width)}px`;
  el.style.maxHeight = `${Math.round(pos.maxHeight)}px`;
}

/** Highlights the first case-insensitive occurrence of `needle` inside `text`. */
function HighlightedLabel({ text, needle }: { text: string; needle: string }) {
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

function glyphView(kind: MentionKind) {
  return refView(`${kind}:_`, { ref: `${kind}:_`, kind, id: "_", found: true });
}

export type MentionPickerProps = {
  id: string;
  open: boolean;
  caret: CaretRect | null;
  paneRect: RectBox | null;
  query: string;
  kindFilter?: MentionKind;
  items: MentionItem[];
  facets: Record<string, SearchFacet>;
  activeIndex: number;
  loading: boolean;
  error: string | null;
  onSelect: (item: MentionItem) => void;
  onHover: (index: number) => void;
  onRetry?: () => void;
};

export function MentionPicker({
  id,
  open,
  caret,
  paneRect,
  query,
  kindFilter,
  items,
  facets,
  activeIndex,
  loading,
  error,
  onSelect,
  onHover,
  onRetry,
}: MentionPickerProps) {
  const listRef = useRef<HTMLDivElement>(null);
  const [skeletonReady, setSkeletonReady] = useState(false);
  const shouldWaitSkeleton = open && loading && items.length === 0;

  // Delay skeleton 150 ms so fast responses never flash placeholder rows.
  useEffect(() => {
    if (!shouldWaitSkeleton) return;
    const t = setTimeout(() => setSkeletonReady(true), SKELETON_DELAY_MS);
    return () => {
      clearTimeout(t);
      setSkeletonReady(false);
    };
  }, [shouldWaitSkeleton]);

  const showSkeleton = shouldWaitSkeleton && skeletonReady;

  const viewport: RectBox =
    typeof window !== "undefined"
      ? { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight }
      : { left: 0, top: 0, right: 1280, bottom: 800 };

  // Estimate desired height from row count (34px per row + 12px padding).
  const rowCount = items.length > 0 ? items.length : showSkeleton ? 3 : 1;
  const desiredHeight = Math.min(PICKER_MAX_HEIGHT, rowCount * 34 + 14);
  const pos = caret ? computePickerPlacement(caret, viewport, paneRect, desiredHeight) : null;

  // Position portaled popup and keep active row scrolled into view.
  useLayoutEffect(() => {
    const el = listRef.current;
    if (!open || !el || !pos || !caret) return;
    applyPickerPlacement(el, pos, caret);
    const active = el.querySelector<HTMLElement>('[aria-selected="true"]');
    active?.scrollIntoView({ block: "nearest" });
  }, [open, pos, caret, activeIndex, items.length]);

  if (!open || !caret || !pos) return null;

  const hint = Object.values(facets).find((f) => f.hint)?.hint ?? null;
  const deniedKinds = Object.entries(facets)
    .filter(([, f]) => f.status === "denied")
    .map(([k]) => k);
  const kindLabel = kindFilter ? `${kindFilter}s` : "resources";

  const content = (
    <div data-command="chat.write"
      ref={listRef}
      id={id}
      role="listbox"
      aria-label="Mention suggestions"
      data-mention-picker="true"
      data-side={pos.side}
      className={styles.popup}
      onMouseDown={(e) => {
        // Never steal DOM focus from the composer on pointer interaction.
        e.preventDefault();
      }}
    >
      {error && items.length === 0 ? (
        <div className={styles.quiet} role="status">
          <span>Search unavailable</span>
          {onRetry && (
            <button data-command="chat.write" type="button" className={styles.retry} onClick={onRetry}>
              Retry
            </button>
          )}
        </div>
      ) : showSkeleton && items.length === 0 ? (
        <>
          {[0, 1, 2].map((n) => (
            <div key={n} className={styles.skeletonRow} aria-hidden="true">
              <span className={styles.skeletonIcon} />
              <span className={styles.skeletonBar} data-idx={n} />
            </div>
          ))}
        </>
      ) : items.length === 0 ? (
        <div className={styles.quiet} role="status">
          <span>
            {hint
              ? hint
              : query.trim()
                ? `No matching ${kindLabel} for “${query.trim()}”`
                : deniedKinds.length === 4
                  ? "No searchable resources permitted"
                  : `No recent ${kindLabel}`}
          </span>
        </div>
      ) : (
        <>
          {items.map((item, idx) => {
            const active = idx === activeIndex;
            const optionId = `${id}-opt-${idx}`;
            return (
              <div data-command="chat.write"
                key={item.ref}
                id={optionId}
                role="option"
                aria-selected={active}
                data-mention-option={item.ref}
                className={active ? `${styles.row} ${styles.rowActive}` : styles.row}
                onMouseEnter={() => onHover(idx)}
                onClick={() => onSelect(item)}
              >
                <RefGlyph view={glyphView(item.kind)} className={styles.glyph} />
                <span className={styles.label}>
                  <HighlightedLabel text={item.title || item.id} needle={query} />
                </span>
                {item.subtitle && <span className={styles.meta}>{item.subtitle}</span>}
              </div>
            );
          })}
          {error && (
            <div className={styles.quiet} role="status">
              <span>Some results unavailable</span>
              {onRetry && (
                <button data-command="chat.write" type="button" className={styles.retry} onClick={onRetry}>
                  Retry
                </button>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );

  return createPortal(content, document.body);
}
