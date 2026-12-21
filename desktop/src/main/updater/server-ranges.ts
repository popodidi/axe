/**
 * The Axe versions each profile's server last said it works with
 * (`desktop_compat` from `GET /api/version`), kept in
 * `<userData>/server-ranges.json` so the updater knows them for profiles
 * that are not active (UpdateService `servers`). A server that publishes
 * no range (a `sha-<commit>` build, an older server) is dropped: unbounded.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { rangeOf, type DesktopRange } from "../../shared/desktop-compat";
import type { ServerRange } from "../../shared/updates";

type Seen = { host: string; range: DesktopRange };

export class ServerRanges {
  private seen: Record<string, Seen> = {};

  constructor(private readonly file: string | null) {
    if (!file || !existsSync(file)) return;
    try {
      const raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, { host?: unknown; range?: unknown }>;
      for (const [id, v] of Object.entries(raw ?? {})) {
        const range = rangeOf(v?.range);
        if (range && typeof v.host === "string") this.seen[id] = { host: v.host, range };
      }
    } catch {
      // Unreadable: learned again on the next connect.
    }
  }

  /** What `profile`'s server said (null: no range). True when it changed. */
  record(profile: string, host: string, range: DesktopRange | null): boolean {
    const was = this.seen[profile];
    if (range ? was && was.host === host && JSON.stringify(was.range) === JSON.stringify(range) : !was) return false;
    if (range) this.seen[profile] = { host, range };
    else delete this.seen[profile];
    this.write();
    return true;
  }

  /** The active profile's range and the others', named by `name` (profiles
   * that no longer exist are left out). */
  view(active: string | null, name: (id: string) => string | undefined): { active: ServerRange | null; others: ServerRange[] } {
    let a: ServerRange | null = null;
    const others: ServerRange[] = [];
    for (const [id, v] of Object.entries(this.seen)) {
      const profile = name(id);
      if (profile === undefined) continue;
      if (id === active) a = { profile, ...v };
      else others.push({ profile, ...v });
    }
    return { active: a, others };
  }

  private write() {
    const f = this.file;
    if (!f) return;
    mkdirSync(dirname(f), { recursive: true, mode: 0o700 });
    const tmp = `${f}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.seen, null, 2) + "\n");
    renameSync(tmp, f);
  }
}
