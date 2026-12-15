import { docPath, docPathFromUrl } from "./doc-link";
import { safeLink } from "./model";
import { storeLink, type StoreLink } from "./store";
export type ArtifactReference = {
  type: string;
  name: string;
  source: string;
  href: string | undefined;
  // Set for signed axe store links (`/b/<sha256>/<name>?exp=..&sig=..`).
  blob?: StoreLink;
  // Set for store doc links: the doc's path.
  doc?: string;
};
const RELATIVE = "http://relative.invalid";
// The store doc a reference names, or "": the typed ref `doc:<path>`
// (crates/axe-core/src/refs.rs), or a doc link, `/d/<path>` or the older
// `/doc?path=<path>`, relative or on `origin`, the server the portal reads.
// A doc link on another host is that host's doc, not this store's.
export function storeDoc(value: string, origin = ""): string {
  const v = value.trim();
  if (v.startsWith("doc:")) return v.slice(4).split("/").filter(Boolean).join("/");
  let url: URL;
  let own: string;
  try {
    url = new URL(v, RELATIVE);
    own = origin ? new URL(origin).origin : "";
  } catch {
    return "";
  }
  if (url.origin === RELATIVE ? !v.startsWith("/") : url.origin !== own) return "";
  if (url.pathname === "/doc")
    return (url.searchParams.get("path") || "").split("/").filter(Boolean).join("/");
  return docPathFromUrl(url.pathname);
}
// Labels describe only the recorded URL; never infer external titles or status.
// `origin` is the server the portal reads, whose doc links preview as docs.
export function artifactReference(value: string, origin = ""): ArtifactReference {
  const href = safeLink(value);
  const doc = storeDoc(value, origin);
  if (doc)
    return {
      type: "Doc",
      name: doc,
      source: href ? new URL(href).hostname : "store",
      href: href || (origin ? new URL(origin).origin : "") + docPath(doc),
      doc,
    };
  if (!href)
    return {
      type: "Reference",
      name: value || "Empty reference",
      source: "—",
      href,
    };
  const url = new URL(href);
  const parts = url.pathname.split("/").filter(Boolean);
  const source = url.hostname;
  const blob = storeLink(href);
  if (blob)
    return {
      type: "Store",
      name: blob.name || `blob ${blob.sha256.slice(0, 12)}`,
      source,
      href,
      blob,
    };
  const repo = parts.slice(0, 2).join("/");
  if (
    source === "github.com" &&
    parts[2] === "pull" &&
    /^\d+$/.test(parts[3] || "")
  )
    return { type: "PR", name: `PR #${parts[3]} · ${repo}`, source, href };
  if (
    source === "github.com" &&
    parts[2] === "actions" &&
    parts[3] === "runs" &&
    /^\d+$/.test(parts[4] || "")
  )
    return { type: "CI", name: `CI run ${parts[4]} · ${repo}`, source, href };
  const record =
    url.searchParams.get("record") ||
    (parts[0] === "record" ? parts[1] : undefined);
  if (
    (source.endsWith(".larksuite.com") || source.endsWith(".feishu.cn")) &&
    record
  )
    return { type: "Lark", name: `Lark record ${record}`, source, href };
  let filename = parts.at(-1) || "";
  try {
    filename = decodeURIComponent(filename);
  } catch {
    /* Keep malformed encodings readable and lossless. */
  }
  if (/\.[a-z0-9]{1,10}$/i.test(filename))
    return { type: "File", name: filename, source, href };
  return { type: "Link", name: value, source, href };
}
