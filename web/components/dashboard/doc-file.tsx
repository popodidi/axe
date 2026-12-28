"use client";
// One stored file on the doc page, by kind (lib/doc-render.ts): markdown,
// HTML in a sandboxed frame with a Source toggle (HtmlDoc of @axe-os/ui), highlighted code with line
// numbers, images, CSV/TSV tables, and plain text for anything else. A
// renderer that throws falls back to the plain text, never a blank body.
import { Component, useMemo, type ReactNode } from "react";
import { HtmlDoc, type HtmlToc } from "@axe-os/ui";
import {
  codeLanguage,
  docKind,
  highlightLines,
  imageSrc,
  parseDelimited,
  prettyJson,
} from "../../lib/doc-render";
import { CodeBlock, Table } from "../ui";
import styles from "./doc-file.module.css";

export function DocFile({
  path,
  content,
  contentType,
  markdown,
  onHtmlToc,
}: {
  path: string;
  content: string;
  contentType?: string;
  // How a markdown file renders (the page keeps its frontmatter handling).
  markdown: (text: string) => ReactNode;
  // A rendered HTML file's contents, for the page's contents list.
  onHtmlToc?: (toc: HtmlToc | null) => void;
}) {
  const kind = docKind(path, content, contentType);
  return (
    <Fallback key={`${path}:${kind}`} text={content}>
      <div data-doc-kind={kind}>
        {kind === "markdown" ? (
          markdown(content)
        ) : kind === "html" ? (
          <HtmlDoc
            path={path}
            html={content}
            source={<CodeFile path="source.html" text={content} />}
            onToc={onHtmlToc}
          />
        ) : kind === "code" ? (
          <CodeFile path={path} text={content} contentType={contentType} />
        ) : kind === "image" ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img className={styles.image} src={imageSrc(path, content, contentType)!} alt={path} />
        ) : kind === "table" ? (
          <DelimitedTable path={path} text={content} contentType={contentType} />
        ) : kind === "binary" ? (
          <Binary path={path} content={content} />
        ) : (
          <PlainText text={content} />
        )}
      </div>
    </Fallback>
  );
}

export function PlainText({ text }: { text: string }) {
  return <CodeBlock className={styles.plain}>{text}</CodeBlock>;
}

// A render error shows the file as plain text instead.
class Fallback extends Component<{ text: string; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? (
      <div data-doc-kind="text">
        <PlainText text={this.props.text} />
      </div>
    ) : (
      this.props.children
    );
  }
}

function CodeFile({
  path,
  text,
  contentType,
}: {
  path: string;
  text: string;
  contentType?: string;
}) {
  const language = codeLanguage(path, contentType);
  const lines = useMemo(
    () =>
      highlightLines(
        language === "json" && !/\.(jsonl|ndjson)$/i.test(path) ? prettyJson(text) : text,
        language,
      ),
    [path, text, language],
  );
  return (
    <CodeBlock className={styles.code} data-language={language}>
      <code>
        {lines.map((line, i) => (
          <span key={i} className={styles.line}>
            {line.map((t, j) =>
              t.className ? (
                <span key={j} className={t.className}>
                  {t.text}
                </span>
              ) : (
                t.text
              ),
            )}
            {"\n"}
          </span>
        ))}
      </code>
    </CodeBlock>
  );
}

// Large tables stop here, with a note.
const TABLE_ROWS = 2000;

function DelimitedTable({
  path,
  text,
  contentType,
}: {
  path: string;
  text: string;
  contentType?: string;
}) {
  const tsv = /tab-separated/i.test(contentType || "") || /\.tsv$/i.test(path);
  const rows = useMemo(() => parseDelimited(text, tsv ? "\t" : ","), [text, tsv]);
  if (!rows.length) return <PlainText text={text} />;
  const [head, ...body] = rows;
  const width = Math.max(...rows.map((r) => r.length));
  const pad = (r: string[]) => [...r, ...Array(width - r.length).fill("")];
  return (
    <>
      <Table className={styles.table}>
        <thead>
          <tr>
            {pad(head).map((c, i) => (
              <th key={i}>{c}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {body.slice(0, TABLE_ROWS).map((r, i) => (
            <tr key={i}>
              {pad(r).map((c, j) => (
                <td key={j}>{c}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </Table>
      {body.length > TABLE_ROWS && (
        <p className={styles.note}>
          Showing the first {TABLE_ROWS} of {body.length} rows.
        </p>
      )}
    </>
  );
}

function Binary({ path, content }: { path: string; content: string }) {
  return (
    <p className={styles.note}>
      Binary content, no inline preview.{" "}
      <a
        href="#"
        download={path.slice(path.lastIndexOf("/") + 1) || "doc"}
        // The file is made on click and released once the download starts.
        onClick={(e) => {
          const url = URL.createObjectURL(
            new Blob([content], { type: "application/octet-stream" }),
          );
          e.currentTarget.href = url;
          setTimeout(() => URL.revokeObjectURL(url), 0);
        }}
      >
        Download
      </a>
    </p>
  );
}
