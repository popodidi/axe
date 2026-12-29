/**
 * Unsent drafts on disk (`DraftBook` in packages/client-core). Each write is
 * atomic (temp file then rename, mode 0600); `flush()` runs on quit.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { DraftBook, type Timers } from "@axe-os/client-core";

const realTimers: Timers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

function read(file: string): string | null {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

export class DraftStore extends DraftBook {
  constructor(
    readonly file: string,
    timers: Timers = realTimers,
  ) {
    super(
      read(file),
      (book) => {
        mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
        const tmp = `${file}.tmp`;
        writeFileSync(tmp, book, { mode: 0o600 });
        renameSync(tmp, file);
      },
      timers,
    );
  }
}
