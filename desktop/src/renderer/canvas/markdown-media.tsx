/**
 * Safe Markdown URL transformation and authenticated store-blob embeds
 * for canvas presets (`axe.doc`, `axe.task`, and run traces).
 *
 * - Preserves validated canonical store blob refs (`blob:<64-hex>`) through
 *   `ReactMarkdown`'s URL sanitizer while rejecting browser object URLs
 *   (`blob:https://...`, `blob:null/...`), malformed `blob:` refs, and unsafe
 *   schemes (`javascript:`, `data:`, `file:`, `vbscript:`, `axe-blob:`, etc.).
 * - Resolves canonical `blob:<64-hex>`, relative `/api/blobs/<64-hex>` and
 *   `/b/<64-hex>[/<name>]`, and active-server (same-origin or blob-host
 *   `b.<host>` / `b-<host>`) blob paths through Main's authenticated
 *   profile-scoped `api.blobUrl(sha256)` (`axe-blob://`).
 * - Never rewrites third-party origins to local blobs, never accepts URL
 *   credentials, and renders a quiet accessible fallback with usable alt text
 *   when a blob is missing, denied, or unsupported.
 * - Draws a blob by its stored content type, as the portal's embeds do
 *   (`web/components/ui/blob-embed.tsx`): a picture, a video or audio player,
 *   or a row that opens the file's preview.
 */
import { useMemo, useState } from "react";
import { defaultUrlTransform, type Components } from "react-markdown";
import { embedKind, formatBytes, type MarkdownAllow } from "@axe-os/ui";
import { canonicalOrigin, isActiveServerBlobOrigin } from "../../shared/browser";
import { parseRef, REF_KINDS } from "@axe-os/client-core";
import { useAxe } from "../api";
import { useProfileId } from "../draft-store";
import { useHubView } from "../hub-client";
import { useConnection } from "../use-connection";
import { linkOptions } from "../link-router";
import { BlobMedia, BlobNote } from "./blob-media";
import { useLinkDispatch } from "./link-context";
import styles from "./markdown-media.module.css";

