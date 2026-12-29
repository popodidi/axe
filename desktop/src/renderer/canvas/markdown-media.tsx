/**
 * Safe Markdown URL transformation and authenticated store-blob image rendering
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
 */
import { useState } from "react";
import { defaultUrlTransform, type Components } from "react-markdown";
import type { MarkdownAllow } from "@axe-os/ui";
import { canonicalOrigin, isActiveServerBlobOrigin } from "../../shared/browser";
import { parseRef, REF_KINDS } from "@axe-os/client-core";
import { useAxe } from "../api";
import { useProfileId } from "../draft-store";
import { useConnection } from "../use-connection";
import { linkOptions } from "../link-router";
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
  const links = useLinkDispatch();

  const resolved = resolveMarkdownImage(src, conn.serverUrl, (sha) => api.blobUrl(sha));
  const instanceKey = resolved.kind === "invalid" ? "" : `${profileId}:${resolved.src}`;
  const [failedKey, setFailedKey] = useState<string | null>(null);
  const failed = instanceKey !== "" && failedKey === instanceKey;
  const altText = (alt ?? "").trim();

  if (resolved.kind === "invalid") {
    const label = altText || "Unavailable image";
    return (
      <span
        className={styles.unavailable}
        role="img"
        aria-label={label}
        data-blob-image="invalid"
      >
        <span className={styles.unavailableAlt}>{label}</span>
        <span className={styles.unavailableNote}>Unsupported image source</span>
      </span>
    );
  }

  if (failed) {
    const label =
      altText || (resolved.kind === "blob" ? `blob ${resolved.sha256.slice(0, 12)}` : "Unavailable image");
    return (
      <span
        className={styles.unavailable}
        role="img"
        aria-label={label}
        data-blob-image={resolved.kind === "blob" ? "missing" : "error"}
        data-sha256={resolved.kind === "blob" ? resolved.sha256 : undefined}
        title={resolved.kind === "blob" ? resolved.sha256 : undefined}
      >
        <span className={styles.unavailableAlt}>{label}</span>
        <span className={styles.unavailableNote}>Image unavailable</span>
      </span>
    );
  }

  if (resolved.kind === "blob") {
    return (
      <img data-command="link.open"
        key={instanceKey}
        className={links ? `${styles.img} ${styles.clickable}` : styles.img}
        src={resolved.src}
        alt={alt ?? ""}
        data-blob-image="ready"
        data-sha256={resolved.sha256}
        data-link={links ? `blob:${resolved.sha256}` : undefined}
        data-item="image"
        onError={() => setFailedKey(instanceKey)}
        onClick={(e) => {
          if (!links || e.currentTarget.closest("a")) return;
          void links.openLink(`blob:${resolved.sha256}`, {
            name: altText || undefined,
            ...linkOptions(e),
          });
        }}
      />
    );
  }

  return (
    <img
      key={instanceKey}
      className={styles.img}
      src={resolved.src}
      alt={alt ?? ""}
      onError={() => setFailedKey(instanceKey)}
    />
  );
}

/** The presets' Markdown `img`, one element type for good: made on each render
 * it would load every image again whenever the doc or task is read again. */
export const canvasMarkdownImg: NonNullable<Components["img"]> = ({ src, alt }) => (
  <CanvasMarkdownImage src={typeof src === "string" ? src : undefined} alt={alt} />
);
