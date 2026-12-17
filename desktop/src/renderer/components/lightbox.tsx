/** The Quiet lightbox: one image over a scrim, Download and Close; Esc
 * closes it (the topmost layer) and focus returns to the thumbnail. */
import { useLayoutEffect, useRef } from "react";
import styles from "./lightbox.module.css";

export function Lightbox({ src, name, onClose }: { src: string; name: string; onClose: () => void }) {
  const close = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    const prev = document.activeElement as HTMLElement | null;
    close.current?.focus();
    return () => {
      if (prev?.isConnected) prev.focus();
    };
  }, []);
  return (
    <div className={styles.scrim} data-axe-layer="" data-hud-layer="" data-scrim="" role="dialog" aria-modal="true" aria-label={name} onClick={onClose}>
      <img className={styles.image} src={src} alt={name} onClick={(e) => e.stopPropagation()} />
      <div className={styles.bar} onClick={(e) => e.stopPropagation()}>
        <span className={styles.name}>{name}</span>
        <a href={src} download={name}>
          Download
        </a>
        <button ref={close} type="button" onClick={onClose}>
          Close
        </button>
      </div>
    </div>
  );
}