const CANONICAL_BLOB_RE = /^blob:([0-9a-f]{64})$/i;
const RELATIVE_API_BLOB_RE = /^\/api\/blobs\/([0-9a-f]{64})(?:[?#].*)?$/i;
const RELATIVE_SHORT_BLOB_RE = /^\/b\/([0-9a-f]{64})(?:\/[^/?#]*)?(?:[?#].*)?$/i;
const PATHNAME_API_BLOB_RE = /^\/api\/blobs\/([0-9a-f]{64})$/i;
const PATHNAME_SHORT_BLOB_RE = /^\/b\/([0-9a-f]{64})(?:\/[^/]*)?$/i;
const SCHEME_PREFIX_RE = /^[a-z][a-z0-9+.-]*:/i;

/**
 * Parses a canonical store blob reference `blob:<64-hex>` and returns the
 * lowercase 64-hex sha256, or null for browser object URLs or any other input.
 */
export function parseCanonicalBlobRef(raw: string | undefined | null): string | null {
  if (typeof raw !== "string") return null;
  const match = CANONICAL_BLOB_RE.exec(raw.trim());
  return match ? match[1].toLowerCase() : null;
}

/**
 * Whether `raw` is a safe typed axe ref URL (`task:42`, `doc:path`, or a
 * validated canonical `blob:<64-hex>` — never `blob:https://...`).
 */
export function isSafeAxeRefUrl(raw: string): boolean {
  const trimmed = raw.trim();
  const ref = parseRef(trimmed);
  if (!ref) return false;
  if (ref.kind === "blob") return parseCanonicalBlobRef(trimmed) !== null;
  return true;
}

/**
 * Safe `ReactMarkdown` `urlTransform` for canvas Markdown renderers:
 * - For `src`: allows validated canonical `blob:<64-hex>` refs, safe relative
 *   paths (excluding protocol-relative `//`), and credential-free `http:`/`https:`
 *   URLs. All other schemes (`javascript:`, `data:`, `file:`, `axe-blob:`,
 *   browser object `blob:https://...`, malformed `blob:...`) return `""`.
 * - For `href`: allows validated axe refs (including canonical `blob:<64-hex>`)
 *   and `defaultUrlTransform(url)`.
 */
export function canvasMarkdownUrlTransform(url: string, key: string): string {
  const trimmed = url.trim();
  if (!trimmed) return "";

  if (key === "src") {
    const sha = parseCanonicalBlobRef(trimmed);
    if (sha) return `blob:${sha}`;
    if (trimmed.startsWith("//")) return "";
    const safe = defaultUrlTransform(trimmed);
    if (!safe || safe.startsWith("//")) return "";
    if (SCHEME_PREFIX_RE.test(safe)) {
      try {
        const parsed = new URL(safe);
        if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.username || parsed.password) {
          return "";
        }
      } catch {
        return "";
      }
    }
    return safe;
  }

  if (key === "href") {
    const sha = parseCanonicalBlobRef(trimmed);
    if (sha) return `blob:${sha}`;
    if (isSafeAxeRefUrl(trimmed)) return trimmed;
    return defaultUrlTransform(trimmed);
  }

  return defaultUrlTransform(trimmed);
}

/**
 * What the shared renderer's sanitizer keeps beyond its default for these
 * transforms: links to typed refs (`task:42`, `blob:<64-hex>`), which
 * Main's link router opens.
 */
export const CANVAS_MARKDOWN_ALLOW: MarkdownAllow = { hrefProtocols: REF_KINDS };

export type ResolvedMarkdownImage =
  | { kind: "blob"; sha256: string; src: string }
  | { kind: "external"; src: string }
  | { kind: "invalid" };

/**
 * Resolves a Markdown image `src` (after `canvasMarkdownUrlTransform`) into
 * either an authenticated profile-scoped store blob URL, a safe external/relative
 * image URL, or `invalid`.
 */
export function resolveMarkdownImage(
  rawSrc: string | undefined | null,
  serverUrl: string | undefined,
  blobUrl: (sha256: string) => string,
): ResolvedMarkdownImage {
  if (typeof rawSrc !== "string") return { kind: "invalid" };
  const src = rawSrc.trim();
  if (!src || src.startsWith("//")) return { kind: "invalid" };

  // 1. Canonical store blob ref: `blob:<64-hex>`.
  const canonicalSha = parseCanonicalBlobRef(src);
  if (canonicalSha) {
    return { kind: "blob", sha256: canonicalSha, src: blobUrl(canonicalSha) };
  }

  // 2. Relative store blob paths: `/api/blobs/<64-hex>` or `/b/<64-hex>[/<name>]`.
  const relApi = RELATIVE_API_BLOB_RE.exec(src);
  if (relApi) {
    const sha256 = relApi[1].toLowerCase();
    return { kind: "blob", sha256, src: blobUrl(sha256) };
  }
  const relShort = RELATIVE_SHORT_BLOB_RE.exec(src);
  if (relShort) {
    const sha256 = relShort[1].toLowerCase();
    return { kind: "blob", sha256, src: blobUrl(sha256) };
  }

  // 3. Full URL: enforce http(s), forbid embedded credentials, and rewrite to
  //    `api.blobUrl` only when pointing to the active profile's server origin
  //    or its blob host (`b.<host>` / `b-<host>` with matching scheme and port).
  if (SCHEME_PREFIX_RE.test(src)) {
    let parsed: URL;
    try {
      parsed = new URL(src);
    } catch {
      return { kind: "invalid" };
    }
    if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.username || parsed.password) {
      return { kind: "invalid" };
    }
    const activeOrigin = serverUrl ? canonicalOrigin(serverUrl) : null;
    if (activeOrigin && (parsed.origin === activeOrigin || isActiveServerBlobOrigin(src, serverUrl))) {
      const blobPathMatch =
        PATHNAME_API_BLOB_RE.exec(parsed.pathname) ?? PATHNAME_SHORT_BLOB_RE.exec(parsed.pathname);
      if (blobPathMatch) {
        const sha256 = blobPathMatch[1].toLowerCase();
        return { kind: "blob", sha256, src: blobUrl(sha256) };
      }
    }
    return { kind: "external", src };
  }

  // 4. Other relative image paths (e.g. `./diagram.png`).
  return { kind: "external", src };
}

/**
 * Renders a Markdown `<img>` in a canvas pane with profile-scoped authenticated
 * blob delivery, click routing for standalone store blobs, and a quiet
 * accessible fallback with usable alt text when unavailable.
 */
export function CanvasMarkdownImage({
  src,
  alt,
}: {
  src?: string;
  alt?: string;
}) {
  const api = useAxe();
  const conn = useConnection();
  const profileId = useProfileId();

  const resolved = resolveMarkdownImage(src, conn.serverUrl, (sha) => api.blobUrl(sha));
  const altText = (alt ?? "").trim();
  if (resolved.kind === "invalid") return <Unavailable label={altText || "Unavailable image"} note="Unsupported image source" state="invalid" />;
  const key = `${profileId}:${resolved.src}`;
  return resolved.kind === "blob" ? (
    <BlobEmbed key={key} sha256={resolved.sha256} src={resolved.src} alt={alt ?? ""} />
  ) : (
    <WebImage key={key} src={resolved.src} alt={alt ?? ""} />
  );
}

function Unavailable({ label, note, state }: { label: string; note: string; state: "invalid" | "error" }) {
  return (
    <span className={styles.unavailable} role="img" aria-label={label} data-blob-image={state}>
      <span className={styles.unavailableAlt}>{label}</span>
      <span className={styles.unavailableNote}>{note}</span>
    </span>
  );
}

function WebImage({ src, alt }: { src: string; alt: string }) {
  const [failed, setFailed] = useState(false);
  if (failed) return <Unavailable label={alt.trim() || "Unavailable image"} note="Image unavailable" state="error" />;
  return <img className={styles.img} src={src} alt={alt} onError={() => setFailed(true)} />;
}

/**
 * A stored blob, first as the picture it nearly always is, so a picture costs
 * no read of its type and shows as soon as it can. One that does not load is
 * drawn by the type it is stored with.
 */
function BlobEmbed(props: { sha256: string; src: string; alt: string }) {
  const [failed, setFailed] = useState(false);
  return failed ? <TypedBlob {...props} /> : <BlobPicture {...props} onError={() => setFailed(true)} />;
}

function BlobPicture({ sha256, src, alt, onError }: { sha256: string; src: string; alt: string; onError: () => void }) {
  const links = useLinkDispatch();
  return (
    <img data-command="link.open"
      className={links ? `${styles.img} ${styles.clickable}` : styles.img}
      src={src}
      alt={alt}
      data-blob-image="ready"
      data-sha256={sha256}
      data-link={links ? `blob:${sha256}` : undefined}
      data-item="image"
      onError={onError}
      onClick={(e) => {
        if (!links || e.currentTarget.closest("a")) return;
        void links.openLink(`blob:${sha256}`, { name: alt.trim() || undefined, ...linkOptions(e) });
      }}
    />
  );
}

function TypedBlob({ sha256, src, alt }: { sha256: string; src: string; alt: string }) {
  const api = useAxe();
  const links = useLinkDispatch();
  const spec = useMemo(() => ({ kind: "blob.meta", sha256 }) as const, [sha256]);
  const snap = useHubView(spec);
  const [broken, setBroken] = useState(false);
  const name = alt.trim() || `blob ${sha256.slice(0, 12)}`;
  const meta = snap?.meta;
  if (!meta) {
    const note = snap?.status !== "error" ? undefined : /not found/i.test(snap.error ?? "") ? "File not found" : "File cannot be read";
    return <BlobNote sha256={sha256} name={name} note={note} state={note ? "missing" : "loading"} />;
  }
  const kind = embedKind(meta.content_type ?? "");
  if (kind === "video" || kind === "audio") return <BlobMedia kind={kind} sha256={sha256} src={src} name={name} />;
  if (kind === "image") {
    // Once more: the server may have been away the first time.
    if (!broken) return <BlobPicture sha256={sha256} src={src} alt={alt} onError={() => setBroken(true)} />;
    return <BlobNote sha256={sha256} name={name} note="Image cannot be shown" state="missing" />;
  }
  return (
    <button data-command="link.open"
      type="button"
      className={`${styles.unavailable} ${styles.file}`}
      aria-label={`Open file ${name}`}
      data-blob-image="file"
      data-sha256={sha256}
      data-item="file"
      data-link={`blob:${sha256}`}
      data-name={name}
      onClick={(e) => {
        if (e.currentTarget.closest("a")) return;
        if (links) void links.openLink(`blob:${sha256}`, { name, ...linkOptions(e) });
        else void api.openPortal(`blob:${sha256}`);
      }}
    >
      <span className={styles.unavailableAlt}>{name}</span>
      <span className={styles.unavailableNote}>{[meta.content_type?.split(";")[0], meta.size === undefined ? "" : formatBytes(meta.size)].filter(Boolean).join(" · ")}</span>
    </button>
  );
}

/** The presets' Markdown `img`, one element type for good: made on each render
 * it would load every image again whenever the doc or task is read again. */
export const canvasMarkdownImg: NonNullable<Components["img"]> = ({ src, alt }) => (
  <CanvasMarkdownImage src={typeof src === "string" ? src : undefined} alt={alt} />
);
