/**
 * Read-only source code and whitespace-preserving plain-text viewer for
 * `axe.doc` canvas panes.
 *
 * - Reuses `@axe-os/ui` `codeLanguage`, `codeLanguageLabel`, `highlightLines`
 *   (bounded at `HIGHLIGHT_CHARS` so large files never stall the renderer).
 * - Renders strictly as React text nodes (never executes HTML/scripts).
 * - Preserves exact tabs, indentation, blank lines, and Unicode; line numbers
 *   live in CSS `::before` counters so drag-selection and Copy never include
 *   line numbers.
 * - Copies the exact original `source` through Main's `api.copyText`.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { codeLanguage, codeLanguageLabel, cx, HIGHLIGHT_CHARS, highlightLines } from "@axe-os/ui";
import { useAxe } from "../../api";
import { itemMenu } from "../../link-menu";
import styles from "./code-viewer.module.css";

/** Above this line count on an unhighlighted large file, render one plain text
 * node instead of per-line spans so huge files stay responsive. */
const LARGE_LINE_CAP = 4000;

export type CodeViewerProps = {
  source: string;
  path: string;
  contentType?: string;
  mode: "code" | "text";
  wrap: boolean;
  onWrapChange: (wrap: boolean) => void;
};

type CopyState = "idle" | "copied" | "failed";

function countLines(text: string): number {
  if (text.length === 0) return 0;
  const normalized = text.replace(/\r\n/g, "\n");
  const body = normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized;
  return body.split("\n").length;
}

function digitsBucket(lines: number): "2" | "3" | "4" | "5" {
  if (lines >= 10000) return "5";
  if (lines >= 1000) return "4";
  if (lines >= 100) return "3";
  return "2";
}

export function CodeViewer({ source, path, contentType, mode, wrap, onWrapChange }: CodeViewerProps) {
  const api = useAxe();
  const [copyState, setCopyState] = useState<CopyState>("idle");
  const copyTimer = useRef<ReturnType<typeof setTimeout>>(undefined);

  useEffect(() => () => clearTimeout(copyTimer.current), []);

  const language = useMemo(
    () => (mode === "code" ? codeLanguage(path, contentType) : ""),
    [mode, path, contentType],
  );
  const languageLabel = useMemo(
    () => (mode === "code" ? codeLanguageLabel(path, contentType) : "Plain text"),
    [mode, path, contentType],
  );

  const isEmpty = source.length === 0;
  const lineCount = useMemo(() => countLines(source), [source]);
  const isLarge = mode === "code" && source.length > HIGHLIGHT_CHARS;
  const usePlainLargeFastPath = isLarge && lineCount > LARGE_LINE_CAP;
  const trailingNewline = source.endsWith("\n");

  const lines = useMemo(() => {
    if (isEmpty || mode === "text" || usePlainLargeFastPath) return null;
    return highlightLines(source, language);
  }, [isEmpty, mode, usePlainLargeFastPath, source, language]);

  const handleCopy = async () => {
    const r = await api.copyText(source).catch(() => null);
    clearTimeout(copyTimer.current);
    if (r?.ok) {
      setCopyState("copied");
      copyTimer.current = setTimeout(() => setCopyState("idle"), 1500);
    } else {
      setCopyState("failed");
      copyTimer.current = setTimeout(() => setCopyState("idle"), 2000);
    }
  };

  const copyLabel = copyState === "copied" ? "Copied" : copyState === "failed" ? "Copy failed" : "Copy";
  const lineSummary = lineCount === 1 ? "1 line" : `${lineCount.toLocaleString("en-US")} lines`;

  return (
    <div
      ref={itemMenu({ code: handleCopy })}
      className={styles.frame}
      data-doc-kind={mode}
      data-code-viewer=""
      data-language={language || undefined}
      data-large-file={isLarge ? "true" : undefined}
    >
      <div className={styles.bar}>
        <div className={styles.meta}>
          <span className={styles.lang} data-code-language-label="">
            {languageLabel}
          </span>
          <span className={styles.sep} aria-hidden="true">
            ·
          </span>
          <span className={styles.count}>{lineSummary}</span>
          {isLarge && (
            <span className={styles.largeCue} title="Syntax highlighting paused for large files">
              Plain (large file)
            </span>
          )}
        </div>
        <div className={styles.actions}>
          <button data-command="pane.press"
            type="button"
            className={styles.btn}
            aria-pressed={wrap}
            data-active={wrap ? "" : undefined}
            onClick={() => onWrapChange(!wrap)}
          >
            Wrap
          </button>
          <button data-command="clipboard.copy"
            data-control="code-copy"
            type="button"
            className={cx(styles.btn, styles.copyBtn)}
            aria-label={`Copy ${path || "source"}`}
            onClick={handleCopy}
          >
            {copyLabel}
          </button>
        </div>
      </div>

      {isEmpty ? (
        <div className={styles.empty} role="status">
          Empty file
        </div>
      ) : (
        <pre className={styles.pre} data-code-mode={mode} data-wrap={wrap ? "true" : "false"}>
          {lines ? (
            <code
              className={cx(styles.code, styles.numbered)}
              data-digits={digitsBucket(lines.length)}
            >
              {lines.map((line, i) => {
                const needsNewline = i < lines.length - 1 || trailingNewline;
                return (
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
                    {needsNewline ? "\n" : ""}
                  </span>
                );
              })}
            </code>
          ) : (
            <code className={styles.code}>{source}</code>
          )}
        </pre>
      )}
    </div>
  );
}
