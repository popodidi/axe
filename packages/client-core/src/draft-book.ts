/**
 * Unsent drafts, one per (server or profile, principal, chat), so a restart
 * never loses text. Writes are debounced; `flush()` runs before the app goes
 * away. An empty draft is deleted. The client passes in what it saved last
 * and how to save.
 */
import {
  isCanonicalDraftEmpty,
  sanitizeCanonicalDraft,
  storedEntryToWire,
  wireToStoredEntry,
  type StoredDraftEntry,
} from "./draft";
import type { Timers } from "./server-link";

export const DRAFT_DEBOUNCE_MS = 250;
const VERSION = 2;

/** `place`: the profile on Desktop, the server's address on a phone. `chat`: its id, or a name for what has no chat yet. */
export const draftKey = (place: string, principal: string, chat: number | string) => `${place}\u0000${principal}\u0000${chat}`;

export class DraftBook {
  private drafts = new Map<string, StoredDraftEntry>();
  private timer: unknown = null;

  /** `saved`: what `save` was last given; null or unreadable starts empty. */
  constructor(
    saved: string | null,
    private readonly save: (book: string) => void,
    private readonly timers: Timers,
  ) {
    try {
      const v = JSON.parse(saved ?? "") as { version?: number; drafts?: Record<string, unknown> };
      if ((v.version === 1 || v.version === VERSION) && v.drafts && typeof v.drafts === "object") {
        for (const [k, raw] of Object.entries(v.drafts)) {
          if (typeof raw === "string" && raw) {
            this.drafts.set(k, raw);
          } else if (v.version === VERSION && raw && typeof raw === "object") {
            const clean = sanitizeCanonicalDraft(raw);
            if (clean && !isCanonicalDraftEmpty(clean)) {
              const hasExtra = clean.mentions.length > 0 || (clean.attachments && clean.attachments.length > 0);
              this.drafts.set(k, hasExtra ? clean : clean.text);
            }
          }
        }
      }
    } catch {
      // Nothing saved yet, or unreadable: start empty.
    }
  }

  get(key: string): string {
    const entry = this.drafts.get(key);
    return entry ? storedEntryToWire(entry) : "";
  }

  set(key: string, text: string) {
    if (text) {
      const entry = wireToStoredEntry(text);
      const isEmpty = typeof entry === "string" ? !entry : isCanonicalDraftEmpty(entry);
      if (isEmpty) this.drafts.delete(key);
      else this.drafts.set(key, entry);
    } else {
      this.drafts.delete(key);
    }
    if (this.timer !== null) this.timers.clearTimeout(this.timer);
    this.timer = this.timers.setTimeout(() => {
      this.timer = null;
      this.write();
    }, DRAFT_DEBOUNCE_MS);
  }

  /** Forgets every draft of one place. */
  drop(place: string) {
    for (const key of [...this.drafts.keys()]) if (key.startsWith(`${place}\u0000`)) this.set(key, "");
    this.flush();
  }

  /** Writes now if a write is pending. */
  flush() {
    if (this.timer === null) return;
    this.timers.clearTimeout(this.timer);
    this.timer = null;
    this.write();
  }

  private write() {
    this.save(JSON.stringify({ version: VERSION, drafts: Object.fromEntries(this.drafts) }));
  }
}

/** The idempotency key of one message, kept with what it was made for. */
export type SendKey = { key: string; text: string; reply?: number; atts: string };

/** The key for a send: the same text, reply and attachments tried again keep
 * theirs, so the server returns the first post instead of a second. */
export function sendKeyFor(last: SendKey | null, text: string, reply: number | undefined, atts: string, newKey: () => string): SendKey {
  return last && last.text === text && last.reply === reply && last.atts === atts ? last : { key: newKey(), text, reply, atts };
}
