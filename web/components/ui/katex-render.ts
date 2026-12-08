// KaTeX and its stylesheet (with fonts), split into their own chunks: only
// math-formula.tsx imports this, and only when a formula mounts.
import katex from "katex";
import "katex/dist/katex.min.css";

export function renderMath(source: string, display: boolean): string {
  return katex.renderToString(source, {
    displayMode: display,
    throwOnError: true,
    // No \href, \url, \includegraphics or \html* commands.
    trust: false,
    strict: "ignore",
    output: "htmlAndMathml",
  });
}
