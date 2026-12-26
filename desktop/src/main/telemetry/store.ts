/**
 * The activity log's files, the same ones `axe server` and `axe node` keep
 * (crates/axe-core/src/telemetry/store.rs says how they work), under the
 * process name `desktop`:
 *
 * - `desktop-<slot>-<day>-<part>.jsonl`: hourly counts, errors and slow
 *   calls, for seven days;
 * - `desktop-<slot>.open`: the current hour's counts, replaced every minute;
 *   one that is left over at the next start means the app crashed;
 * - `desktop-<slot>-<start>.recent`: single events in order, for an hour.
 *
 * All axe processes of the machine share the folder and its 50 MB. Everything
 * here is asynchronous but `last`, for a process that ends.
 */
import { appendFileSync, existsSync, readFileSync, rmSync } from "node:fs";
import { appendFile, link, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { LIMITS } from "../../shared/telemetry";

const DAY = 86_400;
/** Left free below the limit for what other processes write between two checks. */
const MARGIN = 4 << 20;
const PART_BYTES = 4 << 20;
const SLOTS = 8;
/** The hour's single events together, and one of their files. */
export const RECENT_BYTES = 2_000_000;
const RECENT_PART_BYTES = 250_000;
const RECENT_PART_SECONDS = 600;
/** The files of every axe process (`PROCESSES` in store.rs); any other file is never touched. */
const OURS = /^(server|node|mono|desktop)-\d+(-(\d{8})-(\d+)\.jsonl|-\d+\.recent|\.open|\.tmp)$/;

export type Line = { at: number; text: string };

const dayName = (at: number) => new Date(at * 1000).toISOString().slice(0, 10).replaceAll("-", "");
const joined = (lines: string[]) => lines.map((l) => l + "\n").join("");

type Entry = { name: string; bytes: number; mtime: number; day?: string; part: number };

export class TelemetryStore {
  /** The day file and the recent file written last. */
  private day = { name: "", key: "", part: 0, bytes: 0, torn: false };
  private recent = { name: "", since: 0, bytes: 0 };

  private constructor(
    private readonly dir: string,
    private readonly slot: string,
    private readonly owner: string,
    private readonly maxBytes: number,
  ) {}

  /** Takes a free slot. `crashed`: the app that had it did not stop by itself; its last hour is in the log now. */
  static async open(dir: string, now: number, o: { maxBytes?: number; pid?: number } = {}): Promise<{ store: TelemetryStore; crashed: boolean }> {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const pid = o.pid ?? process.pid;
    const owner = `${pid} ${now} ${Math.random().toString(36).slice(2)}`;
    for (let n = 1; n <= SLOTS; n++) {
      const slot = `desktop-${n}`;
      if (!(await takeLock(join(dir, `${slot}.lock`), owner))) continue;
      const store = new TelemetryStore(dir, slot, owner, o.maxBytes ?? LIMITS.max_bytes);
      return { store, crashed: await store.recover(now) };
    }
    throw new Error(`${SLOTS} Axe windows record already`);
  }

  /** Whether it is the first app here: the one that sends. */
  get first() {
    return this.slot === "desktop-1";
  }

  /** This slot's lines of `from..until` (Unix seconds) whose event is wanted, oldest first. */
  async lines(from: number, until: number, wants: (event: string) => boolean): Promise<Record<string, unknown>[]> {
    const [first, last] = [dayName(from), dayName(until)];
    const files = (await entries(this.dir)).filter((e) => e.day && e.name.startsWith(`${this.slot}-`) && e.day >= first && e.day <= last);
    const out = new Map<string, Record<string, unknown>>();
    for (const name of [...files.sort((a, b) => (a.day! < b.day! ? -1 : a.day! > b.day! ? 1 : a.part - b.part)).map((e) => e.name), `${this.slot}.open`]) {
      for (const l of (await readFile(join(this.dir, name), "utf8").catch(() => "")).split("\n")) {
        // Cheaper than parsing what is not wanted.
        const at = Number(/"at":(\d+)/.exec(l)?.[1]);
        if (!(at >= from && at < until) || !wants(/"event":"(\w+)"/.exec(l)?.[1] ?? "")) continue;
        try {
          // A crash between two writes can leave a line in both kinds of file.
          out.set(l, JSON.parse(l) as Record<string, unknown>);
        } catch {
          // Cut short.
        }
      }
    }
    return [...out].sort(([a, x], [b, y]) => Number(x.at) - Number(y.at) || (a < b ? -1 : 1)).map(([, v]) => v);
  }

  /** Whether the slot is still this process's. */
  private async mine() {
    return (await readFile(this.path(".lock"), "utf8").catch(() => "")) === this.owner;
  }

  private path(ending: string) {
    return join(this.dir, this.slot + ending);
  }

  /** What an app that crashed left: the lines of its last hour that are not in the log yet. */
  private async recover(now: number): Promise<boolean> {
    await rm(this.path(".tmp"), { force: true });
    const text = await readFile(this.path(".open"), "utf8").catch(() => null);
    if (text === null) return false;
    const lines: Line[] = [];
    for (const l of text.split("\n")) {
      try {
        const at: unknown = JSON.parse(l).at;
        if (typeof at === "number") lines.push({ at, text: l });
      } catch {
        // Cut short.
      }
    }
    const there = new Set<string>();
    for (const e of await entries(this.dir)) {
      if (lines.length && e.name.startsWith(`${this.slot}-`) && e.day === dayName(lines[0].at))
        for (const l of (await readFile(join(this.dir, e.name), "utf8")).split("\n")) there.add(l);
    }
    await this.append(lines.filter((l) => !there.has(l.text)), now);
    await rm(this.path(".open"), { force: true });
    return true;
  }

  /** Keeps the current hour's counts, whole: a reader sees the old ones or the new ones. */
  async checkpoint(lines: string[]) {
    if (!(await this.mine())) throw new Error("another process has this slot");
    await writeFile(this.path(".tmp"), joined(lines), { mode: 0o600 });
    await rename(this.path(".tmp"), this.path(".open"));
  }

  /** Ends an hour: its counts go to the log. A crash in between loses none, since `recover` adds what is missing. */
  async close(lines: Line[], now: number) {
    await this.checkpoint(lines.map((l) => l.text));
    await this.append(lines, now);
    await rm(this.path(".open"), { force: true });
  }

  /** Adds lines to the files of their days. */
  async append(lines: Line[], now: number) {
    if (lines.length === 0) return;
    if (!(await this.mine())) throw new Error("another process has this slot");
    await prune(this.dir, now, this.maxBytes, bytesOf(lines));
    const days = Map.groupBy(lines, (l) => dayName(l.at));
    for (const [day, of] of days) {
      const text = joined(of.map((l) => l.text));
      if (this.day.key !== day) {
        const last = (await entries(this.dir)).filter((e) => e.day === day && e.name.startsWith(`${this.slot}-`)).sort((a, b) => b.part - a.part)[0];
        // Another run's file may end in a line cut short.
        this.day = { name: "", key: day, part: last?.part ?? 1, bytes: last?.bytes ?? 0, torn: !!last };
      }
      if (this.day.bytes > 0 && this.day.bytes + text.length > PART_BYTES) this.day = { ...this.day, part: this.day.part + 1, bytes: 0, torn: false };
      this.day.name = `${this.slot}-${day}-${this.day.part}.jsonl`;
      const torn = this.day.torn;
      this.day.torn = true;
      await appendFile(join(this.dir, this.day.name), torn ? "\n" + text : text, { mode: 0o600 });
      this.day.torn = false;
      this.day.bytes += text.length;
    }
  }

  /** Adds single events, in order, and drops the oldest past an hour or [`RECENT_BYTES`]. */
  async appendRecent(lines: Line[], now: number) {
    if (lines.length === 0) return;
    if (!(await this.mine())) throw new Error("another process has this slot");
    const text = joined(lines.map((l) => l.text));
    const r = this.recent;
    if (!r.name || now - r.since >= RECENT_PART_SECONDS || r.bytes + text.length > RECENT_PART_BYTES) {
      // A name of its own even when two start within a millisecond.
      const from = Math.max(Date.now(), Number(/-(\d+)\.recent$/.exec(r.name)?.[1] ?? 0) + 1);
      this.recent = { name: `${this.slot}-${from}.recent`, since: now, bytes: 0 };
    }
    await prune(this.dir, now, this.maxBytes, text.length);
    const all = (await entries(this.dir)).filter((e) => e.name.endsWith(".recent") && e.name.startsWith(`${this.slot}-`)).sort((a, b) => a.part - b.part);
    let total = all.reduce((n, e) => n + e.bytes, text.length);
    for (const e of all) {
      if (total <= RECENT_BYTES) break;
      await rm(join(this.dir, e.name), { force: true });
      total -= e.bytes;
    }
    await appendFile(join(this.dir, this.recent.name), text, { mode: 0o600 });
    this.recent.bytes += text.length;
  }

  /**
   * The last write of a process that ends, in one go. `unsure`: some of these
   * lines were being written just now, so only those not there yet are added.
   * Without the open file the next start knows this one ended well.
   */
  last(lines: Line[], recent: Line[], now: number, unsure: boolean) {
    const write = (name: string, of: Line[]) => {
      const path = join(this.dir, name);
      const there = new Set(unsure && existsSync(path) ? readFileSync(path, "utf8").split("\n") : []);
      const add = of.map((l) => l.text).filter((t) => !there.has(t));
      if (add.length) appendFileSync(path, "\n" + joined(add), { mode: 0o600 });
    };
    for (const [day, of] of Map.groupBy(lines, (l) => dayName(l.at))) write(`${this.slot}-${day}-${day === this.day.key ? this.day.part : 1}.jsonl`, of);
    write(this.recent.name || `${this.slot}-${now * 1000}.recent`, recent);
    rmSync(this.path(".open"), { force: true });
    rmSync(this.path(".lock"), { force: true });
  }
}

/** Makes the lock file whole or not at all; one whose process is gone is taken over. */
async function takeLock(path: string, owner: string): Promise<boolean> {
  const mine = `${path}.${owner.replaceAll(" ", "-")}`;
  await writeFile(mine, owner, { mode: 0o600 });
  try {
    for (let again = false; ; again = true) {
      try {
        await link(mine, path);
        return true;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST" || again) return false;
      }
      const pid = Number((await readFile(path, "utf8").catch(() => "")).split(" ")[0]);
      if (pid > 0 && alive(pid)) return false;
      await rm(path, { force: true });
    }
  } finally {
    await rm(mine, { force: true });
  }
}

/** Runs `change` as the first app here, for one that does not record. Not while another app is the first. */
export async function asFirst(dir: string, now: number, change: () => Promise<void>) {
  if (!existsSync(dir)) return;
  const lock = join(dir, "desktop-1.lock");
  if (!(await takeLock(lock, `${process.pid} ${now} ${Math.random().toString(36).slice(2)}`))) return;
  try {
    await change();
  } finally {
    await rm(lock, { force: true });
  }
}

function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

const bytesOf = (lines: Line[]) => lines.reduce((n, l) => n + l.text.length + 1, 0);

/** The log's files in `dir`, of every axe process. */
async function entries(dir: string): Promise<Entry[]> {
  const out: Entry[] = [];
  for (const name of await readdir(dir).catch(() => [])) {
    const m = OURS.exec(name);
    const s = m && (await stat(join(dir, name)).catch(() => null));
    if (!m || !s) continue;
    out.push({ name, bytes: s.size, mtime: s.mtimeMs / 1000, day: m[3], part: Number(m[4] ?? /-(\d+)\.recent$/.exec(name)?.[1] ?? 0) });
  }
  return out;
}

/** Deletes what is too old, then the oldest day files until `incoming` more bytes fit. */
export async function prune(dir: string, now: number, maxBytes: number = LIMITS.max_bytes, incoming = 0) {
  const all = await entries(dir);
  const firstDay = dayName(now - LIMITS.keep_seconds + DAY);
  const old = (e: Entry) => (e.day ? e.day < firstDay : e.mtime + (e.name.endsWith(".recent") ? LIMITS.recent_seconds : LIMITS.keep_seconds) <= now);
  const kept: Entry[] = [];
  for (const e of all) {
    if (old(e)) await rm(join(dir, e.name), { force: true });
    else kept.push(e);
  }
  let total = kept.reduce((n, e) => n + e.bytes, incoming);
  const limit = maxBytes - Math.min(MARGIN, maxBytes / 4);
  for (const e of kept.filter((k) => k.day).sort((a, b) => (a.day! === b.day! ? a.part - b.part : a.day! < b.day! ? -1 : 1))) {
    if (total <= limit) break;
    await rm(join(dir, e.name), { force: true });
    total -= e.bytes;
  }
}

/** Every line of every axe process in `dir` from `from` (Unix seconds) on, with its `process`, oldest first. */
export async function logLines(dir: string, from: number): Promise<Record<string, unknown>[]> {
  const out = new Map<string, Record<string, unknown>>();
  for (const e of await entries(dir)) {
    if (e.name.endsWith(".tmp") || (e.day && e.day < dayName(from))) continue;
    const process = e.name.split("-")[0];
    for (const l of (await readFile(join(dir, e.name), "utf8").catch(() => "")).split("\n")) {
      if (!(Number(/"at":(\d+)/.exec(l)?.[1]) >= from)) continue;
      try {
        // A crash between two writes can leave a line in two files; a single event is in the recent one too.
        out.set(`${process} ${l}`, { process, ...(JSON.parse(l) as Record<string, unknown>) });
      } catch {
        // Cut short.
      }
    }
  }
  const when = (l: Record<string, unknown>) => Number(l.at) * 1000 + Number(l.at_ms ?? 0);
  return [...out.values()].sort((a, b) => when(a) - when(b));
}
