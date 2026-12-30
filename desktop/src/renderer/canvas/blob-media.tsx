/**
 * A stored video or audio file with the browser's own controls, in docs and
 * tasks (markdown-media.tsx) and in the blob widget. Main's `axe-blob:`
 * protocol answers byte ranges, so seeking works. Nothing plays by itself.
 */
import { useState, type ReactNode } from "react";
import styles from "./markdown-media.module.css";

/** The quiet line in place of a stored file: its name, and what is wrong with it. */
export function BlobNote({ sha256, name, note, state }: { sha256: string; name: string; note?: ReactNode; state: "loading" | "missing" }) {
  return (
    <span className={styles.unavailable} role={note ? "img" : undefined} aria-label={note ? name : undefined} data-blob-image={state} data-sha256={sha256} title={sha256}>
      <span className={styles.unavailableAlt}>{name}</span>
      {note && <span className={styles.unavailableNote}>{note}</span>}
    </span>
  );
}

/** `shown`: a pane or the preview is about this file, and has its menu. */
export function BlobMedia({ kind, sha256, src, name, shown }: { kind: "video" | "audio"; sha256: string; src: string; name: string; shown?: boolean }) {
  const [failed, setFailed] = useState(false);
  if (failed) return <BlobNote state="missing" sha256={sha256} name={name} note={`${kind === "video" ? "Video" : "Audio"} cannot be played`} />;
  const Media = kind;
  return (
    <span className={shown ? `${styles.media} ${styles.shown}` : styles.media} data-blob-image="ready" data-sha256={sha256} {...(shown ? {} : { "data-item": "file", "data-link": `blob:${sha256}`, "data-name": name })}>
      {kind === "audio" && !shown && <span className={styles.mediaName}>{name}</span>}
      <Media className={styles[kind]} src={src} controls preload="metadata" aria-label={name} onError={() => setFailed(true)} />
    </span>
  );
}
