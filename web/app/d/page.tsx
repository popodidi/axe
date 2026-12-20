"use client";
// A doc on its own page, the doc's share link: `/d/<doc path>`, with
// `?server=` for a standalone build pointed at another axe server. The
// server serves this page for every `/d/...` path (crates/axe-server/src/web.rs)
// and answers an old `/doc?path=<path>&...` link with a 308 to it. The doc
// shows whole, with metadata and contents rails, and scrolls with the window
// (components/dashboard/doc-page.tsx). The Axe OS wordmark at the top left
// goes to the portal; the theme toggle is the portal's
// (components/ui/theme-toggle.tsx), on the same saved choice; a single
// doc's Comments button sits beside it (doc-comments.tsx, `navSlot`).
// `?version=<v>` opens an older version; `?diff=1` (optional `&from=`,
// `&to=`) shows the changes between two (components/dashboard/doc-history.tsx).
import { Suspense, useState } from "react";
import { useSearchParams } from "next/navigation";
import { DocPage } from "../../components/dashboard/doc-page";
import type { DocView } from "../../components/dashboard/doc-history";
import { docPath, docPathFromUrl } from "../../lib/doc-link";
import styles from "../../components/dashboard/doc-page.module.css";
import { Alert, AppMark, Skeleton, ThemeToggle, Wordmark } from "../../components/ui";

function DocRoute() {
  const p = useSearchParams();
  // The top bar's slot for the doc's Comments button.
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  const path = typeof location === "undefined" ? "" : docPathFromUrl(location.pathname);
  const server = p.get("server");
  const base = (server || (typeof location === "undefined" ? "" : location.origin)).replace(
    /\/+$/,
    "",
  );
  const view: DocView = {
    version: p.get("version") || undefined,
    diff: p.get("diff")
      ? { from: p.get("from") || undefined, to: p.get("to") || undefined }
      : undefined,
  };
  // The same page for another view of this doc, on the same server.
  const href = (v: DocView) => {
    const q = new URLSearchParams();
    if (server) q.set("server", server);
    if (v.version) q.set("version", v.version);
    if (v.diff) {
      q.set("diff", "1");
      if (v.diff.from) q.set("from", v.diff.from);
      if (v.diff.to) q.set("to", v.diff.to);
    }
    const s = q.toString();
    return s ? `${docPath(path)}?${s}` : docPath(path);
  };
  const home = server ? `/?${new URLSearchParams({ server })}` : "/";
  return (
    <main className={styles.page} data-doc-page>
      {/* The logo and wordmark back to the portal at the top left; the doc's
          Comments button and the portal's day/night toggle at the top
          right. */}
      <div className={styles.bar} data-doc-bar>
        <a href={home} className={styles.home} aria-label="Axe OS home">
          <AppMark />
          <Wordmark />
        </a>
        <div className={styles.barEnd}>
          <span ref={setSlot} className={styles.slot} />
          <ThemeToggle />
        </div>
      </div>
      {path ? (
        <DocPage base={base} path={path} view={view} href={href} navSlot={slot} />
      ) : (
        <Alert>No doc path given.</Alert>
      )}
    </main>
  );
}

export default function Page() {
  return (
    <Suspense fallback={<Skeleton label="Loading doc…" lines={6} />}>
      <DocRoute />
    </Suspense>
  );
}
