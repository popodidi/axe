/**
 * Bundled `axe.doc` preset (`canvas.component.v1`, Tier 1, read-only per D5).
 *
 * Reuses the web `/d` DocPage structure directly:
 * - Left `Contents` rail (heading tree, active section highlight, collapse toggle)
 *   in wide panes, folding into an accessible collapsible `Contents` disclosure
 *   in narrow panes via `@container canvas-pane`.
 * - Centered Markdown body with heading IDs, internal `#anchor` navigation,
 *   and `axe-blob://` inline images.
 * - Right rail with `Info | Comments` switch, Details, History version picker,
 *   and YAML frontmatter.
 * - All data flows exclusively through `host.hub.subscribe` (`doc.detail`,
 *   `doc.log`, `doc.comments`) — zero per-pane `fetch`.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import type { DocCommentsSnapshot, DocDetailSnapshot, DocLogSnapshot } from "@axe-os/data-hub";
import type { CanvasBoxHost, PaneInstance } from "../../../shared/canvas/contract";
import { useAxe } from "../../api";
import { useWorkspaceStore } from "../../workspace-store";
import { useLinkDispatch } from "../link-context";
import styles from "./doc-preset.module.css";

type TocEntry = { id: string; level: number; depth: number; number: string; text: string };

function slugify(text: string): string {
  return (
    text
      .toLowerCase()
      .trim()
      .replace(/[^\p{L}\p{N}\s_-]/gu, "")
      .replace(/\s+/g, "-") || "section"
  );
}

function splitFrontmatter(raw: string): { meta: [string, string][]; body: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(raw);
  if (!m) return { meta: [], body: raw };
  const meta: [string, string][] = [];
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^([A-Za-z0-9_-]+):\s*(.+)$/.exec(line.trim());
    if (kv) meta.push([kv[1], kv[2].replace(/^["']|["']$/g, "")]);
  }
  return { meta, body: m[2] };
}

function extractHeadings(markdown: string): TocEntry[] {
  const lines = markdown.split(/\r?\n/);
  const raw: { id: string; level: number; text: string }[] = [];
  const seen = new Map<string, number>();
  let inFence = false;
  for (const line of lines) {
    if (/^```/.test(line.trim())) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const m = /^(#{1,3})\s+(.+?)\s*#*$/.exec(line);
    if (!m) continue;
    const level = m[1].length;
    const text = m[2].replace(/\[([^\]]+)\]\([^)]*\)/g, "$1").replace(/[`*_]/g, "").trim();
    const base = slugify(text);
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    raw.push({ id: count ? `${base}-${count}` : base, level, text });
  }
  let hs = raw;
  if (hs.length > 1) {
    const top = Math.min(...hs.map((h) => h.level));
    if (hs[0].level === top && hs.filter((h) => h.level === top).length === 1) {
      hs = hs.slice(1);
    }
  }
  if (hs.length === 0) return [];
  const base = Math.min(...hs.map((h) => h.level));
  const own = hs.some((h) => /^\s*\d+(\.\d+)*[.):]?\s/.test(h.text));
  const counters: number[] = [];
  return hs.map((h) => {
    const depth = Math.min(h.level - base, counters.length);
    counters.length = depth + 1;
    counters[depth] = (counters[depth] ?? 0) + 1;
    return { ...h, depth, number: own ? "" : counters.join(".") };
  });
}

function nodeText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(nodeText).join("");
  if (node && typeof node === "object" && "props" in node) {
    return nodeText((node as { props?: { children?: ReactNode } }).props?.children);
  }
  return "";
}

function formatDate(iso?: string): string {
  if (!iso) return "—";
  const d = new Date(iso);
  return Number.isFinite(d.getTime()) ? d.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : "—";
}

export function DocPreset({ pane, host }: { pane: PaneInstance; host: CanvasBoxHost }) {
  const api = useAxe();
  const workspace = useWorkspaceStore();
  const links = useLinkDispatch();
  const path = String(pane.bindings.path ?? "");
  const version = typeof pane.bindings.version === "string" ? pane.bindings.version : undefined;
  const railTab = pane.config.railTab === "comments" ? "comments" : "info";
  const tocOpen = pane.config.tocOpen !== false;

  const [docSnap, setDocSnap] = useState<DocDetailSnapshot | null>(null);
  const [logSnap, setLogSnap] = useState<DocLogSnapshot | null>(null);
  const [commentsSnap, setCommentsSnap] = useState<DocCommentsSnapshot | null>(null);
  const [activeHeadingId, setActiveHeadingId] = useState<string>("");
  const bodyRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!path) return;
    const unsubDoc = host.hub.subscribe({ kind: "doc.detail", path, ...(version ? { version } : {}) }, (s) => {
      setDocSnap(s);
    });
    const unsubLog = host.hub.subscribe({ kind: "doc.log", path }, (s) => {
      setLogSnap(s);
    });
    const unsubComments = host.hub.subscribe({ kind: "doc.comments", path, ...(version ? { version } : {}) }, (s) => {
      setCommentsSnap(s);
    });
    return () => {
      unsubDoc();
      unsubLog();
      unsubComments();
    };
  }, [host, path, version]);

  useEffect(() => {
    const fileName = path.split("/").pop() || path || "Document";
    if (!docSnap || docSnap.status === "loading" || docSnap.status === "idle") {
      host.setReadiness("loading");
      host.setTitle(fileName);
    } else if (docSnap.status === "error") {
      host.setReadiness("error", docSnap.error ?? "Failed to load document");
      host.setTitle(fileName, { text: "Error", tone: "danger" });
    } else {
      host.setReadiness("ready");
      const shortVer = docSnap.doc?.version ? docSnap.doc.version.slice(0, 7) : undefined;
      host.setTitle(fileName, shortVer ? { text: shortVer, tone: "neutral" } : undefined);
    }
  }, [host, path, docSnap]);

  const doc = docSnap?.doc ?? null;
  const versions = logSnap?.versions ?? [];
  const comments = commentsSnap?.comments?.comments ?? [];

  const { meta, body } = useMemo(() => {
    if (!doc || doc.kind === "folder") return { meta: [] as [string, string][], body: "" };
    return splitFrontmatter(doc.content ?? "");
  }, [doc]);

  const toc = useMemo(() => extractHeadings(body), [body]);

  const jumpToHeading = useCallback((id: string) => {
    const container = bodyRef.current;
    if (!container) return;
    const target = Array.from(container.querySelectorAll<HTMLElement>("h1[id], h2[id], h3[id]")).find((el) => el.id === id);
    if (target) {
      target.scrollIntoView({ behavior: host.reducedMotion ? "auto" : "smooth", block: "start" });
      setActiveHeadingId(id);
    }
  }, [host.reducedMotion]);

  // Track active heading as the pane body scrolls.
  useEffect(() => {
    const el = bodyRef.current;
    const scroller = el?.closest<HTMLElement>("[class*='body']") ?? el;
    if (!scroller || toc.length === 0) return;
    const update = () => {
      const top = scroller.getBoundingClientRect().top;
      let current = toc[0]?.id ?? "";
      for (const h of toc) {
        const node = Array.from(el?.querySelectorAll<HTMLElement>("h1[id], h2[id], h3[id]") ?? []).find((n) => n.id === h.id);
        if (node && node.getBoundingClientRect().top - top <= 80) {
          current = h.id;
        }
      }
      setActiveHeadingId(current);
    };
    update();
    scroller.addEventListener("scroll", update, { passive: true });
    return () => scroller.removeEventListener("scroll", update);
  }, [toc]);

  const setRailTab = (nextTab: "info" | "comments") => {
    workspace.getState().configurePane(pane.paneId, {
      mode: "patch",
      config: { railTab: nextTab },
    });
  };

  const toggleToc = () => {
    workspace.getState().configurePane(pane.paneId, {
      mode: "patch",
      config: { tocOpen: !tocOpen },
    });
  };

  const selectVersion = (nextVersion?: string) => {
    workspace.getState().configurePane(pane.paneId, {
      mode: "replace",
      bindings: nextVersion ? { path, version: nextVersion } : { path },
    });
  };

  if (!docSnap || docSnap.status === "loading" || docSnap.status === "idle") {
    return <div className={styles.stateBox}>Loading {path}…</div>;
  }
  if (docSnap.status === "error" || !doc) {
    return (
      <div className={styles.stateBox} role="alert">
        Unable to open {path}: {docSnap.error ?? "Not found"}
      </div>
    );
  }

  const isOlderVersion = Boolean(version && versions.length > 0 && versions[0].version !== doc.version);
  const headingSeen = new Map<string, number>();
  const nextHeadingId = (children: ReactNode) => {
    const base = slugify(nodeText(children));
    const count = headingSeen.get(base) ?? 0;
    headingSeen.set(base, count + 1);
    return count ? `${base}-${count}` : base;
  };

  const mdComponents: Components = {
    h1: ({ children }) => <h1 id={nextHeadingId(children)}>{children}</h1>,
    h2: ({ children }) => <h2 id={nextHeadingId(children)}>{children}</h2>,
    h3: ({ children }) => <h3 id={nextHeadingId(children)}>{children}</h3>,
    a: ({ href, download, children }) => (
      <a
        href={href}
        onClick={(e) => {
          e.preventDefault();
          if (!href) return;
          if (href.startsWith("#")) {
            jumpToHeading(href.slice(1));
            return;
          }
          if (links) {
            void links.openLink(href, {
              originPaneId: pane.paneId,
              download: Boolean(download),
              onAnchor: jumpToHeading,
            });
          } else {
            void api.openExternal(href);
          }
        }}
      >
        {children}
      </a>
    ),
    img: ({ src, alt }) => {
      const s = typeof src === "string" ? src : "";
      const blobMatch = /\/(?:api\/blobs|b)\/([0-9a-f]{64})/i.exec(s);
      const resolvedSrc = blobMatch ? api.blobUrl(blobMatch[1].toLowerCase()) : s;
      return <img src={resolvedSrc} alt={alt ?? ""} />;
    },
  };

  const renderTocList = () => (
    <nav aria-label="Contents">
      <ol className={styles.tocList}>
        {toc.map((h) => (
          <li key={h.id}>
            <a
              href={`#${encodeURIComponent(h.id)}`}
              className={styles.tocLink}
              data-depth={h.depth}
              aria-current={activeHeadingId === h.id ? "location" : undefined}
              onClick={(e) => {
                e.preventDefault();
                jumpToHeading(h.id);
              }}
            >
              {h.number && <span className={styles.tocNum}>{h.depth ? h.number : `${h.number}.`}</span>}
              <span>{h.text}</span>
            </a>
          </li>
        ))}
      </ol>
    </nav>
  );

  return (
    <div className={styles.root} data-testid={`doc-preset-${pane.paneId}`}>
      <div className={styles.layout} data-toc-collapsed={!tocOpen ? "" : undefined}>
        {toc.length > 0 && (
          <>
            <aside className={styles.tocRail} aria-label="Document contents" data-testid="doc-toc-rail">
              <div className={styles.tocHead}>
                {tocOpen && <span className={styles.tocLabel}>Contents</span>}
                <button
                  type="button"
                  className={styles.tocToggle}
                  aria-pressed={tocOpen}
                  aria-label={tocOpen ? "Collapse contents" : "Expand contents"}
                  onClick={toggleToc}
                >
                  {tocOpen ? "Hide" : "Contents"}
                </button>
              </div>
              {tocOpen && renderTocList()}
            </aside>
            <details className={styles.tocFold} data-testid="doc-toc-fold">
              <summary>Contents</summary>
              {renderTocList()}
            </details>
          </>
        )}

        <article ref={bodyRef} className={styles.body}>
          {isOlderVersion && (
            <div className={styles.notice} role="note">
              <span>Viewing older version {doc.version.slice(0, 7)} (read-only).</span>
              <button type="button" className={styles.linkBtn} onClick={() => selectVersion(undefined)}>
                Current version
              </button>
            </div>
          )}
          {doc.kind === "folder" && Array.isArray(doc.files) ? (
            doc.files.map((f) => (
              <section key={f.path}>
                <h2 className={styles.mono}>{f.path}</h2>
                <ReactMarkdown remarkPlugins={[remarkGfm]} skipHtml components={mdComponents}>
                  {f.content}
                </ReactMarkdown>
              </section>
            ))
          ) : (
            <ReactMarkdown remarkPlugins={[remarkGfm]} skipHtml components={mdComponents}>
              {body}
            </ReactMarkdown>
          )}
        </article>

        <aside className={styles.meta} aria-label="Document metadata">
          <div className={styles.railTabs} role="tablist" aria-label="Document inspector">
            <button
              type="button"
              role="tab"
              aria-selected={railTab === "info"}
              className={styles.railTab}
              onClick={() => setRailTab("info")}
            >
              Info
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={railTab === "comments"}
              className={styles.railTab}
              onClick={() => setRailTab("comments")}
            >
              Comments ({comments.length})
            </button>
          </div>

          {railTab === "info" ? (
            <>
              <section className={styles.group}>
                <h3 className={styles.railLabel}>Details</h3>
                <dl className={styles.facts}>
                  <dt>Path</dt>
                  <dd className={styles.mono}>{doc.path}</dd>
                  <dt>Version</dt>
                  <dd className={styles.mono}>{doc.version.slice(0, 12)}</dd>
                  <dt>Versions</dt>
                  <dd>{versions.length || "—"}</dd>
                  <dt>Updated</dt>
                  <dd>{formatDate(doc.updated_at ?? versions[0]?.at)}</dd>
                </dl>
              </section>

              {versions.length > 0 && (
                <section className={styles.group}>
                  <h3 className={styles.railLabel}>History</h3>
                  <ol className={styles.versions}>
                    {versions.slice(0, 6).map((v, i) => (
                      <li key={v.version} className={styles.versionRow} data-current={v.version === doc.version ? "" : undefined}>
                        <button
                          type="button"
                          className={styles.linkBtn}
                          onClick={() => selectVersion(i === 0 ? undefined : v.version)}
                        >
                          {formatDate(v.at)}
                        </button>
                        <span className={styles.versionMeta}>
                          {v.author || "—"} · <span className={styles.mono}>{v.version.slice(0, 7)}</span>
                        </span>
                        {v.message && <span>{v.message}</span>}
                      </li>
                    ))}
                  </ol>
                </section>
              )}

              {meta.length > 0 && (
                <section className={styles.group}>
                  <h3 className={styles.railLabel}>Frontmatter</h3>
                  <dl className={styles.facts}>
                    {meta.map(([k, v]) => (
                      <div key={k} style={{ display: "contents" }}>
                        <dt>{k}</dt>
                        <dd>{v}</dd>
                      </div>
                    ))}
                  </dl>
                </section>
              )}
            </>
          ) : (
            <section className={styles.group} aria-label="Document comments">
              {comments.length === 0 ? (
                <p className={styles.empty}>No comments on this version (read-only).</p>
              ) : (
                <div className={styles.commentList}>
                  {comments.map((c) => (
                    <div key={c.id} className={styles.commentCard}>
                      <div className={styles.commentHead}>
                        <span>{c.author}</span>
                        <span>{c.state}</span>
                      </div>
                      <div>{c.body}</div>
                    </div>
                  ))}
                </div>
              )}
            </section>
          )}
        </aside>
      </div>
    </div>
  );
}
