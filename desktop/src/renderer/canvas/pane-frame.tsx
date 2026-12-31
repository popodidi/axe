/**
 * What is under a pane's (or the preview's) header: the scrolling body, and a
 * place over it for the content's own side panel (a doc's Comments), so the
 * panel stays inside the pane and in place while the body scrolls.
 */
import { createContext, useMemo, useState, type ReactNode } from "react";
import type { CommentPanel } from "@axe-os/ui";
import styles from "./pane-frame.module.css";

/** Undefined outside a frame. */
export const PanePanelContext = createContext<CommentPanel | undefined>(undefined);

export function PaneFrame({
  beside,
  ownsKey,
  children,
}: {
  /** An open panel takes its room from the body when the pane is wide enough; else it covers it. */
  beside: boolean;
  /** Whether a key pressed now is this pane's. Stable. */
  ownsKey: (e: KeyboardEvent) => boolean;
  children: ReactNode;
}) {
  const [host, setHost] = useState<HTMLDivElement | null>(null);
  const panel = useMemo<CommentPanel>(() => ({ host, ownsKey }), [host, ownsKey]);
  return (
    <div className={styles.frame} data-beside={beside ? "" : undefined}>
      <PanePanelContext.Provider value={panel}>{children}</PanePanelContext.Provider>
      <div ref={setHost} className={styles.panel} data-pane-panel="" />
    </div>
  );
}
