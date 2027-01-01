/**
 * What may go with a message, for every client: how many files, how large, when
 * they hold it back, and a long pasted text that becomes one of them.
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

import type { Attachment } from "@axe-os/api-types";
import { ATTACHMENT_CAP } from "./draft";
import { byteSize } from "./ref-view";

/** Whether a message attachment is shown as a picture. */
export function isImageAttachment(a: Pick<Attachment, "mime">): boolean {
  const ct = (a.mime?.split(";")[0] ?? "").trim().toLowerCase();
  return ct.startsWith("image/");
}

/** Splits a message's attachments into pictures (shown in a grid) and other files. */
export function splitAttachments<T extends Pick<Attachment, "mime">>(list: readonly T[]): { images: T[]; files: T[] } {
  const images: T[] = [];
  const files: T[] = [];
  for (const a of list) (isImageAttachment(a) ? images : files).push(a);
  return { images, files };
}

export const LONG_PASTE_THRESHOLD = 4000;
export const MAX_ATTACHMENTS = ATTACHMENT_CAP;
export const TOO_MANY_ATTACHMENTS = `At most ${MAX_ATTACHMENTS} attachments`;
export const LONG_PASTE_MIME = "text/plain; charset=utf-8";

type UploadState = { status: "uploading" | "ready" | "failed" };

/** How many more files fit: one that failed takes no place until it is tried again. */
export const attachmentRoom = (files: readonly UploadState[]) => Math.max(0, MAX_ATTACHMENTS - files.filter((f) => f.status !== "failed").length);

/** Why a message with these files cannot go yet; null: it can. */
export function heldBack(files: readonly UploadState[]): string | null {
  if (files.some((f) => f.status === "uploading")) return "Wait for the upload to finish";
  if (files.some((f) => f.status === "failed")) return "Remove or retry failed attachments before sending";
  return files.length > MAX_ATTACHMENTS ? TOO_MANY_ATTACHMENTS : null;
}

/** Why a file does not go to a server that takes `max` bytes (null: it does not say); null: it does. */
export const tooLarge = (name: string, size: number, max: number | null) => (max !== null && size > max ? `${name} is ${byteSize(size)}, and this server takes files up to ${byteSize(max)}` : null);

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
  return freeName("pasted-text.txt", existingNames);
}

/** `name`, or with a number before its ending where that is taken: `photo-2.jpg`. */
export function freeName(name: string, existingNames: Iterable<string>): string {
  const taken = new Set(existingNames);
  if (!taken.has(name)) return name;
  const [, stem, end] = /^(.+?)(\.[^.]*)?$/s.exec(name)!;
  let n = 2;
  while (taken.has(`${stem}-${n}${end ?? ""}`)) n++;
  return `${stem}-${n}${end ?? ""}`;
}
