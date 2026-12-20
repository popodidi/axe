/**
 * The Markdown lab for tests/markdown.spec.ts: the shared renderer on one
 * synthetic doc with a diagram, one that does not parse, math, a callout
 * and highlighted code. Synthetic content only.
 */
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../../src/styles/brand-tokens.css";
import "../../src/styles/accent-tokens.css";
import "../../src/styles/app-tokens.css";
import { Markdown } from "../../src";
import styles from "./lab.module.css";

const BODY = [
  "# Pipeline",
  "```mermaid\nflowchart LR\n  A[Ingest] --> B{Check}\n  B -->|ok| C[Publish]\n  classDef hot fill:#fde68a\n  class C hot\n```",
  "```mermaid\nflowchart LR\n  A --> --> ((\n```",
  "Euler: $e^{i\\pi} + 1 = 0$, at $19 and $29 the price stays text.",
  "$$\n\\sum_{k=1}^{n} k = \\frac{n(n+1)}{2}\n$$",
  "> [!TIP]\n> Diagrams follow the theme.",
  "```ts\nconst answer: number = 42;\n```",
].join("\n\n");

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <main className={styles.doc}>
      <Markdown body={BODY} document headingIds="" />
    </main>
  </StrictMode>,
);
