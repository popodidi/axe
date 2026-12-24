/**
 * What waits to be sent, on disk (`send/outbox.rs` in axe-core): one file a
 * batch, `<made at>-<kind>-<events>-<batch id>.batch`. It is there whole or
 * not at all, and goes only once its batch is stored elsewhere.
 */
import { mkdir, open, readFile, readdir, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { LIMITS } from "../../../shared/telemetry";
import { QUESTIONS } from "../choices";
import type { LogLine } from "./batch";
import { DAY, type Lost } from "./batches";

export const MAX_BYTES = 10_000_000;
export type Kind = "basic" | "usage";
export type Waiting = { name: string; made: number; kind: Kind; events: number; id: string; bytes: number };

export class Outbox {
  readonly dir: string;
  private tmp = 0;

  constructor(telemetryDir: string) {
    this.dir = join(telemetryDir, "send", "desktop");
  }

  /** Writes `data` as `name`: whole, or not at all. */
  async write(name: string, data: string | Uint8Array) {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const tmp = join(this.dir, `${name}.${process.pid}-${++this.tmp}.tmp`);
    try {
      const f = await open(tmp, "wx", 0o600);
      try {
        await f.writeFile(data);
        // On the disk before it has its name, or a power cut leaves half.
        await f.sync();
      } finally {
        await f.close();
      }
      await rename(tmp, join(this.dir, name));
    } catch (e) {
      await rm(tmp, { force: true }).catch(() => {});
      throw e;
    }
  }

  /** Adds a batch. The same one again changes nothing. */
  async put(made: number, kind: Kind, events: number, id: string, data: Uint8Array) {
    if ((await this.waiting()).some((w) => w.id === id)) return;
    await this.write(`${made}-${kind}-${events}-${id}.batch`, data);
  }

  /** Every batch, oldest first. */
  async waiting(): Promise<Waiting[]> {
    const out: Waiting[] = [];
    for (const name of await readdir(this.dir).catch(() => [])) {
      const m = /^(\d+)-(basic|usage)-(\d+)-([0-9a-f]{32})\.batch$/.exec(name);
      const s = m && (await stat(join(this.dir, name)).catch(() => null));
      if (m && s) out.push({ name, made: Number(m[1]), kind: m[2] as Kind, events: Number(m[3]), id: m[4], bytes: s.size });
    }
    return out.sort((a, b) => a.made - b.made || (a.id < b.id ? -1 : 1));
  }

  read(name: string): Promise<Buffer | null> {
    return readFile(join(this.dir, name)).catch(() => null);
  }

  /** `state.json`; null: there is none. Throws when it cannot be read. */
  state(): Promise<string | null> {
    return readFile(join(this.dir, "state.json"), "utf8").catch((e: NodeJS.ErrnoException) => {
      if (e.code === "ENOENT" || e.code === "ENOTDIR") return null;
      throw e;
    });
  }

  /** Takes the answers about Usage nobody told of yet: whoever moves the file away does. */
  async takeQuestions() {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    await rename(join(this.dir, "..", "..", QUESTIONS), join(this.dir, QUESTIONS)).catch(() => {});
  }

  async questions(): Promise<LogLine[]> {
    const text = await readFile(join(this.dir, QUESTIONS), "utf8").catch(() => "");
    return text.split("\n").flatMap((l): LogLine[] => {
      try {
        const v: unknown = JSON.parse(l);
        return v && typeof v === "object" ? [v as LogLine] : [];
      } catch {
        return [];
      }
    });
  }

  /** Whether it is gone. */
  remove(w: Waiting) {
    return rm(join(this.dir, w.name), { force: true }).then(() => true, () => false);
  }

  /** Gives up what waited for more than seven days, then the oldest until the rest fits. */
  async trim(now: number, maxBytes: number): Promise<Lost> {
    const lost = { batches: 0, events: 0 };
    const all = await this.waiting();
    let total = all.reduce((sum, w) => sum + w.bytes, 0);
    for (const w of all) {
      const old = w.made + LIMITS.keep_seconds <= now || w.made > now + DAY;
      if ((!old && total <= maxBytes) || !(await this.remove(w))) continue;
      total -= w.bytes;
      lost.batches++;
      lost.events += w.events;
    }
    return lost;
  }

  /** Deletes the batches of these kinds: the user turned them off. */
  async clear(kinds: Kind[]) {
    for (const w of await this.waiting()) if (kinds.includes(w.kind)) await this.remove(w);
  }

  /** What a killed process left half written. */
  async sweep() {
    for (const f of await readdir(this.dir).catch(() => [])) if (f.endsWith(".tmp")) await rm(join(this.dir, f), { force: true }).catch(() => {});
  }
}
