// Shared store viewer helpers used by both Web Portal (web/lib/store.ts,
// web/components/dashboard/store-viewer.tsx) and Axe Desktop bundled presets.

export type PreviewKind = "image" | "html" | "markdown" | "text" | "download";

/** How the viewer shows a blob: by content type, else by file extension. */
export function previewKind(contentType: string, name = ""): PreviewKind {
  const ct = (contentType.split(";")[0] ?? "").trim().toLowerCase();
  const ext = (name.match(/\.([a-z0-9]{1,10})$/i)?.[1] || "").toLowerCase();
  if (ct === "text/html" || (!ct && ["html", "htm"].includes(ext))) return "html";
  if (ct === "text/markdown" || ext === "md") return "markdown";
  if (ct.startsWith("image/")) return "image";
  if (
    ct.startsWith("text/") ||
    ["application/json", "application/x-ndjson", "application/xml"].includes(ct)
  ) {
    return "text";
  }
  if (!ct || ct === "application/octet-stream") {
    if (["png", "jpg", "jpeg", "gif", "webp", "svg"].includes(ext)) return "image";
    if (["html", "htm"].includes(ext)) return "html";
    if (["txt", "log", "json", "csv", "tsv", "yaml", "yml", "toml", "diff", "patch"].includes(ext)) {
      return "text";
    }
  }
  return "download";
}

export type EmbedKind = "image" | "video" | "audio" | "pdf" | "file";

/** How a blob embedded in Markdown previews, by its stored content type. */
export function embedKind(contentType: string): EmbedKind {
  const ct = (contentType.split(";")[0] ?? "").trim().toLowerCase();
  if (ct.startsWith("image/")) return "image";
  if (ct.startsWith("video/")) return "video";
  if (ct.startsWith("audio/")) return "audio";
  if (ct === "application/pdf") return "pdf";
  return "file";
}

/** Text previews stop here; larger files download. */
export const TEXT_PREVIEW_BYTES = 1024 * 1024;

export function formatBytes(n: number) {
  if (!Number.isFinite(n) || n < 0) return "—";
  if (n < 1024) return `${n} B`;
  const units = ["KiB", "MiB", "GiB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[i]}`;
}

/** A full local timestamp, or a dash. */
export function fullDate(s?: string | number) {
  if (s === undefined || s === "") return "—";
  const d = new Date(s);
  return Number.isFinite(d.getTime())
    ? d.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })
    : "—";
}

/**
 * A markdown doc's leading YAML frontmatter (`---` ... `---`) as key/value
 * rows, and the body after it. Only top-level `key: value` lines become rows;
 * indented or list lines continue the previous value.
 */
export function splitFrontmatter(text: string): {
  meta: [string, string][];
  body: string;
} {
  const m = text.match(/^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/);
  if (!m) return { meta: [], body: text };
  const meta: [string, string][] = [];
  for (const line of (m[1] ?? "").split(/\r?\n/)) {
    const kv = line.match(/^([A-Za-z0-9_][\w .-]*?)\s*:\s?(.*)$/);
    if (kv && kv[1] !== undefined && kv[2] !== undefined) {
      meta.push([kv[1], unquote(kv[2].trim())]);
    } else if (line.trim() && meta.length) {
      const last = meta[meta.length - 1];
      if (!last) continue;
      const item = line.trim().replace(/^-\s*/, "");
      last[1] = last[1] ? `${last[1]}, ${unquote(item)}` : unquote(item);
    }
  }
  return { meta, body: text.slice(m[0].length) };
}

function unquote(s: string) {
  return /^(["']).*\1$/.test(s) ? s.slice(1, -1) : s;
}
