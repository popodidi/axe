"use client";
/**
 * Typed refs in a chat message (store doc
 * harvis/docs/decisions/axe-chat-primitive-components.md, Direction A):
 *
 * - `RefChip`: an inline chip (state dot or kind glyph, short id, title, a
 *   short state or size). Hovered for 400ms or keyboard-focused, a
 *   `RefPreview` card floats beside it with the detail; Esc or leaving
 *   closes it. A click opens the ref (the caller's `onOpen`).
 * - `RefCard`: the compact two-line card the 1-2 main refs of a message
 *   promote to.
 * - `RefDock`: a message's refs under its text: 1-2 as cards, more as a
 *   wrapping chip row that shows the first `max` and a "+N more" toggle.
 *
 * Display only: data comes in as `RefView`s (`ref-view.ts`), opening is the
 * caller's. A loading ref keeps its raw `kind:id` and shows a static bar
 * after --skeleton-delay (no shimmer); a missing one is dashed and not
 * clickable.
 */
import { PreviewCard } from "@base-ui/react/preview-card";
import { useContext, useState, type ReactNode } from "react";
import { cx } from "./cx";
import { LayerHost } from "./dialog";
import styles from "./ref-chip.module.css";
import { taskTone, type RefView } from "./ref-view";

/** 16px stroke glyphs per kind. */
const GLYPHS: Record<string, ReactNode> = {
  task: (
    <>
      <rect x="2.5" y="2.5" width="11" height="11" rx="2.5" />
      <path d="m5.5 8.2 1.8 1.8 3.4-3.8" />
    </>
  ),
  doc: (
    <>
      <path d="M4 1.5h5l3 3v10H4z" />
      <path d="M9 1.5v3h3M6 8h4M6 10.5h4" />
    </>
  ),
  folder: <path d="M1.5 4a1 1 0 0 1 1-1h3.5l1.5 1.5h6a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1z" />,
  blob: (
    <>
      <path d="M4 1.5h5l3 3v10H4z" />
      <path d="M9 1.5v3h3" />
    </>
  ),
  bot: (
    <>
      <rect x="2.5" y="5" width="11" height="8.5" rx="2.5" />
      <path d="M8 2.5V5M6 9h.01M10 9h.01" />
    </>
  ),
  chat: <path d="M2.5 3.5h11v7.5H7l-3 2.5v-2.5H2.5z" />,
  goal: (
    <>
      <circle cx="8" cy="8" r="5.5" />
      <circle cx="8" cy="8" r="2" />
    </>
  ),
  routine: (
    <>
      <path d="M13 8a5 5 0 1 1-1.5-3.6" />
      <path d="M11.8 1.8v2.8H9" />
      <path d="M8 5.5V8l1.6 1" />
    </>
  ),
  service: (
    <>
      <rect x="2.5" y="2.5" width="11" height="4.5" rx="1.5" />
      <rect x="2.5" y="9" width="11" height="4.5" rx="1.5" />
      <path d="M5 4.75h.01M5 11.25h.01" />
    </>
  ),
  tunnel: (
    <>
      <circle cx="8" cy="8" r="5.5" />
      <path d="M2.5 8h11M8 2.5c1.6 1.5 2.3 3.3 2.3 5.5S9.6 12 8 13.5C6.4 12 5.7 10.2 5.7 8S6.4 4 8 2.5" />
    </>
  ),
  widget: (
    <>
      <rect x="2.5" y="2.5" width="4.5" height="4.5" rx="1.25" />
      <rect x="9" y="2.5" width="4.5" height="4.5" rx="1.25" />
      <rect x="2.5" y="9" width="4.5" height="4.5" rx="1.25" />
      <rect x="9" y="9" width="4.5" height="4.5" rx="2.25" />
    </>
  ),
  missing: (
    <>
      <circle cx="8" cy="8" r="5.5" />
      <path d="M8 5v3.5M8 10.75v.5" />
    </>
  ),
  lock: (
    <>
      <rect x="3.5" y="7" width="9" height="6.5" rx="1.5" />
      <path d="M5.5 7V5.5a2.5 2.5 0 0 1 5 0V7" />
    </>
  ),
};

const glyphName = (v: RefView) =>
  v.status === "missing" ? (v.kind === "chat" ? "lock" : "missing") : v.kind === "doc" && v.meta[0] === "Folder" ? "folder" : v.kind;

/** The kind's glyph (decorative). */
export function RefGlyph({ view, className }: { view: RefView; className?: string }) {
  const g = GLYPHS[glyphName(view)];
  if (!g) return null;
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true" className={cx(styles.glyph, className)}>
      {g}
    </svg>
  );
}

