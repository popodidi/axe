"use client";
// A ```mermaid fence in Markdown (markdown.tsx), drawn as a diagram.
// Mermaid is imported only when a diagram mounts, so pages without one load
// none of it. It runs with securityLevel "strict" (labels are sanitized, no
// click handlers) and SVG text labels, themed from the Quiet tokens and
// redrawn on the light/dark switch. Until it draws, and when the source does not
// parse, the fence shows as a code block, plus Mermaid's full error on failure.
import { useEffect, useId, useState } from "react";
import { useLightTheme } from "./theme";
import { CodeBlock } from "./code-block";
import styles from "./mermaid-diagram.module.css";

type State = { svg: string } | { error: string } | null;

// Mermaid's config is global: draw one diagram at a time so each draws with
// the theme it initialized.
let queue: Promise<unknown> = Promise.resolve();

// Mermaid needs literal colors, so it gets the tokens' computed values.
function themeVariables() {
  const css = getComputedStyle(document.documentElement);
  const v = (name: string) => css.getPropertyValue(name).trim();
  const surface = v("--surface-2");
  const text = v("--text-primary");
  const line = v("--text-tertiary");
  const border = v("--border-control-color");
  return {
    darkMode: document.documentElement.dataset.theme !== "light",
    background: v("--bg"),
    fontFamily: v("--font-body"),
    fontSize: v("--text-body"),
    primaryColor: surface,
    primaryTextColor: text,
    primaryBorderColor: border,
    secondaryColor: v("--accent-blue-bg"),
    secondaryTextColor: text,
    secondaryBorderColor: v("--accent-blue"),
    tertiaryColor: v("--surface-1"),
    tertiaryTextColor: text,
    tertiaryBorderColor: v("--border-color"),
    lineColor: line,
    textColor: text,
    mainBkg: surface,
    nodeBorder: border,
    clusterBkg: v("--surface-1"),
    clusterBorder: v("--border-color"),
    titleColor: text,
    edgeLabelBackground: v("--bg"),
    noteBkgColor: v("--accent-amber-bg"),
    noteTextColor: text,
    noteBorderColor: v("--accent-amber"),
    actorBkg: surface,
    actorBorder: border,
    actorTextColor: text,
    actorLineColor: line,
    signalColor: line,
    signalTextColor: text,
    labelBoxBkgColor: surface,
    labelBoxBorderColor: border,
    labelTextColor: text,
    loopTextColor: text,
    errorBkgColor: v("--status-danger-bg"),
    errorTextColor: v("--status-danger"),
  };
}

// A wide diagram shrinks to the column only down to this scale, then
// scrolls sideways, so its labels stay readable.
const MIN_SCALE = 0.75;

// An sRGB color's relative luminance (WCAG 2), or undefined if unparsable.
function luminance(color: string): number | undefined {
  const probe = document.createElement("span");
  probe.style.color = color;
  if (!probe.style.color) return undefined;
  document.body.append(probe);
  const m = getComputedStyle(probe).color.match(/[\d.]+/g);
  probe.remove();
  if (!m || m.length < 3) return undefined;
  const [r = 0, g = 0, b = 0] = m.slice(0, 3).map((c) => {
    const x = Number(c) / 255;
    return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
const contrast = (a: number, b: number) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);

// Fit Mermaid's SVG to the page: a minimum width (MIN_SCALE), and on nodes the
// source fills itself (classDef/style) without a text color, the theme's
// text or background color, whichever reads better on that fill.
function polish(svg: string): string {
  const doc = new DOMParser().parseFromString(svg, "image/svg+xml");
  const root = doc.documentElement;
  if (root.nodeName !== "svg") return svg;
  const width = Number(root.getAttribute("viewBox")?.split(/\s+/)[2]);
  if (width > 0) root.style.minWidth = `${Math.round(width * MIN_SCALE)}px`;
  const css = getComputedStyle(document.documentElement);
  const text = css.getPropertyValue("--text-primary").trim();
  const bg = css.getPropertyValue("--bg").trim();
  const [lt, lb] = [luminance(text), luminance(bg)];
  if (lt === undefined || lb === undefined) return root.outerHTML;
  for (const node of root.querySelectorAll("g.node")) {
    const shape = [...node.querySelectorAll<SVGElement>("rect, polygon, path, circle, ellipse")].find(
      (e) => e.style.fill,
    );
    const fill = shape && luminance(shape.style.fill);
    if (fill === undefined) continue;
    const labels = [...node.querySelectorAll<SVGElement>("text, tspan")];
    if (labels.some((t) => t.style.fill || t.style.color)) continue;
    if (contrast(fill, lt) >= contrast(fill, lb)) continue;
    for (const t of labels) t.style.setProperty("fill", bg, "important");
  }
  return root.outerHTML;
}

async function draw(id: string, source: string): Promise<string> {
  const { default: mermaid } = await import("mermaid");
  mermaid.initialize({
    startOnLoad: false,
    securityLevel: "strict",
    // Labels as SVG text, not HTML: a label cannot carry an element (an
    // image that loads a remote URL, for one).
    htmlLabels: false,
    suppressErrorRendering: true,
    theme: "base",
    themeVariables: themeVariables(),
  });
  const { svg } = await mermaid.render(id, source);
  return polish(svg);
}

export function MermaidDiagram({ source }: { source: string }) {
  const light = useLightTheme();
  const id = `mermaid-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const [state, setState] = useState<State>(null);
  useEffect(() => {
    let live = true;
    const run = queue.then(() => draw(id, source));
    queue = run.catch(() => undefined);
    run.then(
      (svg) => live && setState({ svg }),
      (e: unknown) =>
        live && setState({ error: e instanceof Error ? e.message : String(e) }),
    );
    return () => {
      live = false;
    };
  }, [id, source, light]);
  if (state && "svg" in state) {
    return (
      <div
        className={styles.diagram}
        data-mermaid="rendered"
        // Mermaid's output with securityLevel "strict" (DOMPurify-sanitized).
        dangerouslySetInnerHTML={{ __html: state.svg }}
      />
    );
  }
  return (
    <div data-mermaid={state ? "error" : "pending"}>
      <CodeBlock>
        <code className="language-mermaid">{source}</code>
      </CodeBlock>
      {state && (
        <div className={styles.error} role="note">
          <p>Diagram not rendered</p>
          {/* Mermaid's whole message: the line, a caret under the offending
              token and what it expected. */}
          <pre className={styles.detail}>{state.error.trim()}</pre>
        </div>
      )}
    </div>
  );
}
