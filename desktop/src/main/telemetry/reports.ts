/**
 * Problem reports of this Mac: the files `axe report` has too
 * (`<dir>/reports/<code>.json`, `crates/axe-core/src/telemetry/report.rs`),
 * kept for 90 days. A report is opened as a GitHub issue that the user
 * submits; what the link has no room for is in `<dir>/reports/<code>/`.
 */
import { randomInt } from "node:crypto";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import lists from "../../../../telemetry/report.json";
import { titleOf } from "../../shared/issue";
import type { ReportView } from "../../shared/privacy";
import { writeWhole } from "./choices";
import { logLines } from "./store";

const HOUR = 3600;
const KEEP = 90 * 86_400;
export const MAX = { text: 10_000, activity: 5000, activityBytes: 1 << 20 };

export type Line = Record<string, unknown>;
export type System = { app: string; version: [number, number, number]; release: string; os: string; os_version: string; arch: string };
/** `Report` of the command line, as it is kept. */
export type Report = {
  code: string;
  at: number;
  /** An agent prepared it, and the user has not looked at it yet. */
  agent: boolean;
  /** Who prepared it, for the user. Never in the issue. */
  by?: string;
  text: string;
  system?: string;
  activity?: Line[];
  errors?: string[];
  /** A PNG or JPEG, in base64. */
  screenshot?: string;
  /** When its issue was last opened in the browser. Whether it was submitted there, Axe does not know. */
  opened_at?: number;
};

const EVENTS = lists.events as unknown as Record<string, Record<string, string>>;
const NAMES = new Map(Object.entries(lists.names as Record<string, string[]>).map(([list, names]) => [list, new Set(names)]));
const PROCESSES = ["server", "node", "mono", "desktop"];

/** A line of the log as a report may hold it: listed events, fields and names, numbers, and nothing else (`report::line`). */
export function reportLine(v: unknown): Line | null {
  if (!v || typeof v !== "object") return null;
  const { event } = v as { event?: unknown };
  const fields = typeof event === "string" && Object.hasOwn(EVENTS, event) ? EVENTS[event] : null;
  if (!fields) return null;
  const count = (n: unknown) => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
  const out: Line = {};
  const keep = (k: string, x: unknown, good: boolean) => {
    if (good) out[k] = x;
  };
  for (const [k, x] of Object.entries(v)) {
    const kind = Object.hasOwn(fields, k) ? fields[k] : undefined;
    if (k === "event") out[k] = x;
    else if (["at", "at_ms", "seq", "run"].includes(k) || kind === "count") keep(k, x, count(x));
    else if (k === "process") keep(k, x, PROCESSES.includes(x as string));
    else if (kind === "number") keep(k, x, typeof x === "number" && Number.isFinite(x));
    else if (kind === "bool") keep(k, x, typeof x === "boolean");
    else if (kind && typeof x === "string") out[k] = x === "none" || NAMES.get(kind.slice("name:".length))?.has(x) ? x : "other";
  }
  return "at" in out ? out : null;
}

/** The last hour of every axe process of this Mac and of `more` (the server's), oldest first: single events, and the totals of the hours that touch it. */
export async function lastHour(dir: string, now: number, more: unknown[] = []): Promise<Line[]> {
  const here = await logLines(dir, now - 2 * HOUR);
  const seen = new Set<string>();
  const all = [...here, ...more].flatMap((v): [string, Line][] => {
    const l = reportLine(v);
    if (!l) return [];
    const lasts = String(l.event).endsWith("_single") ? HOUR : 2 * HOUR;
    const text = JSON.stringify(Object.entries(l).sort(([a], [b]) => (a < b ? -1 : 1)));
    // A server on this Mac has the same files.
    if (Number(l.at) + lasts <= now || seen.has(text)) return [];
    seen.add(text);
    return [[text, l]];
  });
  const when = (l: Line) => Number(l.at) * 1000 + Number(l.at_ms ?? 0);
  all.sort(([, a], [, b]) => when(b) - when(a));
  let bytes = 0;
  const fits = all.slice(0, MAX.activity).filter(([, l]) => (bytes += JSON.stringify(l).length + 1) <= MAX.activityBytes);
  return fits.map(([, l]) => l).reverse();
}

const LETTERS = "23456789ABCDEFGHJKMNPQRSTVWXYZ";
/** Also: a file name it is safe to look up. */
export const isCode = (v: unknown): v is string => typeof v === "string" && /^AX-[2-9A-HJKMNP-TV-Z]{4}$/.test(v);

export const viewOf = (r: Report): ReportView => ({ code: r.code, title: titleOf(r.text), at: r.at, agent: r.agent, by: r.by ?? null, openedAt: r.opened_at ?? null });

export class Reports {
  constructor(private readonly dir: string) {}

  private path(code: string) {
    if (!isCode(code)) throw new Error("not a report's code");
    return join(this.dir, "reports", `${code}.json`);
  }

  /** What the user knows it by: `AX-7K2M`. */
  async newCode(): Promise<string> {
    const taken = new Set(await readdir(join(this.dir, "reports")).catch(() => []));
    for (;;) {
      const code = `AX-${Array.from({ length: 4 }, () => LETTERS[randomInt(LETTERS.length)]).join("")}`;
      if (!taken.has(`${code}.json`)) return code;
    }
  }

  async keep(r: Report) {
    const path = this.path(r.code);
    await mkdir(join(this.dir, "reports"), { recursive: true, mode: 0o700 });
    await writeWhole(path, JSON.stringify(r));
  }

  /** Writes the files of an issue, in place of those of an earlier look at the same report. The folder they are in; null: there are none. */
  async attach(code: string, files: { name: string; bytes: Buffer | string }[]): Promise<string | null> {
    const folder = this.path(code).replace(/\.json$/, "");
    await rm(folder, { recursive: true, force: true });
    if (!files.length) return null;
    await mkdir(folder, { recursive: true, mode: 0o700 });
    for (const f of files) await writeFile(join(folder, f.name), f.bytes, { mode: 0o600, flag: "wx" });
    return folder;
  }

  async get(code: string): Promise<Report | null> {
    try {
      const r = JSON.parse(await readFile(this.path(code), "utf8")) as Report;
      if (r.code !== code || typeof r.at !== "number" || typeof r.text !== "string") return null;
      // Whoever changed the file: an issue has listed names and numbers only.
      return { ...r, ...(r.activity && { activity: r.activity.map(reportLine).filter((l) => l !== null) }) };
    } catch {
      return null;
    }
  }

  /** Newest first. Those past 90 days are deleted. */
  async list(now: number): Promise<Report[]> {
    const names = await readdir(join(this.dir, "reports")).catch(() => []);
    const all = await Promise.all(names.filter((n) => n.endsWith(".json")).map((n) => n.slice(0, -5)).filter(isCode).map((c) => this.get(c)));
    const out: Report[] = [];
    for (const r of all) {
      if (!r) continue;
      if (r.at + KEEP < now) await this.remove(r.code);
      else out.push(r);
    }
    return out.sort((a, b) => b.at - a.at);
  }

  async remove(code: string) {
    await this.attach(code, []);
    await rm(this.path(code), { force: true });
  }
}
