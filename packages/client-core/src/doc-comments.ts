// Quote matching follows the server and the original implementation in #466.
import type { DocComment } from "@axe-os/api-types";
export type {
  CommentSection, CommentAnchor, CommentKind, CommentState, CommentReply,
  CommentPlacement, DocComment, DocCommentList as CommentList,
} from "@axe-os/api-types";

// The comparable form of text, as the server's `doc_comment::key`: inline
// markup characters dropped, whitespace runs one space, trimmed.
export function commentKey(s: string): string {
  let out = "";
  let space = false;
  for (const ch of s) {
    if ("*_`~|#>".includes(ch)) continue;
    if (/\s/.test(ch)) {
      space = out.length > 0;
      continue;
    }
    if (space) {
      out += " ";
      space = false;
    }
    out += ch;
  }
  return out;
}

// Where `quote` best sits in `text` (all in key form): of every exact
// occurrence, one inside `within` ([start, end), the comment's section)
// when there is one there, and of those the one whose surroundings share
// the most with `prefix` and `suffix`; -1 when it is not there. As the
// server's `find_quote`.
export function findQuote(
  text: string,
  quote: string,
  prefix: string,
  suffix: string,
  within?: [number, number] | null,
): number {
  if (!quote) return -1;
  const pre = prefix.trimEnd();
  const suf = suffix.trimStart();
  let best = -1;
  let bestScore = -1;
  for (let at = text.indexOf(quote); at >= 0; at = text.indexOf(quote, at + 1)) {
    const rank = within && at >= within[0] && at + quote.length <= within[1] ? 1e6 : 0;
    const before = text.slice(0, at).trimEnd();
    const after = text.slice(at + quote.length).trimStart();
    let score = 0;
    while (
      score < before.length &&
      score < pre.length &&
      before[before.length - 1 - score] === pre[pre.length - 1 - score]
    )
      score++;
    let s2 = 0;
    while (s2 < after.length && s2 < suf.length && after[s2] === suf[s2]) s2++;
    if (rank + score + s2 > bestScore) {
      best = at;
      bestScore = rank + score + s2;
    }
  }
  return best;
}

// The key text of a run of text pieces (a doc's text nodes in order), and
// for each key character the piece and offset it came from, so a match in
// the key maps back to a DOM range. `breaks[p]`: piece p starts a new block
// (a space before it, as the server joins blocks).
export function keyIndex(
  pieces: string[],
  breaks: boolean[] = [],
): { key: string; map: [number, number][] } {
  let key = "";
  const map: [number, number][] = [];
  let space: [number, number] | null = null;
  pieces.forEach((text, p) => {
    if (breaks[p] && key.length && !space) space = [p, 0];
    let i = 0;
    for (const ch of text) {
      const at = i;
      i += ch.length;
      if ("*_`~|#>".includes(ch)) continue;
      if (/\s/.test(ch)) {
        if (key.length && !space) space = [p, at];
        continue;
      }
      if (space) {
        key += " ";
        map.push(space);
        space = null;
      }
      key += ch;
      map.push([p, at]);
      // A surrogate pair: one map entry per UTF-16 unit.
      if (ch.length > 1) map.push([p, at + 1]);
    }
  });
  return { key, map };
}

// The first key index at or after piece/offset `pos`.
export function keyAt(map: [number, number][], pos: [number, number]): number {
  for (let i = 0; i < map.length; i++) {
    const m = map[i]!;
    if (m[0] > pos[0] || (m[0] === pos[0] && m[1] >= pos[1])) return i;
  }
  return map.length;
}

// The context kept either side of a quote, and the longest quote kept (as
// the server's MAX_QUOTE).
export const CONTEXT_CHARS = 48;
export const MAX_QUOTE = 2000;

// A line comment's quote and context from key indexes [a, b) of `key`.
export function quoteAt(key: string, a: number, b: number) {
  return {
    quote: key.slice(a, b).trim().slice(0, MAX_QUOTE),
    prefix: key.slice(Math.max(0, a - CONTEXT_CHARS), a),
    suffix: key.slice(b, b + CONTEXT_CHARS),
  };
}

// The span of `key` that heading `at` (a key index) to the next heading
// covers, [start, end); the whole key with no heading.
export function sectionSpan(headingsAt: number[], at: number, length: number): [number, number] {
  const next = headingsAt.find((h) => h > at);
  return [at, next ?? length];
}

export const COMMENT_TABS = ["Open", "Resolved", "All"] as const;
export type CommentTab = (typeof COMMENT_TABS)[number];
export function inTab(c: DocComment, tab: CommentTab) {
  if (tab === "All") return true;
  return tab === "Resolved" ? c.state === "resolved" : c.state !== "resolved";
}
export const openCount = (cs: DocComment[]) => cs.filter((c) => c.state !== "resolved").length;

// One line on where an inline comment is in the version shown: nothing when
// it is where it was left.
export function placementNote(c: DocComment): string {
  if (c.state === "resolved" || c.kind === "general") return "";
  const p = c.placement;
  if (!p) return "";
  if (p.status === "stale") return `Outdated · left on version ${c.version.slice(0, 7)}`;
  if (p.status === "changed") return `Original text changed · version ${c.version.slice(0, 7)}`;
  return "";
}

// "bot:ops" -> "ops"; principals as they read in a thread.
export function authorLabel(author: string) {
  if (author === "axe") return "axe";
  return author.startsWith("bot:") ? author.slice(4) : author;
}

// The prefilled Ask a bot note, the same text as the server's
// `doc_comment::ask_note` (crates/axe-core/src/doc_comment.rs).
export function askNote(path: string, open: number[], link?: string): string {
  const ids = open.map((id) => `#${id}`).join(", ");
  let out =
    `Please handle the open comments on doc ${path} (${open.length} open: ${ids}).\n` +
    `Read them: axe doc comment list ${path}\n` +
    `Put the content in the doc (axe doc set); reply in one short line (done / changed in section X): ` +
    `axe doc comment reply <id> --body "..." or resolve <id> --note "..."; acks and results go where I get notified (Telegram if paired), not the threads.`;
  if (link) out += `\nPage: ${link}`;
  return out;
}

// The bot Ask a bot preselects: the bot that wrote the doc's latest version
// when it is one of `bots`; else none (the owner picks).
export function suggestedBot(latestAuthor: string | undefined, bots: string[]): string {
  const name = latestAuthor?.startsWith("bot:") ? latestAuthor.slice(4) : "";
  return name && bots.includes(name) ? name : "";
}

export type DocCommentWrite =
  | { op: "add"; path: string; version: string; body: string; anchor?: import("@axe-os/api-types").CommentAnchor }
  | { op: "reply"; id: number; body: string }
  | { op: "resolve" | "reopen"; id: number }
  | { op: "delete"; id: number; reply?: number }
  | { op: "ask"; bot: string; note: string };

export type DocCommentResult = import("@axe-os/api-types").DocComment | { removed: number; path: string } | { wake: number };

export const commentVerbs: Record<string, string> = {
  resolve: "resolved",
  reopen: "reopened",
  stale: "marked it outdated",
  unstale: "found it again",
};
