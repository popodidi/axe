"use client";
// Shared DocPage presentation layout and metadata rail primitives extracted
// from `web/components/dashboard/doc-page.tsx`, used directly by both Web
// Portal (`/d` DocPage) and Axe Desktop (`axe.doc` canvas preset).
import { useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { tocEntries, type TocEntry } from "../lib/doc-toc";
import { fullDate } from "@axe-os/client-core";
import { Button } from "./button";
import { cx } from "./cx";
import type { HtmlToc } from "./html-doc";
import { TocFold, TocRail, useHeadings, useScrollSpy } from "./toc";
import styles from "./doc-page-layout.module.css";

export type DocRailTab = "info" | "comments";

export type DocHistoryEntry = {
  version: string;
  at?: string;
  author?: string;
  message?: string;
};

/** One line of a long unbroken value (hash, scope, URL) clipped with tooltip. */
export function DocClipped({ text, mono = false }: { text: string; mono?: boolean }) {
  return (
    <span className={cx(styles.clip, mono && styles.mono)} title={text}>
      {text}
    </span>
  );
}

/** Right-rail header: folder path above bold file name, kind + version, optional Export link. */
export function DocRailHeader({
  path,
  kind,
  version,
  exportAction,
}: {
  path: string;
  kind: string;
  version: string;
  exportAction?: ReactNode;
}) {
  const cut = path.lastIndexOf("/") + 1;
  const [dir, name] = [path.slice(0, cut), path.slice(cut)];
  return (
    <header className={styles.head}>
      <span className={styles.path} title={path}>
        {dir && <span className={styles.dir}>{dir}</span>}
        <span className={styles.name}>{name}</span>
      </span>
      <span className={styles.version}>
        {kind} · version <span className={styles.mono}>{version.slice(0, 12)}</span>
      </span>
      {exportAction}
    </header>
  );
}

/** Labelled key/value group in the doc metadata rail (`Details`, `Frontmatter`). */
export function DocRailFacts({
  title,
  label,
  rows,
}: {
  title: string;
  label: string;
  rows: [string, ReactNode][];
}) {
  return (
    <section className={styles.group}>
      <h2 className={styles.railLabel}>{title}</h2>
      <dl className={styles.facts} aria-label={label}>
        {rows.map(([k, v]) => (
          <div key={k} className={styles.fact}>
            <dt>{k}</dt>
            <dd>{v}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

const HISTORY_FIRST = 5;

/** Read-only doc history timeline matching web `/d` `DocHistory` (without Next.js router). */
export function DocHistoryList({
  versions,
  shown,
  onSelectVersion,
}: {
  versions: DocHistoryEntry[];
  shown: string | null;
  onSelectVersion: (version: string | undefined) => void;
}) {
  const [all, setAll] = useState(false);
  const list = all ? versions : versions.slice(0, HISTORY_FIRST);
  return (
    <section className={styles.group}>
      <h2 className={styles.railLabel}>History</h2>
      <div className={styles.history}>
        <ol className={styles.versions} aria-label="Doc history">
          {list.map((v, i) => {
            const open = shown === v.version;
            return (
              <li key={v.version} className={cx(styles.entry, open && styles.open)}>
                <span className={styles.when}>
                  <button
                    type="button"
                    className={styles.whenBtn}
                    aria-current={open ? "page" : undefined}
                    title={v.version}
                    onClick={() => onSelectVersion(i === 0 ? undefined : v.version)}
                  >
                    {fullDate(v.at)}
                  </button>
                  {i === 0 && <span className={styles.tag}>current</span>}
                </span>
                <span className={styles.who}>
                  {v.author || "—"} · <span className={styles.mono}>{v.version.slice(0, 7)}</span>
                </span>
                {v.message && <span className={styles.why}>{v.message}</span>}
              </li>
            );
          })}
        </ol>
        {versions.length > HISTORY_FIRST && (
          <Button variant="link" onClick={() => setAll(!all)}>
            {all ? "Show fewer" : `Show all ${versions.length} versions`}
          </Button>
        )}
      </div>
    </section>
  );
}

/** Read-only banner over an older doc version. */
export function DocOldVersionNotice({
  version,
  onCurrent,
}: {
  version: DocHistoryEntry;
  onCurrent: () => void;
}) {
  return (
    <div className={styles.notice} role="note" aria-label="Older version">
      <span>
        An older version
        {version.at ? `, ${fullDate(version.at)}` : ""}
        {version.author ? ` by ${version.author}` : ""}. Read only.
      </span>
      <button type="button" className={styles.whenBtn} onClick={onCurrent}>
        Current version
      </button>
    </div>
  );
}

const NO_ENTRIES: TocEntry[] = [];

export function DocPageLayout({
  meta,
  railTop,
  railTab,
  markdown,
  htmlToc,
  page = false,
  bodyKey,
  containerMode = "viewport",
  readingMode = false,
  scrollBox,
  tocMin,
  tocPinned,
  onTocPinnedChange,
  onJumpHeading,
  resizer,
  children,
}: {
  meta: ReactNode;
  railTop?: ReactNode;
  railTab: DocRailTab;
  markdown: boolean;
  htmlToc?: HtmlToc | null;
  /** The body is an HTML page that scrolls in its own frame: in a narrow pane
   * the metadata above it folds away, so the page fills the pane. */
  page?: boolean;
  bodyKey: string;
  containerMode?: "viewport" | "pane";
  readingMode?: boolean;
  scrollBox?: RefObject<HTMLElement | null>;
  tocMin?: number;
  tocPinned?: boolean;
  onTocPinnedChange?: (pinned: boolean) => void;
  onJumpHeading?: (id: string) => void;
  resizer?: ReactNode;
  children: ReactNode;
}) {
  const body = useRef<HTMLElement>(null);
  const headings = useHeadings(body, bodyKey, markdown);
  const entries = useMemo(() => tocEntries(headings, tocMin), [headings, tocMin]);

  useEffect(() => {
    if (containerMode !== "viewport") return;
    const id = decodeURIComponent(location.hash.slice(1));
    if (id && headings.length) document.getElementById(id)?.scrollIntoView();
  }, [containerMode, headings]);

  const spied = useScrollSpy(htmlToc ? NO_ENTRIES : entries, scrollBox, body);
  const toc = htmlToc
    ? { entries: htmlToc.entries, active: htmlToc.active, onJump: htmlToc.jump }
    : { entries, active: spied, onJump: onJumpHeading };
  const shown = toc.entries.length > 0;

  return (
    <div
      className={cx(styles.layout, shown && styles.withToc)}
      data-container={containerMode}
      data-reading-mode={readingMode ? "" : undefined}
      data-page={page ? "" : undefined}
    >
      <TocRail
        {...toc}
        fixed
        pinned={readingMode ? false : tocPinned}
        onPinnedChange={onTocPinnedChange}
        className={styles.tocRail}
      />
      <TocFold {...toc} className={styles.tocFold} />
      {page && (
        // Opens the metadata after it (doc-page-layout.module.css).
        <details className={styles.metaFold}>
          <summary>Details</summary>
        </details>
      )}
      {resizer}
      <aside
        className={styles.meta}
        aria-label="Doc metadata"
        aria-hidden={readingMode || undefined}
        data-rail-tab={railTab}
        inert={readingMode}
      >
        <div className={styles.metaInner}>
          {railTop && <div className={styles.railSlot}>{railTop}</div>}
          <div className={styles.info}>{meta}</div>
        </div>
      </aside>
      <article ref={body} className={styles.body} data-pane-flex="" data-find-root="">
        {children}
      </article>
    </div>
  );
}
