/**
 * The one persisted renderer-state layer in Main: a JSON file holding one
 * opaque entry per profileId, `{ version: 1, workspaces: { <id>: entry } }`
 * (the key predates `ui-state.json`); the renderer owns each entry's schema
 * and version, and validates it on read. Two files use it: `workspaces.json`
 * (the canvas: tabs, split trees, panes) and `ui-state.json` (the companion
 * and other durable view choices, `src/renderer/ui-state.ts`). A reload keeps
 * the entries in Main's memory; a relaunch reads the file. A missing,
 * unreadable or other-version file starts empty. Writes are debounced
 * (~250 ms) and atomic (temp file then rename, mode 0600); `flush()` runs on
 * quit.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export const STATE_DEBOUNCE_MS = 250;
export const MAX_WORKSPACE_BYTES = 512 * 1024;
export const MAX_UI_STATE_BYTES = 16 * 1024;
const VERSION = 1;

type Timers = { setTimeout(fn: () => void, ms: number): unknown; clearTimeout(h: unknown): void };

export class ProfileStateStore {
  private entries = new Map<string, unknown>();
  private timer: unknown = null;

  constructor(
    readonly file: string | null,
    private readonly maxBytes: number = MAX_WORKSPACE_BYTES,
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
      if (encoded.length > this.maxBytes) return;
      this.entries.set(profileId, JSON.parse(encoded));
    }
    if (!this.file) return;
    if (this.timer !== null) this.timers.clearTimeout(this.timer);
    this.timer = this.timers.setTimeout(() => {
      this.timer = null;
      this.write();
    }, STATE_DEBOUNCE_MS);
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
