import { cx } from "./cx";
import styles from "./app-mark.module.css";
// The Axe logo: the Graphite double blade tile, Dark Graphite in the dark
// theme and Light Graphite in the light one. The theme is the app's own
// setting (`data-theme` on html, set before first paint in the portal and
// Axe Desktop), so CSS picks the tile: no script and no flash, and both
// tiles are loaded up front so a theme switch swaps them at once. Sized by
// the parent font size (1.25em) unless a class sets width and height.
// The tiles are generated: desktop/scripts/make_icons.mjs.
export function AppMark({ className, label }: { className?: string; label?: string }) {
  return <span className={cx(styles.mark, className)} data-app-mark {...(label ? { role: "img", "aria-label": label } : { "aria-hidden": true })} />;
}
