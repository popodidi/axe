/**
 * The cards at the top center of the window: a required update, the
 * notifications offer, a crash report, and under them the last remote
 * control change. They lie over the canvas and the chat, also over native
 * panes (above-panes.tsx): a card can stay up for long, so the panes are not
 * hidden for it.
 */
import { useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { makeBox, useAbovePanes, type PanesState } from "./above-panes";
import styles from "./activation-banner.module.css";

export function CardStack({ children, below, ...panes }: PanesState & {
  /** The cards. */
  children: React.ReactNode;
  /** Shown under them; alone it stays in the page. */
  below?: React.ReactNode;
}) {
  const home = useRef<HTMLDivElement>(null);
  const slot = useRef<HTMLDivElement>(null);
  const cards = useRef<HTMLDivElement>(null);
  // One element for good: it moves between the two documents.
  const [box] = useState(() => makeBox(styles.box));
  const [filled, setFilled] = useState(false);

  useLayoutEffect(() => {
    const check = () => setFilled(cards.current!.childElementCount > 0);
    check();
    const mo = new MutationObserver(check);
    mo.observe(cards.current!, { childList: true });
    return () => mo.disconnect();
  }, []);
  const covered = useAbovePanes({ frame: "axe-cards", filled, ...panes, home, slot, box });

  return (
    <div ref={home} className={styles.stack} data-under={covered || undefined}>
      <div ref={slot} className={styles.slot} />
      {createPortal(
        <>
          <div ref={cards} className={styles.cards}>
            {children}
          </div>
          {below}
        </>,
        box,
      )}
    </div>
  );
}
