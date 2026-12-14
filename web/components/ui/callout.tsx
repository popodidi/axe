// A GitHub alert blockquote (`> [!NOTE]` ...) in Markdown, drawn as a callout
// box: an icon and label in the type's color over the type's tint
// (lib/markdown-callouts.ts marks the blockquote).
import type { ReactNode } from "react";
import type { CalloutType } from "../../lib/markdown-callouts";
import { cx } from "@axe-os/ui";
import styles from "./callout.module.css";

const LABEL: Record<CalloutType, string> = {
  note: "Note",
  tip: "Tip",
  important: "Important",
  warning: "Warning",
  caution: "Caution",
};

// 16px stroke icons, decorative: the label carries the meaning.
const ICON: Record<CalloutType, ReactNode> = {
  note: (
    <>
      <circle cx="8" cy="8" r="6" />
      <path d="M8 7.25v4 M8 4.75v.5" />
    </>
  ),
  tip: <path d="M6 12.5h4 M6.75 14.5h2.5 M8 1.75a4.25 4.25 0 0 0-2.5 7.7c.5.4.75.9.75 1.55h3.5c0-.65.25-1.15.75-1.55A4.25 4.25 0 0 0 8 1.75z" />,
  important: (
    <>
      <path d="M2.5 2.5h11v8.5h-6l-3 2.5V11h-2z" />
      <path d="M8 4.75v3 M8 9v.25" />
    </>
  ),
  warning: (
    <>
      <path d="M8 2 1.75 13.25h12.5z" />
      <path d="M8 6.5v3 M8 11v.25" />
    </>
  ),
  caution: (
    <>
      <path d="M5.5 1.75h5l3.75 3.75v5l-3.75 3.75h-5L1.75 10.5v-5z" />
      <path d="M8 4.75v3.5 M8 10.5v.25" />
    </>
  ),
};

export function Callout({ type, children }: { type: CalloutType; children: ReactNode }) {
  return (
    <div className={cx(styles.callout, styles[type])} data-callout={type}>
      <p className={styles.title}>
        <svg aria-hidden="true" viewBox="0 0 16 16" className={styles.icon}>
          {ICON[type]}
        </svg>
        {LABEL[type]}
      </p>
      {children}
    </div>
  );
}
