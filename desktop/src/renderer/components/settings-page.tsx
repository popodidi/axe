/**
 * What the panes of Settings that have pages inside share (Bots, Nodes, Runtimes, Routing):
 * a page with its header, scroller and footer, the way back, and why its
 * actions are off.
 */
import { ago } from "@axe-os/client-core";
import { headerIcons, type Icon } from "@axe-os/tokens";
import { DialogClose, IconShapes } from "@axe-os/ui";
import { createContext, useContext, useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import bots from "./bots-settings.module.css";
import own from "./runtimes-settings.module.css";
import styles from "./settings-dialog.module.css";

export const count = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

/** `4m ago`, `just now`: an age in seconds. */
export const aged = (seconds: number) => {
  const t = ago(new Date(0).toISOString(), Math.max(0, seconds) * 1000);
  return t === "now" ? "just now" : `${t} ago`;
};

/** An item with its picture. */
export const pic = (icon: Icon, text: ReactNode) => (
  <span className={own.item}>
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <IconShapes icon={icon} />
    </svg>
    {text}
  </span>
);

/** At the end of a line that opens a page. */
export const Chevron = () => (
  <svg className={bots.chevron} viewBox="0 0 16 16" aria-hidden="true">
    <path d="M6 3.5 10.5 8 6 12.5" />
  </svg>
);

/** The footer of a page with nothing to save. A small window leaves it out. */
export const APPLIES = <span className={styles.hint}>Changes apply at once, on the server</span>;

/** Where a page leads back to, when it is not its own pane's list. */
export const BackTo = createContext<string | null>(null);

/** The words of a way back: the page it leads to. */
export function BackLabel({ children }: { children: string }) {
  const to = useContext(BackTo);
  return (
    <>
      <svg viewBox="0 0 16 16" aria-hidden="true">
        <IconShapes icon={headerIcons.back} />
      </svg>
      {to ?? children}
    </>
  );
}

/** `quiet`: a small window leaves the footer out. */
export function PageShell({ back, title, sub, actions, foot, quiet = foot === undefined || foot === APPLIES, children }: { back?: ReactNode; title: string; sub: ReactNode; actions?: ReactNode; foot?: ReactNode; quiet?: boolean; children: ReactNode }) {
  return (
    <>
      <header className={styles.paneHead}>
        <div className={styles.paneTitle}>
          {back}
          <h2 tabIndex={-1} className={own.title} title={title}>
            {title}
          </h2>
          <span className={styles.scope}>{sub}</span>
        </div>
        <div className={styles.paneActions}>
          {actions}
          <DialogClose />
        </div>
      </header>
      <div className={styles.scroll}>{children}</div>
      <footer className={styles.footer} data-quiet={quiet || undefined}>
        {foot}
      </footer>
    </>
  );
}

/** A page that replaces another one takes the focus to its title. */
export function usePageFocus(pane: RefObject<HTMLElement | null>, page: string) {
  const first = useRef(page);
  useEffect(() => {
    if (first.current === page) return;
    first.current = page;
    pane.current?.querySelector<HTMLElement>("h2")?.focus();
  }, [pane, page]);
}

/** `Offline · last updated 4m ago`; `since`: when what is shown was last true (ms). */
export function OfflineText({ since }: { since: number | null }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(t);
  }, []);
  return <span>{since === null ? "Offline" : `Offline · last updated ${aged((now - since) / 1000)}`}</span>;
}
