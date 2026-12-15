/**
 * Unsent drafts on disk, one per (profile, principal, chat), so a restart
 * or profile switch never loses text. Writes are debounced (~250 ms) and
 * atomic (temp file then rename, mode 0600); `flush()` runs on quit. An
 * empty draft is deleted.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export const DEBOUNCE_MS = 250;
const VERSION = 1;

export const draftKey = (profile: string, principal: string, chat: number) => `${profile}\u0000${principal}\u0000${chat}`;

type Timers = { setTimeout(fn: () => void, ms: number): unknown; clearTimeout(h: unknown): void };

export class DraftStore {
  private drafts = new Map<string, string>();
  private timer: unknown = null;

  constructor(
    readonly file: string,
    private readonly timers: Timers = {
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
    },
  ) {
    try {
      const v = JSON.parse(readFileSync(file, "utf8")) as { version?: number; drafts?: Record<string, unknown> };
      if (v.version === VERSION && v.drafts && typeof v.drafts === "object")
        for (const [k, t] of Object.entries(v.drafts)) if (typeof t === "string" && t) this.drafts.set(k, t);
    } catch {
      // No file yet, or an unreadable one: start empty.
    }
  }

  get(key: string): string {
    return this.drafts.get(key) ?? "";
  }

  set(key: string, text: string) {
    if (text) this.drafts.set(key, text);
    else this.drafts.delete(key);
    if (this.timer !== null) this.timers.clearTimeout(this.timer);
    this.timer = this.timers.setTimeout(() => {
      this.timer = null;
      this.write();
    }, DEBOUNCE_MS);
  }

  /** Writes now if a write is pending. */
  flush() {
    if (this.timer === null) return;
    this.timers.clearTimeout(this.timer);
    this.timer = null;
    this.write();
  }

  private write() {
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify({ version: VERSION, drafts: Object.fromEntries(this.drafts) }), { mode: 0o600 });
    renameSync(tmp, this.file);
  }
}
