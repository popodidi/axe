import type { ReactNode } from "react";
import { cx } from "../components/cx";
import styles from "./prose.module.css";
// compact: tighter type and spacing (side panes, chat messages).
// document: a doc on its own page, set for reading.
// className: an app's own layer over the shared styles.
export function Prose({
  children,
  compact = false,
  document = false,
  className,
}: {
  children: ReactNode;
  compact?: boolean;
  document?: boolean;
  className?: string;
}) {
  return (
    <div className={cx(styles.prose, compact && styles.compact, document && styles.document, className)}>
      {children}
    </div>
  );
}
