// A blob embedded in markdown by its sha256: `![alt](blob:<sha256>)`. The
// doc keeps only the sha; the page reads the blob from the server's own
// `/api/blobs/<sha>` with the viewer's read session (lib/store.ts), so the
// embed never expires. Other renderers show the alt text.

const EMBED = /^blob:([0-9a-fA-F]{64})$/;

// The sha256 of a `blob:<sha256>` URL, lower case, or undefined.
export function blobEmbedSha(url: string | undefined): string | undefined {
  return url?.trim().match(EMBED)?.[1].toLowerCase();
}

// The same-origin URL the page reads an embedded blob from.
export function blobApiUrl(base: string, sha: string) {
  return `${base}/api/blobs/${sha}`;
}

export type EmbedKind = "image" | "video" | "audio" | "pdf" | "file";

// How an embed previews, by the stored content type.
export function embedKind(contentType: string): EmbedKind {
  const ct = contentType.split(";")[0].trim().toLowerCase();
  if (ct.startsWith("image/")) return "image";
  if (ct.startsWith("video/")) return "video";
  if (ct.startsWith("audio/")) return "audio";
  if (ct === "application/pdf") return "pdf";
  return "file";
}

export type EmbedMeta = { type: string; size?: number };

// The blob's content type and size from a one-byte range read, or
// "missing" when it is not stored or the session may not read it.
export async function probeBlob(
  base: string,
  sha: string,
  signal?: AbortSignal,
): Promise<EmbedMeta | "missing"> {
  const r = await fetch(blobApiUrl(base, sha), {
    headers: { Range: "bytes=0-0" },
    signal,
  });
  // Only the head is needed.
  r.body?.cancel().catch(() => {});
  if (!r.ok) return "missing";
  const total = r.headers.get("content-range")?.match(/\/(\d+)$/)?.[1];
  const length = r.status === 200 ? r.headers.get("content-length") : null;
  const size = Number(total ?? length ?? NaN);
  return {
    type: r.headers.get("content-type") || "",
    size: Number.isFinite(size) ? size : undefined,
  };
}
