/**
 * Problem reports of this Mac: the files `axe report` has too
 * (`<dir>/reports/<code>.json`, `crates/axe-core/src/telemetry/report.rs`),
 * in the public format of `telemetry/src/report.rs`. A draft until it is
 * sent; kept for 90 days.
 */
import { randomBytes } from "node:crypto";
import { mkdir, readFile, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import lists from "../../../../telemetry/report.json";
import type { ReportFull, ReportView } from "../../shared/privacy";
import { writeWhole } from "./choices";
import { logLines } from "./store";

export const PATH = "/v1/reports";
export const CONTENT_TYPE = "application/json";
const HOUR = 3600;
const KEEP = 90 * 86_400;
export const MAX = { bytes: 6 << 20, text: 10_000, activity: 5000, errors: 50, error: 2000, screenshot: 3 << 20, activityBytes: 1 << 20 };

export type Line = Record<string, unknown>;
export type System = { app: string; version: [number, number, number]; release: string; os: string; os_version: string; arch: string };
/** `Report::json` of the library. */
export type Report = {
  id: string;
  code: string;
  at: number;
  sent: "person" | "agent" | "automatic";
  problem: string;
  area: string;
  text?: string;
  system?: System;
  activity?: Line[];
  errors?: string[];
  screenshot?: string;
};
/** `by`: who prepared it, for the user. Never sent. */
export type Kept = { report: Report; by?: string; sent_at?: number; failed?: string };

export const problemOf = (name?: string) => (name && lists.problems.includes(name) ? name : "other");
export const areaOf = (name?: string) => (name && lists.areas.includes(name) ? name : "other");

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
/** What the user quotes when asking for help: `AX-7K2M` (`report::code`). */
export function codeOf(id: Uint8Array): string {
  let n = Buffer.from(id).readUInt32BE(0);
  let out = "AX-";
  for (let i = 0; i < 4; i++, n = Math.floor(n / LETTERS.length)) out += LETTERS[n % LETTERS.length];
  return out;
}
/** Also: a file name it is safe to look up. */
export const isCode = (v: unknown): v is string => typeof v === "string" && /^AX-[2-9A-HJKMNP-TV-Z]{4}$/.test(v);

/** Why the other side would refuse it, if so (`Report::check`). */
export function check(r: Report): string | null {
  const bytes = (s: string) => Buffer.byteLength(s);
  if (r.sent === "automatic" && (r.text || r.errors?.length || r.screenshot)) return "an automatic report has no text and no picture";
  if (bytes(r.text ?? "") > MAX.text) return "the text is too long";
  if ((r.errors ?? []).length > MAX.errors || r.errors?.some((e) => bytes(e) > MAX.error)) return "the error messages are too long";
  if (bytes(JSON.stringify(r)) > MAX.bytes) return "it is too large";
  return null;
}

const titleOf = (r: Report) => {
  const line = r.text?.split("\n").map((l) => l.trim()).find(Boolean);
  if (line) return line.length > 80 ? `${line.slice(0, 80)}…` : line;
  const title = `${r.problem}, ${r.area}`.replaceAll("_", " ");
  return title[0].toUpperCase() + title.slice(1);
};
export const viewOf = (k: Kept): ReportView => ({
  code: k.report.code, title: titleOf(k.report), at: k.report.at, sent: k.report.sent, by: k.by ?? null, sentAt: k.sent_at ?? null, failed: k.failed ?? null,
});
export const fullOf = (k: Kept): ReportFull => ({ ...viewOf(k), report: k.report });

const NO_ANSWER = "Axe could not reach the server";
/** A reason of the sender's, which says "it" for the destination, in a sentence that did not name one. */
export const ofServer = (why: string) => (why === "it could not be reached" ? NO_ANSWER : why.replace(/^it /, "the server ").replace(/^its /, "the server's "));

export class Reports {
  constructor(private readonly dir: string) {}

  private path(code: string) {
    if (!isCode(code)) throw new Error("not a report's code");
    return join(this.dir, "reports", `${code}.json`);
  }

  async newId(): Promise<{ id: string; code: string }> {
    const taken = new Set(await readdir(join(this.dir, "reports")).catch(() => []));
    for (let tries = 0; ; tries++) {
      const id = randomBytes(16);
      const code = codeOf(id);
      if (!taken.has(`${code}.json`) || tries > 100) return { id: id.toString("hex"), code };
    }
  }

  async keep(k: Kept) {
    const path = this.path(k.report.code);
    await mkdir(join(this.dir, "reports"), { recursive: true, mode: 0o700 });
    await writeWhole(path, JSON.stringify(k));
  }

  async get(code: string): Promise<Kept | null> {
    try {
      const k = JSON.parse(await readFile(this.path(code), "utf8")) as Kept;
      return k.report?.code === code && typeof k.report.at === "number" ? k : null;
    } catch {
      return null;
    }
  }

  /** Newest first. Those past 90 days are deleted. */
  async list(now: number): Promise<Kept[]> {
    const names = await readdir(join(this.dir, "reports")).catch(() => []);
    const all = await Promise.all(names.map((n) => n.replace(/\.json$/, "")).filter(isCode).map((c) => this.get(c)));
    const out: Kept[] = [];
    for (const k of all) {
      if (!k) continue;
      if (k.report.at + KEEP < now) await this.remove(k.report.code);
      else out.push(k);
    }
    return out.sort((a, b) => b.report.at - a.report.at);
  }

  async remove(code: string) {
    await rm(this.path(code), { force: true });
  }

  /** Sends it and keeps it: as sent, or as a draft that says why not. */
  async send(k: Kept, destination: string, now: number): Promise<Kept> {
    // Before it goes out: whatever happens then, it is still there.
    await this.keep(k);
    const { direct } = await import("./send/carrier");
    const a = await direct(destination, Buffer.from(JSON.stringify(k.report)), { path: PATH, type: CONTENT_TYPE, totalMs: 60_000 });
    const failed =
      a.is === "stored" ? (a.id === k.report.id ? null : "the answer is about something else") : a.is === "refused" ? "the server does not accept it" : a.is === "not_yet" ? NO_ANSWER : ofServer(a.why);
    const { failed: _old, ...rest } = k;
    const next: Kept = failed === null ? { ...rest, sent_at: now } : { ...rest, failed };
    await this.keep(next);
    return next;
  }
}
