"use client";
// Markdown math (app/markdown.tsx: `$...$`, `$$...$$`, ```math), typeset with
// KaTeX. KaTeX, its CSS and fonts are imported only when a formula mounts,
// so docs without math load none of it. It runs on the sanitized source with
// `trust: false` (no links, images or raw HTML commands). Until it renders,
// and when the source does not parse, the formula shows as code (plus a
// small error line on failure).
import { useEffect, useState } from "react";
import { CodeBlock } from "./code-block";
import styles from "./math-formula.module.css";

type State = { html: string } | { error: string } | null;

export function MathFormula({ source, display }: { source: string; display: boolean }) {
  const [state, setState] = useState<State>(null);
  useEffect(() => {
    let live = true;
    import("./katex-render").then(
      ({ renderMath }) => {
        try {
          const html = renderMath(source, display);
          if (live) setState({ html });
        } catch (e) {
          if (live) setState({ error: e instanceof Error ? e.message : String(e) });
        }
      },
      (e: unknown) => live && setState({ error: e instanceof Error ? e.message : String(e) }),
    );
    return () => {
      live = false;
    };
  }, [source, display]);
  const Box = display ? "div" : "span";
  if (state && "html" in state) {
    return (
      <Box
        className={display ? styles.display : undefined}
        data-math="rendered"
        // KaTeX's output: escaped text and its own markup, trust off.
        dangerouslySetInnerHTML={{ __html: state.html }}
      />
    );
  }
  const status = state ? "error" : "pending";
  const error = state && (
    <span className={styles.error} role="note">
      {display ? "" : " "}Math not rendered: {state.error.replace(/^KaTeX parse error: /, "").split("\n")[0]}
    </span>
  );
  return display ? (
    <div data-math={status}>
      <CodeBlock>
        <code className="language-math">{source}</code>
      </CodeBlock>
      {error && <p className={styles.errorLine}>{error}</p>}
    </div>
  ) : (
    <span data-math={status}>
      <code className="language-math">{source}</code>
      {error}
    </span>
  );
}
