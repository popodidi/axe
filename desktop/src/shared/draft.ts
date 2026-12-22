/**
 * Canonical-only draft serialization (DraftStore v2) and untrusted clipboard
 * token validation for inline primitive mentions.
 *
 * Security invariant: resolved titles, filenames, and snippets are NEVER
 * persisted in drafts or trusted from clipboard payloads. Only canonical
 * `(kind, id)` identities and text offsets are stored; display labels are
 * always revalidated live via `GET /api/refs` under current permissions.
 */
import type { Attachment, SearchItem, SearchKind } from "./api-types";
import { isStoreWidgetId } from "./canvas/store-widgets";

export const MENTION_CAP = 32;
export const ATTACHMENT_CAP = 10;
export const DRAFT_V2_PREFIX = "\u0000AXE_DRAFT_V2:";
export const CLIPBOARD_MIME = "application/x-axe-composer+json";

/** What a composer pill may name: a searchable resource or a store widget
 * (listed client-side from the `widgets/` docs, not by `GET /api/search`). */
export type MentionKind = SearchKind | "widget";
/** One `@` picker row: a search hit or a store widget. */
export type MentionItem = Omit<SearchItem, "kind"> & { kind: MentionKind };

export type DraftMention = {
  offset: number;
  length: number;
  kind: MentionKind;
  id: string;
};

export type CanonicalDraft = {
  text: string;
  mentions: DraftMention[];
  attachments?: Attachment[];
};

export type StoredDraftEntry = string | CanonicalDraft;

const VALID_KINDS = new Set<string>(["bot", "task", "doc", "blob", "widget"]);

/** Checks whether a `(kind, id)` pair has valid canonical reference syntax. */
export function isValidMentionRef(kind: unknown, id: unknown): kind is MentionKind {
  if (typeof kind !== "string" || !VALID_KINDS.has(kind)) return false;
  if (typeof id !== "string" || id.length === 0 || id.length > 512) return false;
  // Reject control chars and whitespace in canonical ids.
  for (let i = 0; i < id.length; i++) {
    const code = id.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return false;
  }
  if (kind === "task") return /^[0-9]+$/.test(id);
  if (kind === "bot") return /^[a-z0-9][a-z0-9-]{0,39}$/.test(id);
  if (kind === "blob") return /^[a-f0-9]{64}$/i.test(id);
  if (kind === "doc") return !id.startsWith("/") && !id.includes("..");
  if (kind === "widget") return isStoreWidgetId(id);
  return false;
}

const SHA256_RE = /^[a-f0-9]{64}$/i;

