"use client";
// A blob embedded in markdown by sha (`![alt](blob:<sha256>)`,
// lib/blob-embed.ts), previewed by its stored content type: an image inline,
// video and audio with native controls (the server answers byte ranges, so
// seeking works), a PDF in the browser's viewer, anything else as a download
// link with its name and size. The source is always this server's
// `/api/blobs/<sha>`, read with the viewer's session; the server sends every
// blob with `Content-Security-Policy: sandbox`, so none runs as a page on
// this origin. A blob that is missing or not readable shows a quiet
// placeholder.
import { useEffect, useState } from "react";
import { blobApiUrl, embedKind, probeBlob, type EmbedMeta } from "../../lib/blob-embed";
import { formatBytes } from "../../lib/store";
import styles from "./blob-embed.module.css";

export function BlobEmbed({ base, sha, alt }: { base?: string; sha: string; alt: string }) {
  const [meta, setMeta] = useState<EmbedMeta | "missing" | null>(null);
  const [broken, setBroken] = useState(false);
  useEffect(() => {
    if (base === undefined) return;
    const ctl = new AbortController();
    probeBlob(base, sha, ctl.signal)
      .then(setMeta)
      .catch(() => !ctl.signal.aborted && setMeta("missing"));
    return () => ctl.abort();
  }, [base, sha]);
  const name = alt.trim() || `blob ${sha.slice(0, 12)}`;
  if (base === undefined || meta === "missing" || broken)
    return (
      <span className={styles.quiet} data-blob-embed="missing" title={sha}>
        {name} (blob not available)
      </span>
    );
  if (!meta)
    return (
      <span className={styles.quiet} data-blob-embed="loading" title={sha}>
        {name}
      </span>
    );
  const src = blobApiUrl(base, sha);
  const kind = embedKind(meta.type);
  const size = meta.size === undefined ? "" : ` · ${formatBytes(meta.size)}`;
  const caption = (
    <span className={styles.caption}>
      <a href={src} download={name}>
        {name}
      </a>
      {size}
    </span>
  );
  const onError = () => setBroken(true);
  return (
    <span className={styles.embed} data-blob-embed={kind} data-sha256={sha}>
      {kind === "image" ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img className={styles.media} src={src} alt={alt} onError={onError} />
      ) : kind === "video" ? (
        <>
          <video className={styles.media} src={src} controls preload="metadata" aria-label={name} />
          {caption}
        </>
      ) : kind === "audio" ? (
        <>
          <audio className={styles.audio} src={src} controls preload="metadata" aria-label={name} />
          {caption}
        </>
      ) : kind === "pdf" ? (
        <>
          {/* No `sandbox` attribute: Chrome will not show a PDF in a
              sandboxed frame. The response's CSP sandbox still holds. */}
          <iframe className={styles.pdf} src={src} title={name} referrerPolicy="no-referrer" />
          {caption}
        </>
      ) : (
        <span className={styles.caption}>
          <a href={src} download={name}>
            {name}
          </a>
          {size}
          {meta.type && ` · ${meta.type.split(";")[0]}`}
        </span>
      )}
    </span>
  );
}
