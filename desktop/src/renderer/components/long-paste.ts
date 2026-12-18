/**
 * Long plain-text paste conversion helpers (task 3903).
 *
 * Threshold rationale:
 * - Chat messages and drafts cap at `TEXT_CAP` (32,768 characters), while the
 *   composer textarea caps vertically at `--composer-max-height` (132px).
 * - 4,000 characters (~60-100 lines / ~600-800 words) leaves ordinary typing,
 *   short snippets, URLs, and paragraphs inline, while turning long handoffs,
 *   logs, and multiline code blocks into compact reversible attachment cards.
 * - Staying well under `TEXT_CAP` ensures "Show in text field" can restore a
 *   typical handoff back into the editable composer without hitting the draft
 *   or message cap.
 */

export const LONG_PASTE_THRESHOLD = 4000;
export const MAX_ATTACHMENTS = 10;
export const LONG_PASTE_MIME = "text/plain; charset=utf-8";

const TITLE_MAX_CHARS = 48;

/** Trigger conversion on the pasted payload alone, never on existing draft size. */
export function isLongPlainTextPaste(text: string): boolean {
  return text.length >= LONG_PASTE_THRESHOLD;
}

/**
 * Derive a compact single-line card title from the first meaningful line of
 * pasted text. Never mutates or replaces the underlying raw payload.
 */
export function titleOfPastedText(raw: string, maxChars = TITLE_MAX_CHARS): string {
  const first = raw
    .split(/\r?\n/)
    .map((line) => line.replace(/[\u0000-\u001f\u007f]+/g, " ").trim())
    .find((line) => line.length > 0);
  if (!first) return "Pasted text";
  const compact = first.replace(/\s+/g, " ");
  const chars = Array.from(compact);
  if (chars.length <= maxChars) return compact;
  return `${chars.slice(0, Math.max(1, maxChars - 1)).join("").trimEnd()}…`;
}

/**
 * Pick a unique, safe UTF-8 `.txt` filename for a pasted text attachment so
 * multiple text attachments in one message never collide on download (`axe chat file`).
 */
export function filenameOfPastedText(existingNames: Iterable<string>): string {
  const taken = new Set(existingNames);
  if (!taken.has("pasted-text.txt")) return "pasted-text.txt";
  let n = 2;
  while (taken.has(`pasted-text-${n}.txt`)) n++;
  return `pasted-text-${n}.txt`;
}

/** Encode raw pasted text as exact UTF-8 bytes without normalization or trimming. */
export function encodeUtf8(raw: string): Uint8Array {
  return new TextEncoder().encode(raw);
}

/**
 * Insert restored text at the composer's current caret or selection using
 * ordinary paste semantics, preserving surrounding draft text.
 */
export function insertAtSelection(current: string, insert: string, start: number, end: number): { text: string; caret: number } {
  const clamp = (n: number) => Math.max(0, Math.min(current.length, n));
  const from = Math.min(clamp(start), clamp(end));
  const to = Math.max(clamp(start), clamp(end));
  return {
    text: current.slice(0, from) + insert + current.slice(to),
    caret: from + insert.length,
  };
}
