/**
 * Persisted canvas workspace state on disk, one entry per profileId, so a
 * restart or profile switch restores split layout, per-pane component
 * configs/bindings, and bounded UI state. Writes are debounced (~250 ms) and
 * atomic (temp file then rename, mode 0600); `flush()` runs on quit.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export const WORKSPACE_DEBOUNCE_MS = 250;
export const MAX_WORKSPACE_BYTES = 512 * 1024;
const VERSION = 1;

type Timers = { setTimeout(fn: () => void, ms: number): unknown; clearTimeout(h: unknown): void };

export class WorkspaceStore {
  private entries = new Map<string, unknown>();
  private timer: unknown = null;

  constructor(
    readonly file: string | null,
    private readonly timers: Timers = {
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
    },
  ) {
    if (!file) return;
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as { version?: number; workspaces?: Record<string, unknown> };
      if (parsed.version === VERSION && parsed.workspaces && typeof parsed.workspaces === "object") {
        for (const [profileId, state] of Object.entries(parsed.workspaces)) {
          if (state && typeof state === "object") {
            this.entries.set(profileId, state);
          }
        }
      }
    } catch {
      // Missing or unreadable file: start empty.
    }
  }

  get(profileId: string): unknown | null {
    return this.entries.get(profileId) ?? null;
  }

  set(profileId: string, state: unknown | null): void {
    if (state === null || state === undefined) {
      this.entries.delete(profileId);
    } else {
      const encoded = JSON.stringify(state);
      if (encoded.length > MAX_WORKSPACE_BYTES) return;
      this.entries.set(profileId, JSON.parse(encoded));
    }
    if (!this.file) return;
    if (this.timer !== null) this.timers.clearTimeout(this.timer);
    this.timer = this.timers.setTimeout(() => {
      this.timer = null;
      this.write();
    }, WORKSPACE_DEBOUNCE_MS);
  }

  flush(): void {
    if (this.timer === null || !this.file) return;
    this.timers.clearTimeout(this.timer);
    this.timer = null;
    this.write();
  }

  private write(): void {
    if (!this.file) return;
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify({ version: VERSION, workspaces: Object.fromEntries(this.entries) }), { mode: 0o600 });
    renameSync(tmp, this.file);
  }
}