function hasControlChars(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/** Validates and strips an untrusted persisted attachment ref to canonical fields only. */
export function sanitizeDraftAttachment(raw: unknown): Attachment | null {
  if (!raw || typeof raw !== "object") return null;
  const rec = raw as Record<string, unknown>;
  if (typeof rec.sha256 !== "string" || !SHA256_RE.test(rec.sha256)) return null;
  if (typeof rec.name !== "string" || rec.name.length === 0 || rec.name.length > 255 || hasControlChars(rec.name)) {
    return null;
  }
  const att: Attachment = {
    sha256: rec.sha256.toLowerCase(),
    name: rec.name,
  };
  if (rec.mime !== undefined) {
    if (rec.mime === null) {
      att.mime = null;
    } else if (typeof rec.mime === "string" && rec.mime.length <= 128 && !hasControlChars(rec.mime)) {
      att.mime = rec.mime;
    }
  }
  if (rec.size !== undefined) {
    if (rec.size === null) {
      att.size = null;
    } else if (typeof rec.size === "number" && Number.isSafeInteger(rec.size) && rec.size >= 0) {
      att.size = rec.size;
    }
  }
  return att;
}

/**
 * Validates and sanitizes an untrusted `{ text, mentions, attachments? }` payload
 * (from disk or rich clipboard). Strips all non-canonical properties, drops
 * overlapping, out-of-bounds, or malformed mentions and malformed attachments,
 * and enforces `MENTION_CAP` and `ATTACHMENT_CAP`.
 */
export function sanitizeCanonicalDraft(raw: unknown): CanonicalDraft | null {
  if (!raw || typeof raw !== "object") return null;
  const rec = raw as Record<string, unknown>;
  if (typeof rec.text !== "string") return null;
  const text = rec.text;
  const out: DraftMention[] = [];
  if (Array.isArray(rec.mentions)) {
    const candidates: DraftMention[] = [];
    for (const m of rec.mentions) {
      if (!m || typeof m !== "object") continue;
      const mr = m as Record<string, unknown>;
      if (!isValidMentionRef(mr.kind, mr.id)) continue;
      const offset = mr.offset;
      const length = mr.length;
      if (
        typeof offset !== "number" ||
        typeof length !== "number" ||
        !Number.isSafeInteger(offset) ||
        !Number.isSafeInteger(length) ||
        offset < 0 ||
        length <= 0 ||
        offset + length > text.length
      ) {
        continue;
      }
      const id = mr.kind === "blob" ? (mr.id as string).toLowerCase() : (mr.id as string);
      const token = `${mr.kind}:${id}`;
      // Verify the underlying text slice matches the canonical token so
      // untrusted payloads cannot spoof text/mention boundaries.
      if (text.slice(offset, offset + length) !== token) continue;
      candidates.push({ offset, length, kind: mr.kind, id });
    }
    candidates.sort((a, b) => a.offset - b.offset);
    let cursor = 0;
    for (const c of candidates) {
      if (out.length >= MENTION_CAP) break;
      if (c.offset < cursor) continue;
      out.push(c);
      cursor = c.offset + c.length;
    }
  }
  const atts: Attachment[] = [];
  if (Array.isArray(rec.attachments)) {
    for (const rawAtt of rec.attachments) {
      if (atts.length >= ATTACHMENT_CAP) break;
      const cleanAtt = sanitizeDraftAttachment(rawAtt);
      if (cleanAtt) atts.push(cleanAtt);
    }
  }
  return atts.length > 0 ? { text, mentions: out, attachments: atts } : { text, mentions: out };
}

/** True when a canonical draft has neither text nor attachments. */
export function isCanonicalDraftEmpty(draft: CanonicalDraft): boolean {
  return draft.text.length === 0 && (draft.attachments?.length ?? 0) === 0;
}

/** Encodes a canonical draft into the wire string passed over `getDraft`/`setDraft` IPC. */
export function encodeDraftWire(draft: CanonicalDraft): string {
  const atts = draft.attachments && draft.attachments.length > 0 ? draft.attachments : undefined;
  if (draft.mentions.length === 0 && !atts) return draft.text;
  return DRAFT_V2_PREFIX + JSON.stringify(atts ? { text: draft.text, mentions: draft.mentions, attachments: atts } : { text: draft.text, mentions: draft.mentions });
}

/** Decodes a wire string (plain v1 string or v2 canonical envelope) into a `CanonicalDraft`. */
export function decodeDraftWire(raw: string): CanonicalDraft {
  if (raw.startsWith(DRAFT_V2_PREFIX)) {
    try {
      const parsed = JSON.parse(raw.slice(DRAFT_V2_PREFIX.length));
      const clean = sanitizeCanonicalDraft(parsed);
      if (clean) return clean;
    } catch {
      // Fall back to empty/plain on corrupt envelope.
    }
  }
  return { text: raw, mentions: [] };
}

/** Converts a wire string into the canonical-only `DraftStore` v2 disk entry. */
export function wireToStoredEntry(raw: string): StoredDraftEntry {
  const decoded = decodeDraftWire(raw);
  return decoded.mentions.length > 0 || (decoded.attachments && decoded.attachments.length > 0) ? decoded : decoded.text;
}

/** Converts a `DraftStore` v2 (or v1) disk entry back to the IPC wire string. */
export function storedEntryToWire(entry: StoredDraftEntry): string {
  if (typeof entry === "string") return entry;
  return encodeDraftWire(entry);
}
