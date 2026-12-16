/** The draggable title bar strip (title-bar.module.css): on every screen,
 * First-Run and the main window alike. */
import styles from "./title-bar.module.css";

export function TitleBar() {
  return <div className={styles.bar} data-testid="title-bar" aria-hidden />;
}
