// GitHub alert blockquotes (`> [!NOTE]`, TIP, IMPORTANT, WARNING, CAUTION)
// for the shared Markdown (markdown.tsx). Runs after rehype-sanitize, on the sanitized tree: a
// blockquote whose first paragraph opens with a marker line loses the marker
// and gets `data-callout="<type>"`, which the Markdown renderer draws as a
// callout (callout.tsx). Markdown cannot set that property
// itself, since raw HTML is not rendered and sanitizing runs first.
import type { Element, Root } from "hast";

export const CALLOUTS = ["note", "tip", "important", "warning", "caution"] as const;
export type CalloutType = (typeof CALLOUTS)[number];

const MARKER = /^\[!(note|tip|important|warning|caution)\][ \t]*(?:\r?\n|$)/i;

function callout(quote: Element): CalloutType | undefined {
  const p = quote.children.find((c) => c.type === "element");
  if (p?.type !== "element" || p.tagName !== "p") return undefined;
  const first = p.children[0];
  if (first?.type !== "text") return undefined;
  const m = first.value.match(MARKER);
  if (!m) return undefined;
  first.value = first.value.slice(m[0].length);
  if (first.value === "") p.children.shift();
  // A `<br>` from a hard break after the marker goes with it.
  if (p.children[0]?.type === "element" && p.children[0].tagName === "br") p.children.shift();
  if (p.children.every((c) => c.type === "text" && c.value.trim() === "")) {
    quote.children.splice(quote.children.indexOf(p), 1);
  }
  return m[1]!.toLowerCase() as CalloutType;
}

export function rehypeCallouts() {
  return (tree: Root) => {
    const walk = (node: Root | Element) => {
      for (const child of node.children) {
        if (child.type !== "element") continue;
        if (child.tagName === "blockquote") {
          const type = callout(child);
          if (type) child.properties.dataCallout = type;
        }
        walk(child);
      }
    };
    walk(tree);
  };
}
