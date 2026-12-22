/**
 * Minimal ProseMirror plain-text + atomic inline mention schema and helpers.
 * Strictly plain text + one inline atomic `mention` node — no rich-text marks,
 * headings, lists, or formatting.
 */
import { Node as PMNode, Schema } from "prosemirror-model";
import type { EditorState } from "prosemirror-state";
import type { MentionKind } from "../../shared/draft";
import {
  isValidMentionRef,
  MENTION_CAP,
  sanitizeCanonicalDraft,
  type CanonicalDraft,
  type DraftMention,
} from "../../shared/draft";

export const mentionSchema = new Schema({
  nodes: {
    doc: {
      content: "paragraph+",
    },
    paragraph: {
      content: "inline*",
      toDOM() {
        return ["p", 0];
      },
      parseDOM: [{ tag: "p" }],
    },
    text: {
      group: "inline",
    },
    slashCommand: {
      group: "inline",
      inline: true,
      atom: true,
      selectable: true,
      attrs: {
        name: { default: "" },
      },
      toDOM(node) {
        const name = String(node.attrs.name);
        return [
          "span",
          {
            "data-slash-command": name,
            contenteditable: "false",
          },
          `/${name}`,
        ];
      },
      parseDOM: [
        {
          tag: "span[data-slash-command]",
          getAttrs(dom) {
            const el = dom as HTMLElement;
            const name = el.getAttribute("data-slash-command")?.trim().toLowerCase();
            if (!name || !/^[a-z][a-z0-9_-]*$/.test(name)) return false;
            return { name };
          },
        },
      ],
    },
    mention: {
      group: "inline",
      inline: true,
      atom: true,
      selectable: true,
      attrs: {
        kind: { default: "task" },
        id: { default: "" },
      },
      toDOM(node) {
        const ref = `${node.attrs.kind}:${node.attrs.id}`;
        return [
          "span",
          {
            "data-mention-ref": ref,
            "data-mention-kind": String(node.attrs.kind),
            "data-mention-id": String(node.attrs.id),
            contenteditable: "false",
          },
          ref,
        ];
      },
      parseDOM: [
        {
          tag: "span[data-mention-ref]",
          getAttrs(dom) {
            const el = dom as HTMLElement;
            const kind = el.getAttribute("data-mention-kind");
            const id = el.getAttribute("data-mention-id");
            if (!id || !isValidMentionRef(kind, id)) return false;
            return { kind, id: kind === "blob" ? id.toLowerCase() : id };
          },
        },
      ],
    },
  },
  marks: {},
});

export type SerializedComposer = {
  text: string;
  refs: string[];
  mentions: DraftMention[];
  mentionCount: number;
};

/**
 * Serializes a ProseMirror document into canonical plain text (`kind:id` inline),
 * ordered deduplicated `refs[]` (capped at `MENTION_CAP`), and canonical
 * `mentions[]` offsets for `DraftStore` v2.
 */
export function serializeDoc(doc: PMNode): SerializedComposer {
  const parts: string[] = [];
  const mentions: DraftMention[] = [];
  const refs: string[] = [];
  const seenRefs = new Set<string>();
  let offset = 0;
  let mentionCount = 0;

  doc.forEach((para, _paraOffset, paraIndex) => {
    if (paraIndex > 0) {
      parts.push("\n");
      offset += 1;
    }
    para.forEach((child, _childOffset, childIndex) => {
      if (child.isText && child.text) {
        parts.push(child.text);
        offset += child.text.length;
      } else if (child.type.name === "slashCommand") {
        const name = String(child.attrs.name);
        const isOnlyChildBeforeNextPara =
          paraIndex === 0 &&
          childIndex === 0 &&
          para.childCount === 1 &&
          doc.childCount > 1;
        const token = isOnlyChildBeforeNextPara ? `/${name}` : `/${name} `;
        parts.push(token);
        offset += token.length;
      } else if (child.type.name === "mention") {
        const kind = String(child.attrs.kind) as MentionKind;
        const id = String(child.attrs.id);
        const token = `${kind}:${id}`;
        parts.push(token);
        mentionCount++;
        if (mentions.length < MENTION_CAP) {
          mentions.push({ offset, length: token.length, kind, id });
        }
        if (!seenRefs.has(token) && refs.length < MENTION_CAP) {
          seenRefs.add(token);
          refs.push(token);
        }
        offset += token.length;
      }
    });
  });

  return {
    text: parts.join(""),
    refs,
    mentions,
    mentionCount,
  };
}

const LEADING_SLASH_DRAFT_RE = /^\/([a-z][a-z0-9_-]*)([ \t])/i;
const EXACT_SLASH_LINE_RE = /^\/([a-z][a-z0-9_-]*)$/i;

export type DraftDocOptions = {
  /** Returns true when a leading `/name` command should render as an inline pill. */
  canPillifySlashCommand?: (name: string) => boolean;
};

