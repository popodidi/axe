// Doc comments on the doc page (components/dashboard/doc-comments.tsx;
// store doc harvis/docs/decisions/axe-doc-comments.md): the server's shapes
// (crates/axe-core/src/doc_comment.rs), the anchoring helpers that turn a
// selection into a quote with context and find a quote again in the
// rendered Markdown, the API calls, and Ask a bot's prefilled note. The
// matching helpers are ported from CliffLin's popodidi/axe#466.
import { portalWrite } from "./portal-write";
import { getJson } from "./store";
import { portalVersion } from "./version";

export type CommentSection = { id: string; text: string };
export type CommentAnchor = {
  quote?: string;
  prefix?: string;
  suffix?: string;
  block?: number;
  section?: CommentSection;
};
export type CommentKind = "line" | "section" | "general";
export type CommentState = "open" | "resolved" | "stale";
export type CommentReply = {
  id: number;
  kind: "reply" | "resolve" | "reopen" | "stale" | "unstale" | string;
  author: string;
  body: string;
  created_at: string;
};
export type CommentPlacement = {
  status: "anchored" | "changed" | "stale";
  version: string;
  section?: CommentSection;
};
export type DocComment = {
  id: number;
  path: string;
  version: string;
  kind: CommentKind;
  anchor: CommentAnchor;
  body: string;
  author: string;
  created_at: string;
  state: CommentState;
  updated_at: string;
  replies: CommentReply[];
  placement?: CommentPlacement;
  latest?: CommentPlacement;
};
export type CommentList = {
  path: string;
  version: string | null;
  latest?: string | null;
  comments: DocComment[];
};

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
    const m = map[i];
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
// when it is one of `bots`; else none (the owner picks; owner msg #9747).
export function suggestedBot(latestAuthor: string | undefined, bots: string[]): string {
  const name = latestAuthor?.startsWith("bot:") ? latestAuthor.slice(4) : "";
  return name && bots.includes(name) ? name : "";
}

// --- API (portal writes: crates/axe-server/src/server.rs `portal_write`) ---

const post = <T>(url: string, body: unknown) =>
  getJson<T>(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

export function listComments(base: string, path: string, version?: string) {
  const q = new URLSearchParams({ path, state: "all" });
  if (version) q.set("version", version);
  return getJson<CommentList>(`${base}/api/docs/comments?${q}`);
}

export function addComment(
  base: string,
  path: string,
  version: string,
  kind: CommentKind,
  anchor: CommentAnchor,
  body: string,
) {
  return post<DocComment>(`${base}/api/docs/comments`, { path, version, kind, anchor, body });
}

export function commentAction(
  base: string,
  id: number,
  verb: "reply" | "resolve" | "reopen",
  text: string,
) {
  return post<DocComment>(
    `${base}/api/docs/comments/${id}/${verb}`,
    verb === "reply" ? { body: text } : { note: text || undefined },
  );
}

// Removes comment `id` with its whole thread, or only its reply `reply`
// (its author or the owner; the portal session is the owner).
export function removeComment(base: string, id: number, reply?: number) {
  return portalWrite<DocComment | { removed: number }>(base, "DELETE", `/api/docs/comments/${id}`, { reply });
}

// Ask a bot: one background wake from the portal (`via axe_control_plane
// <version>`).
export async function askBot(base: string, bot: string, note: string) {
  const version = await portalVersion(base);
  return post<{ wake: number; due_at: string }>(
    `${base}/api/bots/${encodeURIComponent(bot)}/wakes`,
    { now: true, note, client: "axe_control_plane", ...(version ? { client_version: version } : {}) },
  );
}
