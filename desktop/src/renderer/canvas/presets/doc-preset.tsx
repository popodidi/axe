/**
 * Bundled `axe.doc` preset (`canvas.widget.v1`, Tier 1, read-only per D5).
 *
 * Directly reuses the shared web `/d` DocPage presentation primitives from
 * `@axe-os/ui` (`DocPageLayout` with `TocRail` + `TocFold`, `DocRailHeader`,
 * `DocRailFacts`, `DocHistoryList`, `DocOldVersionNotice`, `DocClipped`,
 * `Tabs`, `splitFrontmatter`, `formatBytes`, `fullDate`, `slugify`).
 *
 * All data flows exclusively through `host.hub.subscribe` (`doc.detail`,
 * `doc.log`, `doc.comments`) — zero per-pane `fetch`.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { Components } from "react-markdown";
import {
  Alert,
  DocClipped,
  DocHistoryList,
  docKind,
  DocOldVersionNotice,
  DocPageLayout,
  DocRailFacts,
  DocRailHeader,
  formatBytes,
  fullDate,
  imageSrc,
  Markdown,
  Skeleton,
  slugify,
  splitFrontmatter,
  Tabs,
  type DocRailTab,
} from "@axe-os/ui";
import type { DocCommentsSnapshot, DocDetailSnapshot, DocLogSnapshot } from "@axe-os/data-hub";
import type { CanvasBoxHost, PaneInstance } from "../../../shared/canvas/contract";
import { useAxe } from "../../api";
import { useWorkspaceStore } from "../../workspace-store";
import { linkOptions } from "../../link-router";
import { useLinkDispatch } from "../link-context";
import { CANVAS_MARKDOWN_ALLOW, CanvasMarkdownImage, canvasMarkdownUrlTransform } from "../markdown-media";
import { CodeViewer } from "./code-viewer";
import styles from "./doc-preset.module.css";

function nodeText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(nodeText).join("");
  if (node && typeof node === "object" && "props" in node) {
    return nodeText((node as { props?: { children?: ReactNode } }).props?.children);
  }
  return "";
}

export function DocPreset({ pane, host }: { pane: PaneInstance; host: CanvasBoxHost }) {
  const api = useAxe();
  const workspace = useWorkspaceStore();
  const links = useLinkDispatch();
  const path = String(pane.bindings.path ?? "");
  const version = typeof pane.bindings.version === "string" ? pane.bindings.version : undefined;
  const railTab: DocRailTab = pane.config.railTab === "comments" ? "comments" : "info";
  const tocOpen = pane.config.tocOpen !== false;
  const readingMode = pane.config.readingMode === true;
  const codeWrap = pane.config.codeWrap === true;

  const [docSnap, setDocSnap] = useState<DocDetailSnapshot | null>(null);
  const [logSnap, setLogSnap] = useState<DocLogSnapshot | null>(null);
  const [commentsSnap, setCommentsSnap] = useState<DocCommentsSnapshot | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const scrollBoxRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const el = rootRef.current;
    scrollBoxRef.current = el?.closest<HTMLElement>("[data-pane-body]") ?? null;
  }, [docSnap?.doc?.version]);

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
    const title = path || "Document";
    if (!docSnap || docSnap.status === "loading" || docSnap.status === "idle") {
      host.setReadiness("loading");
      host.setTitle(title);
    } else if (docSnap.status === "error") {
      host.setReadiness("error", docSnap.error ?? "Failed to load document");
      host.setTitle(title, { text: "Error", tone: "danger" });
    } else {
      host.setReadiness("ready");
      host.setTitle(title);
    }
  }, [host, path, docSnap]);

  const doc = docSnap?.doc ?? null;
  const versions = logSnap?.versions ?? [];
  const comments = commentsSnap?.comments?.comments ?? [];

  const singleKind = useMemo(() => {
    if (!doc || doc.kind === "folder") return null;
    return docKind(doc.path, doc.content ?? "", doc.content_type);
  }, [doc]);

  const isMarkdown = useMemo(() => {
    if (!doc) return false;
    if (doc.kind === "folder" && Array.isArray(doc.files)) {
      return doc.files.some((f) => docKind(f.path || doc.path, f.content) === "markdown");
    }
    return singleKind === "markdown";
  }, [doc, singleKind]);

  const split = useMemo(() => {
    if (!doc || doc.kind === "folder" || singleKind !== "markdown") return null;
    return splitFrontmatter(doc.content ?? "");
  }, [doc, singleKind]);

  const jumpToHeading = useCallback(
    (id: string) => {
      const container = rootRef.current;
      if (!container) return;
      const target = Array.from(container.querySelectorAll<HTMLElement>("h1[id], h2[id], h3[id]")).find((el) => el.id === id);
      if (target) {
        target.scrollIntoView({ behavior: host.reducedMotion ? "auto" : "smooth", block: "start" });
      }
    },
    [host.reducedMotion],
  );

  const configure = useCallback(
    (patch: { mode: "patch" | "replace"; config?: Record<string, unknown>; bindings?: Record<string, unknown> }) => {
      if (host.configurePane) host.configurePane(patch);
      else workspace.getState().configurePane(pane.paneId, patch);
    },
    [host, pane.paneId, workspace],
  );

  const setRailTab = (nextTab: DocRailTab) => {
    configure({
      mode: "patch",
      config: { railTab: nextTab },
    });
  };

  const setTocOpen = (nextOpen: boolean) => {
    configure({
      mode: "patch",
      config: readingMode && nextOpen ? { tocOpen: true, readingMode: false } : { tocOpen: nextOpen },
    });
  };

  const setCodeWrap = useCallback(
    (nextWrap: boolean) => {
      configure({
        mode: "patch",
        config: { codeWrap: nextWrap },
      });
    },
    [configure],
  );

  const selectVersion = (nextVersion?: string) => {
    configure({
      mode: "replace",
      bindings: nextVersion ? { path, version: nextVersion } : { path },
    });
  };

  const bodyText = split ? split.body : doc?.content ?? "";

  const renderedProse = useMemo(() => {
    if (!doc) return null;
    const headingSeen = new Map<string, number>();
    const nextHeadingId = (children: ReactNode) => {
      const base = slugify(nodeText(children));
      const count = headingSeen.get(base) ?? 0;
      headingSeen.set(base, count + 1);
      return count ? `${base}-${count}` : base;
    };

    const mdComponents: Omit<Components, "pre" | "code" | "blockquote"> = {
      h1: ({ children }) => <h1 id={nextHeadingId(children)}>{children}</h1>,
      h2: ({ children }) => <h2 id={nextHeadingId(children)}>{children}</h2>,
      h3: ({ children }) => <h3 id={nextHeadingId(children)}>{children}</h3>,
      a: ({ href, download, children }) => (
        <a data-command="link.open"
          data-control="link"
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
                download: Boolean(download),
                onAnchor: jumpToHeading,
                ...linkOptions(e),
              });
            } else {
              void api.openExternal(href);
            }
          }}
        >
          {children}
        </a>
      ),
      img: ({ src, alt }) => (
        <CanvasMarkdownImage
          src={typeof src === "string" ? src : undefined}
          alt={alt}
        />
      ),
    };

    const renderFileBody = (filePath: string, content: string, contentType?: string, markdownText?: string) => {
      const kind = docKind(filePath, content, contentType);
      if (kind === "markdown") {
        return (
          <div data-doc-kind="markdown">
            <Markdown
              body={markdownText ?? content}
              document
              skipHtml
              urlTransform={canvasMarkdownUrlTransform}
              allow={CANVAS_MARKDOWN_ALLOW}
              components={mdComponents}
            />
          </div>
        );
      }
      if (kind === "code" || kind === "html") {
        return (
          <CodeViewer
            source={content}
            path={filePath}
            contentType={contentType}
            mode="code"
            wrap={codeWrap}
            onWrapChange={setCodeWrap}
          />
        );
      }
      if (kind === "image") {
        const src = imageSrc(filePath, content, contentType);
        if (src) {
          return <img className={styles.image} src={src} alt={filePath} data-doc-kind="image" />;
        }
      }
      if (kind === "binary") {
        return (
          <p className={styles.binaryNotice} data-doc-kind="binary">
            Binary content, no inline preview.
          </p>
        );
      }
      return (
        <CodeViewer
          source={content}
          path={filePath}
          contentType={contentType}
          mode="text"
          wrap={codeWrap}
          onWrapChange={setCodeWrap}
        />
      );
    };

    if (doc.kind === "folder" && Array.isArray(doc.files)) {
      return (
        <div className={styles.folderFiles}>
          {doc.files.map((f) => (
            <section key={f.path} className={styles.folderSection}>
              <h2 className={styles.fileName}>{f.path}</h2>
              {renderFileBody(f.path || doc.path, f.content)}
            </section>
          ))}
        </div>
      );
    }
    return renderFileBody(doc.path, doc.content ?? "", doc.content_type, bodyText);
  }, [api, bodyText, codeWrap, doc, jumpToHeading, links, setCodeWrap]);

  if (!docSnap || docSnap.status === "loading" || docSnap.status === "idle") {
    return (
      <div className={styles.stateBox}>
        <Skeleton label={`Opening ${path}…`} lines={3} />
      </div>
    );
  }
  if (docSnap.status === "error" || !doc) {
    return (
      <div className={styles.stateBox}>
        <Alert>
          Unable to open {path}: {docSnap.error ?? "Not found"}
        </Alert>
      </div>
    );
  }

  const oldVersion =
    version && versions.length > 0 && versions[0].version !== doc.version
      ? versions.find((v) => v.version === doc.version) ?? { version: doc.version }
      : null;

  return (
    <div ref={rootRef} className={styles.root} data-testid={`doc-preset-${pane.paneId}`}>
      <DocPageLayout
        containerMode="pane"
        readingMode={readingMode}
        scrollBox={scrollBoxRef}
        markdown={isMarkdown}
        bodyKey={`${doc.path}:${doc.version}`}
        tocMin={2}
        tocPinned={tocOpen}
        onTocPinnedChange={setTocOpen}
        onJumpHeading={jumpToHeading}
        railTab={railTab}
        railTop={
          <>
            <Tabs data-command="pane.press"
              aria-label="Document inspector"
              tabs={["Info", comments.length > 0 ? `Comments (${comments.length})` : "Comments"]}
              value={railTab === "comments" ? (comments.length > 0 ? `Comments (${comments.length})` : "Comments") : "Info"}
              onChange={(next) => {
                setRailTab(next.startsWith("Comments") ? "comments" : "info");
              }}
            />
            {railTab === "comments" && (
              <div className={styles.commentsPanel} aria-label="Document comments">
                {comments.length === 0 ? (
                  <p className={styles.empty}>No comments on this version (read-only).</p>
                ) : (
                  comments.map((c) => (
                    <div key={c.id} className={styles.commentCard}>
                      <div className={styles.commentHead}>
                        <span>{c.author}</span>
                        <span>{c.state}</span>
                      </div>
                      <div>{c.body}</div>
                    </div>
                  ))
                )}
              </div>
            )}
          </>
        }
        meta={
          <>
            <DocRailHeader path={doc.path} kind={doc.kind} version={doc.version} />
            <DocRailFacts
              title="Details"
              label="Doc details"
              rows={[
                ["Version", <DocClipped key="v" text={doc.version} mono />],
                [
                  "Versions",
                  versions.length
                    ? `${versions.length} · first ${fullDate(versions[versions.length - 1]?.at)}`
                    : "—",
                ],
                ["Size", doc.size !== undefined ? formatBytes(doc.size) : "—"],
                ["Updated", fullDate(doc.updated_at ?? versions[0]?.at)],
              ]}
            />
            {versions.length > 0 && (
              <DocHistoryList
                versions={versions}
                shown={doc.version}
                onSelectVersion={selectVersion}
              />
            )}
            {split && split.meta.length > 0 && (
              <DocRailFacts
                title="Frontmatter"
                label="Frontmatter"
                rows={split.meta.map(([k, v]) => [
                  k,
                  /\s/.test(v) ? v : <DocClipped key={k} text={v} />,
                ])}
              />
            )}
          </>
        }
      >
        {oldVersion && (
          <DocOldVersionNotice version={oldVersion} onCurrent={() => selectVersion(undefined)} />
        )}
        {renderedProse}
      </DocPageLayout>
    </div>
  );
}
