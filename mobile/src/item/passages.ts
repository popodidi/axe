import type { CommentAnchor, CommentSection, DocComment } from "@axe-os/api-types";
import { slugify } from "@axe-os/client-core";
import { commentKey, findQuote, quoteAt, sectionSpan } from "@axe-os/client-core/doc-comments";
import type { Token, Tokens } from "marked";
import { blockWords } from "../ui/markdown";

/** One index for Contents, #links and comments. Keep the block numbers, even
 * when two headings have the same words or the title is in the header. */
export function passages(blocks: Token[]) {
  const seen = new Map<string, number>();
  let section: CommentSection | undefined;
  let key = "";
  const parts = blocks.map((block, index) => {
    const text = blockWords(block).trim();
    const words = commentKey(text);
    const depth = block.type === "heading" ? (block as Tokens.Heading).depth : 0;
    if (depth) {
      const base = slugify(text);
      const n = seen.get(base) ?? 0;
      seen.set(base, n + 1);
      section = { id: n ? `${base}-${n}` : base, text };
    }
    if (key && words) key += " ";
    const start = key.length;
    key += words;
    return { index, text, depth, section, start, end: key.length };
  });
  const headings = parts.filter((p) => p.depth && p.text);
  const heading = (hash: string) => {
    try {
      hash = decodeURIComponent(hash);
    } catch {
      // As written.
    }
    return headings.find((p) => p.section?.id === hash)?.index;
  };
  const anchor = (index: number): CommentAnchor => {
    const { start, end, section } = parts[index]!;
    return { ...quoteAt(key, start, end), section };
  };
  const locate = (c: DocComment) => {
    if (c.kind === "general" || c.placement?.status === "stale") return;
    const h = c.placement?.section ?? c.anchor.section;
    const at = h && (headings.find((p) => p.section?.id === h.id) ?? headings.find((p) => p.text === h.text));
    if (c.kind === "section" || c.placement?.status === "changed") return at?.index;
    const within = at && sectionSpan(headings.map((p) => p.start), at.start, key.length);
    const pos = findQuote(key, commentKey(c.anchor.quote ?? ""), commentKey(c.anchor.prefix ?? ""), commentKey(c.anchor.suffix ?? ""), within);
    if (pos >= 0) return parts.find((p) => p.end > pos)?.index;
  };
  return { headings, parts, heading, anchor, locate };
}

export type Passages = ReturnType<typeof passages>;
