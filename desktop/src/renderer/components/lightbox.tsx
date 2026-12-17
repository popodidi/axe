/** The Quiet lightbox: one image over a scrim, optional Download and Close;
 * Esc closes it (the topmost layer) and focus returns to the opener. */
import { useLayoutEffect, useRef, useState } from "react";
import styles from "./lightbox.module.css";

export function Lightbox({
  src,
  name,
  download = true,
  onClose,
}: {
  src: string;
  name: string;
  download?: boolean;
  onClose: () => void;
}) {
  const close = useRef<HTMLButtonElement>(null);
  const [imgState, setImgState] = useState<{ src: string; status: "loaded" | "error" } | null>(null);
  const status = !src ? "error" : imgState?.src === src ? imgState.status : "loading";
  useLayoutEffect(() => {
    const prev = document.activeElement as HTMLElement | null;
    close.current?.focus();
    return () => {
      if (prev?.isConnected) prev.focus();
    };
  }, []);
  const unavailable = status === "error";
  return (
    <div
      className={styles.scrim}
      data-axe-layer=""
      data-hud-layer=""
      data-scrim=""
      data-status={status}
      role="dialog"
      aria-modal="true"
      aria-label={name}
      onClick={onClose}
    >
      {unavailable ? (
        <div className={styles.fallback} role="status" onClick={(e) => e.stopPropagation()}>
          <span className={styles.fallbackTitle}>Preview unavailable</span>
          <span className={styles.fallbackName}>{name}</span>
        </div>
      ) : (
        <img
          className={styles.image}
          src={src}
          alt={name}
          onLoad={() => setImgState({ src, status: "loaded" })}
          onError={() => setImgState({ src, status: "error" })}
          onClick={(e) => e.stopPropagation()}
        />
      )}
      <div className={styles.bar} onClick={(e) => e.stopPropagation()}>
        <span className={styles.name}>{name}</span>
        {download && !unavailable && (
          <a href={src} download={name}>
            Download
          </a>
        )}
        <button ref={close} type="button" onClick={onClose}>
          Close
        </button>
      </div>
    </div>
  );
}
