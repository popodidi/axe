// Highlighting of a stored file's source, for the Web Portal (`/d`) and Axe
// Desktop (`axe.doc`). Which language: client-core's doc-kind.ts.
import { common, createLowlight } from "lowlight";
import type { Element, Root, RootContent } from "hast";

export type Token = { text: string; className?: string };

const lowlight = createLowlight(common);
/** Highlighting stops here; larger files render as plain lines without unbounded parse work. */
export const HIGHLIGHT_CHARS = 256 * 1024;

/** The file's lines as highlighted tokens (plain when the language is
 * unknown or the file exceeds HIGHLIGHT_CHARS). A single trailing newline adds no empty line. */
export function highlightLines(text: string, language: string): Token[][] {
  const normalized = text.replace(/\r\n/g, "\n");
  const body = normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized;
  let tokens: Token[] = [{ text: body }];
  if (language && lowlight.registered(language) && body.length <= HIGHLIGHT_CHARS) {
    tokens = [];
    flatten(lowlight.highlight(language, body), [], tokens);
  }
  const lines: Token[][] = [[]];
  for (const t of tokens) {
    t.text.split("\n").forEach((part, i) => {
      if (i) lines.push([]);
      const line = lines[lines.length - 1];
      if (part && line) line.push({ text: part, className: t.className });
    });
  }
  return lines;
}

function flatten(node: Root | RootContent, classes: string[], out: Token[]) {
  if (node.type === "text") {
    out.push({ text: node.value, className: classes.join(" ") || undefined });
  } else if (node.type === "root" || node.type === "element") {
    const own = node.type === "element" ? classNames(node) : [];
    for (const c of node.children) flatten(c, [...classes, ...own], out);
  }
}

function classNames(el: Element): string[] {
  const c = el.properties?.className;
  return Array.isArray(c) ? c.map(String) : typeof c === "string" ? [c] : [];
}
