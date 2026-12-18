"use client";
// The one list/detail grammar every list view shares (Tasks, Routines,
// Services, Bots, Goals, Store): a selected row opens its item in a right side
// pane with the same header (kind, state badge, Close/Esc, title), a field
// grid, titled sections, and one empty-state wording for lists.
import { useContext, type ReactNode, type Ref } from "react";
import { Button, EmptyState, Kbd } from "../ui";
import styles from "./side-pane.module.css";
import {
  Chips,
  Facts,
  PaneSection,
  SlidePane,
  StateBadge,
  type Fact,
  type Tone,
} from "@axe-os/ui";
import { ItemPanePhase } from "./item-pane-phase";

export { Chips, Facts, PaneSection, StateBadge, type Fact, type Tone };

// Pane header: the item's kind or id, its state, Close (Esc), then the title.
// The title is a programmatically focusable heading for keyboard opening.
export function PaneHeader({
  kind,
  badge,
  title,
  onClose,
  closeLabel = "Close",
  headingRef,
  actions,
}: {
  kind: ReactNode;
  badge?: ReactNode;
  title?: ReactNode;
  onClose: () => void;
  closeLabel?: string;
  headingRef?: Ref<HTMLHeadingElement>;
  /** Before Close: e.g. the pane's copy-only ActionMenu. */
  actions?: ReactNode;
}) {
  return (
    <header className={styles.header}>
      <div className={styles.top}>
        {typeof kind === "string" ? <span className={styles.kind}>{kind}</span> : kind}
        {badge}
        {actions && <span className={styles.actions}>{actions}</span>}
        <Button variant="ghost" className={styles.close} onClick={onClose}>
          {closeLabel} <Kbd>Esc</Kbd>
        </Button>
      </div>
      {title !== undefined && (
        <h2 ref={headingRef} tabIndex={-1} className={styles.title}>
          {title}
        </h2>
      )}
    </header>
  );
}

// A side pane beside the list (Routines, Services, Tunnels, Bots, Goals); a
// task pane may stack to its right. It opens and closes with the task pane's
// motion (slide-pane.tsx; the dashboard provides the phase), and Tasks, the
// Store and Stats clusters use the same SlidePane with this PaneHeader.
export function ItemPane({
  id,
  label,
  kind,
  badge,
  title,
  actions,
  onClose,
  children,
}: {
  id: string;
  label: string;
  kind: ReactNode;
  badge?: ReactNode;
  title: ReactNode;
  /** The pane's copy-only menu (copy-actions.tsx). */
  actions?: ReactNode;
  onClose: () => void;
  children: ReactNode;
}) {
  const phase = useContext(ItemPanePhase);
  return (
    <SlidePane id={id} data-item-pane="" className={styles.pane} phase={phase} aria-label={label}>
      <PaneHeader kind={kind} badge={badge} title={title} actions={actions} onClose={onClose} />
      <div className={styles.body}>{children}</div>
    </SlidePane>
  );
}

// A list's empty state: nothing at all, or nothing matching the filters (with
// a way back).
export function ListEmpty({
  total,
  noun,
  empty,
  onClear,
}: {
  total: number;
  noun: string;
  empty: ReactNode;
  onClear?: () => void;
}) {
  return (
    <EmptyState>
      {total ? (
        <>
          No matching {noun}.
          {onClear && (
            <>
              {" "}
              <Button variant="link" onClick={onClear}>
                Clear filters
              </Button>
            </>
          )}
        </>
      ) : (
        empty
      )}
    </EmptyState>
  );
}
