// A doc's full page is `/d/<doc path>` (app/d, crates/axe-core/src/doc.rs
// `page_path`): each path segment percent-encoded, slashes kept.
export function docPath(path: string): string {
  const segs = path.split("/").filter(Boolean).map(encodeURIComponent);
  return segs.length ? `/d/${segs.join("/")}` : "/d";
}

/** The doc path a `/d/...` URL path names, or "" for none. */
export function docPathFromUrl(pathname: string): string {
  const [first, ...rest] = pathname.split("/").filter(Boolean);
  if (first !== "d") return "";
  return rest
    .map((s) => {
      try {
        return decodeURIComponent(s);
      } catch {
        return s;
      }
    })
    .join("/");
}
