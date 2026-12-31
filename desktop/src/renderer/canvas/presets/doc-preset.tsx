/** Bundled axe.doc. Reads use the hub. Only the app renderer can write comments. */
import { useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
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
  HtmlDoc,
  fullDate,
  imageSrc,
  Markdown,
  Skeleton,
  slugify,
  splitFrontmatter,
  DocComments,
  type CommentClient,
  type DocRailTab,
  type HtmlFind,
  type HtmlToc,
} from "@axe-os/ui";
import type { DocCommentsSnapshot, DocDetailSnapshot, DocLogSnapshot } from "@axe-os/data-hub";
import type { CanvasBoxHost, PaneInstance } from "@axe-os/client-core";
import { unwrap, useAxe } from "../../api";
import { useFindSource, usePageFind } from "../../find/find";
import { useWorkspaceStore } from "../../workspace-store";
import { linkOptions } from "../../link-router";
import { useLinkDispatch } from "../link-context";
import { CANVAS_MARKDOWN_ALLOW, canvasMarkdownImg, canvasMarkdownUrlTransform } from "../markdown-media";
import { useHtmlFrameHost } from "../html-host";
import { useProfileId } from "../../draft-store";
import { PanePanelContext } from "../pane-frame";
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
  const client = useMemo<CommentClient>(() => {
    const write = async (input: Parameters<typeof api.docComment>[0]) => {
      const result = await unwrap(api.docComment(input));
      if (!("id" in result)) throw new Error("Expected a comment");
      return result;
    };
    return {
      add: (path, version, kind, anchor, body) =>
        write({ op: "add", path, version, body, anchor: kind === "line" ? anchor : undefined }),
      action: (id, op, body) => write(op === "reply" ? { op, id, body } : { op, id }),
      remove: async (id, reply) => {
        const result = await unwrap(api.docComment({ op: "delete", id, reply }));
        if ("wake" in result) throw new Error("Expected a deletion");
        return result;
      },
      bots: () => unwrap(api.listBots()),
      ask: (bot, note) => unwrap(api.docComment({ op: "ask", bot, note })),
      errorText: (error) => error instanceof Error ? error.message : String(error),
    };
  }, [api]);
  const panel = useContext(PanePanelContext);
  const profile = useProfileId();
  const [railSlot, setRailSlot] = useState<HTMLDivElement | null>(null);
  const [navSlot, setNavSlot] = useState<HTMLDivElement | null>(null);
  const [server, setServer] = useState("");
  useEffect(() => {
    void api.getState().then((state) => setServer(state.serverUrl ?? ""));
  }, [api]);
  const workspace = useWorkspaceStore();
  const links = useLinkDispatch();
  const htmlHost = useHtmlFrameHost();
  const [htmlToc, setHtmlToc] = useState<HtmlToc | null>(null);
  const [htmlFind, setHtmlFind] = useState<HtmlFind | null>(null);
  const path = String(pane.bindings.path ?? "");
  const version = typeof pane.bindings.version === "string" ? pane.bindings.version : undefined;
  const railTab: DocRailTab = pane.config.railTab === "comments" ? "comments" : "info";
  const tocOpen = pane.config.tocOpen !== false;
  const readingMode = pane.config.readingMode === true;
  const codeWrap = pane.config.codeWrap === true;

  const [docSnap, setDocSnap] = useState<DocDetailSnapshot | null>(null);
  const [versionError, setVersionError] = useState<string | null>(null);
  const [logSnap, setLogSnap] = useState<DocLogSnapshot | null>(null);
  const [commentsSnap, setCommentsSnap] = useState<DocCommentsSnapshot | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const scrollBoxRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const el = rootRef.current;
    const box = el?.closest<HTMLElement>("[data-pane-body]") ?? null;
    scrollBoxRef.current = box;
    if (!el || !box || typeof ResizeObserver === "undefined") return;
    // An HTML page fills the pane, whose height CSS here cannot name.
    const ro = new ResizeObserver(() => el.style.setProperty("--pane-height", `${box.clientHeight}px`));
    ro.observe(box);
    return () => ro.disconnect();
  }, [docSnap?.doc?.version]);

  useEffect(() => {
    if (!path) return;
    const unsubDoc = host.hub.subscribe({ kind: "doc.detail", path, ...(version ? { version } : {}) }, (s) => {
      // Keep the editor mounted while a different revision loads.
      setVersionError(s.status === "error" ? s.error ?? "Version unavailable" : null);
      setDocSnap((previous) => previous?.doc && previous.path === path && s.status !== "ready" ? previous : s);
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

  const singleKind = useMemo(() => {
    if (!doc || doc.kind === "folder") return null;
    return docKind(doc.path, doc.content ?? "", doc.content_type);
  }, [doc]);

  // A stored page searches itself inside its frame; its Source is the app's.
  useFindSource(htmlFind?.source ?? null);
  usePageFind(!!doc && !htmlFind && singleKind !== "image" && singleKind !== "binary");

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
      a: ({ href, download, children, ...rest }) => (
        <a data-command="link.open"
          data-control="link"
          data-link={(rest as { "data-link"?: string })["data-link"]}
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
      img: canvasMarkdownImg,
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
        const code = (
          <CodeViewer
            source={content}
            path={filePath}
            contentType={contentType}
            mode="code"
            wrap={codeWrap}
            onWrapChange={setCodeWrap}
          />
        );
        if (kind === "code") return code;
        return (
          <div data-doc-kind="html">
            <HtmlDoc
              key={filePath}
              path={filePath}
              html={content}
              source={code}
              onToc={doc.kind === "folder" ? undefined : setHtmlToc}
              onFind={doc.kind === "folder" ? undefined : setHtmlFind}
              host={htmlHost}
            />
          </div>
        );
      }
      if (kind === "image") {
        const src = imageSrc(filePath, content, contentType);
        if (src) {
          const folder = doc.kind === "folder";
          const page = (folder ? `${doc.path}/${filePath}` : doc.path).split("/").map(encodeURIComponent).join("/");
          return (
            <img
              className={styles.image}
              src={src}
              alt={filePath}
              data-doc-kind="image"
              data-item="image"
              data-link={`/d/${page}${version ? `?version=${encodeURIComponent(version)}` : ""}`}
              data-shown={folder ? undefined : ""}
            />
          );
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
  }, [api, bodyText, codeWrap, doc, htmlHost, jumpToHeading, links, setCodeWrap, version]);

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
    <div ref={rootRef} className={styles.root} data-testid={`doc-preset-${pane.paneId}`} data-page={singleKind === "html" ? "" : undefined} data-notice={versionError || oldVersion ? "" : undefined}>
      <DocPageLayout
        containerMode="pane"
        readingMode={readingMode}
        scrollBox={scrollBoxRef}
        markdown={isMarkdown}
        htmlToc={htmlToc}
        page={singleKind === "html"}
        bodyKey={`${doc.path}:${doc.version}`}
        tocMin={2}
        tocPinned={tocOpen}
        onTocPinnedChange={setTocOpen}
        onJumpHeading={jumpToHeading}
        railTab={doc.kind === "folder" ? "info" : railTab}
        railTop={doc.kind !== "folder" && <div ref={setRailSlot} className={styles.railSlot} />}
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
        {versionError && <Alert>Could not refresh this document. Showing the previous copy. {versionError}</Alert>}
        {oldVersion && (
          <DocOldVersionNotice version={oldVersion} onCurrent={() => selectVersion(undefined)} />
        )}
        {doc.kind === "folder" ? renderedProse : (
          <>
            <div ref={setNavSlot} className={readingMode ? styles.commentsButton : styles.narrowButton} />
            <DocComments
              key={path}
              client={client}
              snapshot={commentsSnap}
              path={doc.path}
              version={doc.version}
              markdown={singleKind === "markdown"}
              latestAuthor={versions[0]?.author}
              pageUrl={server ? `${server}/d/${path.split("/").map(encodeURIComponent).join("/")}` : ""}
              navSlot={navSlot}
              rail={{ slot: railSlot, tab: railTab, onTab: setRailTab }}
              panel={panel}
              draftKey={`${profile} ${path}`}
            >
              {renderedProse}
            </DocComments>
          </>
        )}
      </DocPageLayout>
    </div>
  );
}