/** A task's state dot, as its chip shows it (decorative). */
export function TaskDot({ state, className }: { state: string; className?: string }) {
  return <span className={cx(styles.dot, className)} data-tone={taskTone(state)} aria-hidden="true" />;
}

/** What a chip or card says to a screen reader: `task:42 Ship refs, escalated`. */
export const refLabel = (v: RefView) =>
  v.status === "loading" ? v.ref : [`${v.ref}${v.title !== v.ref ? ` ${v.title}` : ""}`, v.note].filter(Boolean).join(", ");

function Lead({ view }: { view: RefView }) {
  // A state dot for what has a live state, else the kind's glyph.
  if (view.status === "found" && view.tone && ["task", "bot", "service", "tunnel", "goal", "routine"].includes(view.kind))
    return <span className={styles.dot} data-tone={view.tone} aria-hidden="true" />;
  if (view.status === "loading") return <span className={styles.dot} data-tone="muted" aria-hidden="true" />;
  return <RefGlyph view={view} />;
}

/** A long `kind:path/to/file` that may not fit: one line, cut in the middle
 * of the path so its tail (the file name) stays readable. */
function Clip({ text }: { text: string }) {
  const cut = text.lastIndexOf("/") + 1;
  if (cut <= 0 || cut >= text.length) return <span className={cx(styles.mono, styles.clip)}>{text}</span>;
  return (
    <span className={cx(styles.mono, styles.clip)}>
      <span className={styles.clipHead}>{text.slice(0, cut)}</span>
      <span className={styles.clipTail}>{text.slice(cut)}</span>
    </span>
  );
}

/** The floating detail card a chip shows on hover or focus. */
export function RefPreview({ view, openHint }: { view: RefView; openHint?: string }) {
  return (
    <div className={styles.preview} data-kind={view.kind}>
      <div className={styles.previewHead}>
        <RefGlyph view={view} />
        <span className={styles.mono}>{view.meta.join(" · ") || view.ref}</span>
        {view.status === "found" && view.description && view.kind === "task" && (
          <span className={styles.pill} data-tone={view.tone ?? "muted"}>
            {view.description}
          </span>
        )}
      </div>
      <p className={styles.previewTitle}>{view.title}</p>
      {view.kind !== "task" && view.description && <p className={styles.previewText}>{view.description}</p>}
      {(view.tags.length > 0 || openHint) && (
        <div className={styles.previewFoot}>
          {view.tags.map((t) => (
            <span key={t} className={styles.tag}>
              {t}
            </span>
          ))}
          {openHint && <span className={styles.hint}>{openHint}</span>}
        </div>
      )}
    </div>
  );
}

type OpenProps = {
  /** Opens the ref; absent (or a missing ref) renders a non-clickable chip. */
  onOpen?: (ref: string, opts?: { newTab?: boolean; metaKey?: boolean; ctrlKey?: boolean; shiftKey?: boolean; altKey?: boolean }) => void;
  /** The preview's footer hint (`Open in Portal ↗`). */
  openHint?: (view: RefView) => string;
};

/** An inline chip; `preview` (default on) adds the hover/focus card. */
export function RefChip({ view, onOpen, openHint, preview = true, className }: OpenProps & { view: RefView; preview?: boolean; className?: string }) {
  const host = useContext(LayerHost) ?? undefined;
  const clickable = !!onOpen && view.status !== "missing";
  const chip = (
    <button
      type="button"
      className={cx(styles.chip, className)}
      data-kind={view.kind}
      data-status={view.status}
      data-link={clickable ? view.ref : undefined}
      aria-label={refLabel(view)}
      aria-disabled={!clickable || undefined}
      // No preview card: the full ref shows as the native tooltip.
      title={preview && view.status === "found" ? undefined : view.ref}
      onClick={(e) => {
        e.stopPropagation();
        if (clickable) {
          e.preventDefault();
          if (e.metaKey || e.ctrlKey || e.altKey) {
            onOpen(view.ref, {
              newTab: (e.metaKey || e.ctrlKey) && e.shiftKey,
              metaKey: e.metaKey,
              ctrlKey: e.ctrlKey,
              shiftKey: e.shiftKey,
              altKey: e.altKey,
            });
          } else {
            onOpen(view.ref);
          }
        }
      }}
    >
      <Lead view={view} />
      {view.status === "loading" ? (
        <>
          <Clip text={view.ref} />
          <span className={styles.bar} aria-hidden="true" />
        </>
      ) : (
        <>
          {view.status === "missing" ? (
            <Clip text={view.ref} />
          ) : (
            view.idText && <span className={styles.mono}>{view.idText}</span>
          )}
          {view.status === "found" && <span className={styles.title}>{view.title}</span>}
          {view.note && (
            <span className={styles.note} data-tone={view.tone ?? undefined}>
              {view.note}
            </span>
          )}
        </>
      )}
    </button>
  );
  if (!preview || view.status !== "found") return chip;
  return (
    <PreviewCard.Root>
      <PreviewCard.Trigger render={chip} delay={400} closeDelay={150} />
      <PreviewCard.Portal container={host}>
        <PreviewCard.Positioner className={styles.positioner} side="bottom" align="start" sideOffset={6}>
          <PreviewCard.Popup className={styles.popup} aria-label={`Preview of ${view.ref}`} role="dialog">
            <RefPreview view={view} openHint={onOpen ? openHint?.(view) : undefined} />
          </PreviewCard.Popup>
        </PreviewCard.Positioner>
      </PreviewCard.Portal>
    </PreviewCard.Root>
  );
}

