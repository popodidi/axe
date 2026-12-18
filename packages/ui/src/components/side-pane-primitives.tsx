"use client";
// Shared control-plane detail primitives (`StateBadge`, `Facts`, `Chips`,
// `PaneSection`) imported directly by both Web Portal's `side-pane.tsx` and
// Axe Desktop's `axe.task` canvas preset.
import type { ComponentProps, ReactNode } from "react";
import { cx } from "./cx";
import styles from "./side-pane-primitives.module.css";

export type Tone = "ok" | "warn" | "bad" | "active" | "pending" | "neutral";

/** A state label: text always, colour only as a second cue. */
export function StateBadge({ tone, children }: { tone: Tone; children: ReactNode }) {
  return (
    <span className={styles.badge} data-tone={tone}>
      {children}
    </span>
  );
}

export type Fact = {
  label: ReactNode;
  value: ReactNode;
  /** Spans the whole grid row (commands, paths, long text). */
  wide?: boolean;
  mono?: boolean;
};

/** Key facts in one inset grid, label above value. */
export function Facts({
  items,
  className,
  children,
}: {
  items: (Fact | false | null | undefined)[];
  className?: string;
  children?: ReactNode;
}) {
  return (
    <dl className={cx(styles.facts, className)}>
      {items
        .filter((f): f is Fact => !!f)
        .map((f, i) => (
          <div key={i} className={f.wide ? styles.wide : undefined}>
            <dt>{f.label}</dt>
            <dd className={f.mono ? styles.mono : undefined}>{f.value}</dd>
          </div>
        ))}
      {children}
    </dl>
  );
}

/** Short values (owner, labels) as subtle chips that wrap; "-" when none. */
export function Chips({ items }: { items: string[] }) {
  if (!items.length) return <span className={styles.empty}>-</span>;
  return (
    <span className={styles.chips}>
      {items.map((i) => (
        <span key={i} className={styles.chip}>
          {i}
        </span>
      ))}
    </span>
  );
}

/** A titled pane section (logs, history, intent…): a region named by its title. */
export function PaneSection({
  title,
  note,
  label,
  className,
  children,
  ...props
}: {
  title: ReactNode;
  note?: ReactNode;
  label?: string;
} & ComponentProps<"section">) {
  return (
    <section
      className={cx(styles.section, className)}
      aria-label={label ?? (typeof title === "string" ? title : undefined)}
      {...props}
    >
      <h3 className={styles.sectionTitle}>{title}</h3>
      {note && <p className={styles.note}>{note}</p>}
      {children}
    </section>
  );
}
