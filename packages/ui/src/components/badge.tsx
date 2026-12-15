import type { ComponentProps, ReactNode } from "react";
import { cx } from "./cx";
import { Tooltip } from "./popover";
import styles from "./badge.module.css";
// Neutral tag for labels, agents, and event kinds.
export function Tag({
  children,
  mono,
  className,
  ...props
}: ComponentProps<"span"> & { mono?: boolean }) {
  return (
    <span
      {...props}
      className={cx(styles.badge, styles.tag, mono && styles.mono, className)}
    >
      {children}
    </span>
  );
}
// A list cell's text on one line with an ellipsis; the full text is a
// Tooltip (owners in list rows).
export function OneLine({
  children,
  className,
  ...props
}: ComponentProps<"span"> & { children: string }) {
  return (
    <Tooltip content={children}>
      <span {...props} className={cx(styles.oneLine, className)}>
        {children}
      </span>
    </Tooltip>
  );
}
// Labels as compact one-line chips: the first `max`, then "+N" for the
// rest; the full list is a Tooltip. "-" when there are none.
export function LabelChips({
  labels,
  max = 2,
  className,
}: {
  labels: string[];
  max?: number;
  className?: string;
}) {
  if (!labels.length) return <span className={styles.tag}>-</span>;
  const rest = labels.length - max;
  return (
    <Tooltip content={labels.join(", ")}>
      <span
        className={cx(styles.chips, className)}
        aria-label={`Labels: ${labels.join(", ")}`}
      >
        {labels.slice(0, max).map((l) => (
          <span key={l} aria-hidden="true" className={cx(styles.badge, styles.chip)}>
            {l}
          </span>
        ))}
        {rest > 0 && (
          <span aria-hidden="true" className={cx(styles.badge, styles.more)}>
            +{rest}
          </span>
        )}
      </span>
    </Tooltip>
  );
}
// Task-state symbols. Decorative: the
// adjacent label carries the meaning. Running is static, never rotating.
const icons: Record<string, ReactNode> = {
  pending: <circle cx="8" cy="8" r="5.5" />,
  in_progress: (
    <>
      <circle cx="8" cy="8" r="5.5" />
      <path d="M8 2.5a5.5 5.5 0 0 1 0 11z" fill="currentColor" />
    </>
  ),
  blocked: <path d="M6 4.5v7M10 4.5v7" />,
  waiting: (
    <>
      <circle cx="8" cy="8" r="5.5" />
      <path d="M8 5v3l2 1.5" />
    </>
  ),
  escalated: <path d="M8 2l6 6-6 6-6-6z M8 5.5v3.5 M8 10.75v.5" />,
  done: <path d="M3 8.5l3 3 7-7" />,
};
export function StatusIcon({ state }: { state: string }) {
  const icon = icons[state];
  if (!icon) return null;
  return (
    <svg aria-hidden="true" viewBox="0 0 16 16" className={styles.icon}>
      {icon}
    </svg>
  );
}
// A state label with its symbol (task states: pending, in_progress, blocked,
// waiting, escalated, done); unknown states render as a neutral tag.
export function StatusPill({
  state,
  title,
  children,
}: {
  state: string;
  title?: string;
  children: ReactNode;
}) {
  return (
    <span
      className={cx(styles.badge, styles.status, styles[state] || styles.tag)}
      data-state={state}
      title={title}
    >
      <StatusIcon state={state} />
      <span>{children}</span>
    </span>
  );
}