/** Builds a ProseMirror document from a canonical `{ text, mentions }` draft. */
export function docFromCanonicalDraft(
  draft: CanonicalDraft,
  options?: DraftDocOptions,
): PMNode {
  const clean = sanitizeCanonicalDraft(draft) ?? { text: draft.text, mentions: [] };
  const text = clean.text;
  const mentions = clean.mentions;
  const paragraphs: PMNode[] = [];
  let lineStart = 0;
  let mIdx = 0;

  const lines = text.split("\n");
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
    const line = lines[lineIndex];
    const lineEnd = lineStart + line.length;
    const inlineNodes: PMNode[] = [];
    let cursor = lineStart;

    if (lineIndex === 0 && options?.canPillifySlashCommand) {
      const exactLine = lines.length > 1 ? EXACT_SLASH_LINE_RE.exec(line) : null;
      if (exactLine) {
        const name = exactLine[1].toLowerCase();
        if (options.canPillifySlashCommand(name)) {
          inlineNodes.push(mentionSchema.nodes.slashCommand.create({ name }));
          cursor = lineEnd;
        }
      } else {
        const leading = LEADING_SLASH_DRAFT_RE.exec(line);
        if (leading) {
          const name = leading[1].toLowerCase();
          if (options.canPillifySlashCommand(name)) {
            inlineNodes.push(mentionSchema.nodes.slashCommand.create({ name }));
            cursor = lineStart + leading[0].length;
          }
        }
      }
    }

    while (mIdx < mentions.length && mentions[mIdx].offset < lineEnd) {
      const m = mentions[mIdx];
      if (m.offset + m.length <= lineEnd && m.offset >= cursor) {
        if (m.offset > cursor) {
          inlineNodes.push(mentionSchema.text(text.slice(cursor, m.offset)));
        }
        inlineNodes.push(
          mentionSchema.nodes.mention.create({ kind: m.kind, id: m.id }),
        );
        cursor = m.offset + m.length;
      }
      mIdx++;
    }
    if (cursor < lineEnd) {
      inlineNodes.push(mentionSchema.text(text.slice(cursor, lineEnd)));
    }
    paragraphs.push(mentionSchema.nodes.paragraph.create(null, inlineNodes));
    lineStart = lineEnd + 1; // +1 for '\n'
  }

  return mentionSchema.nodes.doc.create(
    null,
    paragraphs.length > 0 ? paragraphs : [mentionSchema.nodes.paragraph.create()],
  );
}

/** Counts atomic mention nodes in a ProseMirror document. */
export function countMentions(doc: PMNode): number {
  let n = 0;
  doc.descendants((node) => {
    if (node.type.name === "mention") n++;
  });
  return n;
}

export type ActiveMentionTrigger = {
  /** Document position of the `@` character. */
  from: number;
  /** Document position of the caret. */
  to: number;
  /** Raw text after `@` (including any `kind:` prefix). */
  raw: string;
  /** Optional inline kind filter parsed from `@bot:`, `@task:`, `@doc:`, `@blob:`. */
  kindFilter?: MentionKind;
  /** Effective search query after stripping any inline `kind:` prefix. */
  query: string;
};

const TRIGGER_PRECEDING_RE = /^[\s([{'"—]$/;
const KIND_PREFIX_RE = /^(bot|task|doc|blob|widget):\s*(.*)$/i;

/**
 * Detects an active `@query` mention trigger immediately before the caret.
 * - Never triggers when `@` is preceded by an alphanumeric/word character (`alice@example.com`).
 * - Dismisses when `@` is immediately followed by whitespace (`@ `).
 * - Parses optional inline `@bot:`, `@task:`, `@doc:`, `@blob:` kind prefixes.
 */
export function detectMentionTrigger(state: EditorState): ActiveMentionTrigger | null {
  const { selection } = state;
  if (!selection.empty) return null;
  const $from = selection.$from;
  if ($from.parent.type.name !== "paragraph") return null;

  // Walk backwards through inline siblings before the caret inside the current
  // paragraph; stop at any atomic mention node.
  const textBefore = $from.parent.textBetween(0, $from.parentOffset, "\u0000", "\u0000");
  const atIdx = textBefore.lastIndexOf("@");
  if (atIdx === -1) return null;

  // If an atomic mention node sits between `@` and caret, `\u0000` appears.
  const afterAt = textBefore.slice(atIdx + 1);
  if (afterAt.includes("\u0000")) return null;

  // Check character immediately before `@`: must be start of paragraph or allowed boundary.
  if (atIdx > 0) {
    const prev = textBefore[atIdx - 1];
    if (prev !== "\u0000" && !TRIGGER_PRECEDING_RE.test(prev)) {
      return null;
    }
  }

  // Space immediately after `@` dismisses the picker and leaves literal `@ `.
  if (afterAt.startsWith(" ") || afterAt.startsWith("\t")) return null;

  // Cap active trigger span at 120 chars to avoid stale triggers across long prose.
  if (afterAt.length > 120) return null;

  const from = $from.start() + atIdx;
  const to = selection.from;

  const prefixMatch = KIND_PREFIX_RE.exec(afterAt);
  if (prefixMatch) {
    const kindFilter = prefixMatch[1].toLowerCase() as MentionKind;
    return {
      from,
      to,
      raw: afterAt,
      kindFilter,
      query: prefixMatch[2],
    };
  }

  return {
    from,
    to,
    raw: afterAt,
    query: afterAt,
  };
}
