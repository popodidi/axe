import { cx } from "@axe-os/ui";
import styles from "./wordmark.module.css";
// Axe OS wordmark, as the axe-os.io header draws it: live text in Inter
// Regular, tight tracking and a hairline stroke (--tracking-wordmark,
// --stroke-wordmark), in the primary text colour. Text only: the logo mark is
// the app icon. Sized by the parent font size.
export function Wordmark({ className }: { className?: string }) {
  return <span className={cx(styles.wordmark, className)}>Axe OS</span>;
}