/** A compact card: glyph tile, title with its state, a meta line, an action. */
export function RefCard({ view, onOpen, action }: Omit<OpenProps, "openHint"> & { view: RefView; action?: (view: RefView) => string }) {
  const clickable = !!onOpen && view.status !== "missing";
  const act = action?.(view) ?? "↗";
  return (
    <button
      type="button"
      className={styles.card}
      data-kind={view.kind}
      data-status={view.status}
      data-link={clickable ? view.ref : undefined}
      aria-label={refLabel(view)}
      aria-disabled={!clickable || undefined}
      onClick={(e) => {
        e.stopPropagation();
        if (clickable) {
          e.preventDefault();
          if (e.metaKey || e.ctrlKey || e.altKey) {
            onOpen(view.ref, {
              newTab: (e.metaKey || e.ctrlKey) && e.shiftKey,
              metaKey: e.metaKey,
              ctrlKey: e.ctrlKey,
              shiftKey: e.shiftKey,
              altKey: e.altKey,
            });
          } else {
            onOpen(view.ref);
          }
        }
      }}
    >
      <span className={styles.tile}>
        <RefGlyph view={view} />
      </span>
      {view.status === "loading" ? (
        <span className={styles.cardBody}>
          <span className={styles.cardLine}>
            <span className={styles.mono}>{view.ref}</span>
          </span>
          <span className={styles.bar} aria-hidden="true" />
        </span>
      ) : (
        <span className={styles.cardBody}>
          <span className={styles.cardLine}>
            <span className={styles.cardTitle}>{view.status === "missing" ? view.ref : view.title}</span>
            {view.status === "found" && view.kind === "task" && view.description ? (
              <span className={styles.pill} data-tone={view.tone ?? "muted"}>
                {view.description}
              </span>
            ) : (
              view.note && (
                <span className={styles.note} data-tone={view.tone ?? undefined}>
                  {view.note}
                </span>
              )
            )}
          </span>
          <span className={styles.cardMeta}>
            {view.status === "missing" ? view.description : [view.description && view.kind !== "task" ? view.description : "", ...view.meta].filter(Boolean).join(" · ")}
          </span>
        </span>
      )}
      {clickable && (
        <span className={styles.action} aria-hidden="true">
          {act}
        </span>
      )}
    </button>
  );
}

/** A message's ref dock: 1-2 cards, or chips past that with "+N more". */
export function RefDock({
  views,
  onOpen,
  openHint,
  action,
  max = 4,
  label = "References",
}: OpenProps & { views: RefView[]; action?: (view: RefView) => string; max?: number; label?: string }) {
  const [all, setAll] = useState(false);
  if (!views.length) return null;
  if (views.length <= 2)
    return (
      <div className={styles.cards} role="group" aria-label={label}>
        {views.map((v) => (
          <RefCard key={v.ref} view={v} onOpen={onOpen} action={action} />
        ))}
      </div>
    );
  // "+1 more" would take a chip's place: show it instead.
  const cut = views.length > max + 1 && !all ? max : views.length;
  return (
    <div className={styles.chips} role="group" aria-label={label}>
      {views.slice(0, cut).map((v) => (
        <RefChip key={v.ref} view={v} onOpen={onOpen} openHint={openHint} />
      ))}
      {views.length > max + 1 && (
        <button type="button" className={styles.more} aria-expanded={all} onClick={() => setAll(!all)}>
          {all ? "Show less" : `+${views.length - max} more`}
        </button>
      )}
    </div>
  );
}
