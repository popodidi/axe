"use client";
// Shared store item metadata label/value rows used directly by both
// Web Portal (`web/components/dashboard/store-viewer.tsx`) and Axe Desktop
// (`desktop/src/renderer/canvas/presets/blob-preset.tsx`).
import type { ReactNode } from "react";
import { cx } from "./cx";
import styles from "./store-facts.module.css";

export function StoreFacts({
  label,
  rows,
  className,
}: {
  label: string;
  rows: [string, ReactNode][];
  className?: string;
}) {
  return (
    <dl className={cx(styles.facts, className)} aria-label={label}>
      {rows.map(([k, v]) => (
        <div key={k} className={styles.fact}>
          <dt>{k}</dt>
          <dd>{v}</dd>
        </div>
      ))}
    </dl>
  );
}
