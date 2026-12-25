/**
 * What the window asks about telemetry (shared/privacy.ts): the notice and
 * the question about Usage, the switches, what is recorded, and problem
 * reports. The files are the command line's too, so either can change them;
 * nothing is remembered here but the reports being looked at.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { hide, hiddenText, nameRule } from "../../shared/hide";
import { readDraft } from "../../shared/privacy";
import type { Level, PrivacyState, Recorded, ReportDraft, ReportFrom, ReportFull, ReportPart, ReportParts, ReportSend, ReportView, SampleRow, Switch } from "../../shared/privacy";
import { changeChoices, countQuestion, noticed, question, readChoices, withSwitch, wordingOf, writeWhole } from "./choices";
import { address, destination, type LogPlace } from "./config";
import { areaOf, check, fullOf, isCode, lastHour, problemOf, reportLine, Reports, viewOf, type Kept, type Line, type Report, type System } from "./reports";
import { logLines } from "./store";

const HOUR = 3600;
/** What one look at the log shows, the newest. */
const SHOWN = 2000;
const PARTS: ReportPart[] = ["system", "activity", "errors", "screenshot"];
const LEVELS: Level[] = ["off", "basic", "usage"];

export type PrivacyDeps = {
  /** `[telemetry]` of this Mac, and whether `DO_NOT_TRACK` is set. Read on every use. */
  place: () => Promise<LogPlace & { doNotTrack: boolean | null }>;
  specUrl: string;
  /** Axe and Axe Edge share the folder, and each has its own profiles. */
  servers: `servers-${string}.json`;
  system: () => System;
  /** Writes what the recorder still holds. */
  settle: () => Promise<void>;
  crashed: () => boolean;
  /** `GET /api/telemetry` of the connected server; null: no server, or one that has no such thing. */
  server: (activity: boolean) => Promise<{ max?: unknown; activity?: unknown } | null>;
  profiles: () => { active: string | null; all: string[] } | null;
  /** The names of the user's bots, chats, nodes and the like, for `hide`. */
  names: () => Promise<{ names: string[]; /** Every list could be read. */ all: boolean }>;
  /** What an agent put into a chat. */
  blob: (sha256: string) => Promise<string>;
  /** The window as it is now: a PNG or JPEG. */
  screenshot: () => Promise<Buffer | null>;
  now?: () => number;
};

/** Error messages of the last hour, in memory only: they can hold anything. */
export class ErrorLog {
  private kept: { at: number; text: string }[] = [];
  constructor(private readonly now: () => number = () => Math.floor(Date.now() / 1000)) {}

  add(message: unknown) {
    const text = (message instanceof Error ? (message.stack ?? message.message) : typeof message === "string" ? message : "").trim().split("\n").slice(0, 8).join("\n").slice(0, 1000);
    if (!text || this.kept.at(-1)?.text === text) return;
    this.kept = [...this.kept, { at: this.now(), text }].slice(-20);
  }

  last(): string[] {
    return this.kept.filter((e) => e.at + HOUR > this.now()).map((e) => e.text);
  }
}

const systemText = (s: System) => {
  const os = { macos: "macOS", linux: "Linux" }[s.os] ?? s.os;
  const chip = s.os === "macos" ? (s.arch === "arm64" ? "Apple silicon" : "Intel") : s.arch;
  return [`Axe ${s.version.join(".")}${s.release === "edge" ? " Edge" : ""}`, `${os} ${s.os_version}`.trim(), chip].join(" · ");
};

/** `2026-12-24 05:00:12 desktop pane pane=chat change=open`: a line for a person. */
export function lineText(l: Line): string {
  const at = new Date(Number(l.at) * 1000 + Number(l.at_ms ?? 0));
  const two = (n: number) => String(n).padStart(2, "0");
  const time = `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())} ${two(at.getHours())}:${two(at.getMinutes())}:${two(at.getSeconds())}`;
  const rest = Object.entries(l).filter(([k]) => !["at", "at_ms", "run", "seq", "event", "process"].includes(k));
  return [time, l.process, l.event, ...rest.map(([k, v]) => `${k}=${String(v)}`)].join(" ");
}

const words = (name: unknown) => {
  const t = String(name).replace(/[-_.]/g, " ");
  return t[0].toUpperCase() + t.slice(1);
};
const took = (ms: number) => (ms < 1000 ? `${Math.max(1, Math.round(ms))} ms` : ms < 90_000 ? `${Math.round(ms / 1000)} s` : `${Math.round(ms / 60_000)} min`);
const times = (n: number) => (n === 1 ? "once" : `${n} times`);

/** Up to three things of the last hour that Usage would tell, in words. */
export function sampleRows(lines: Line[]): SampleRow[] {
  const sum = new Map<string, { label: string; count: number; ms: number; order: number; timed: boolean }>();
  for (const l of lines) {
    const count = Number(l.count ?? 0);
    if (!count || l.outcome === "other") continue;
    const of: [number, string, boolean] | null =
      l.event === "child_exit" && ["bot_run", "task_run"].includes(l.program as string)
        ? [0, "Agent run finished", true]
        : l.event === "pane" && l.change === "open" && l.pane !== "other"
          ? [1, `${words(l.pane)} opened`, false]
          : l.event === "ipc" && l.channel === "send-message"
            ? [2, "Message sent", true]
            : l.event === "shortcut" && l.shortcut !== "other"
              ? [3, `${words(l.shortcut)} shortcut`, false]
              : l.event === "op" && l.op !== "other"
                ? [4, words(l.op), true]
                : l.event === "ipc" && l.channel !== "other"
                  ? [5, words(l.channel), true]
                  : null;
    if (!of) continue;
    const [order, label, timed] = of;
    const s = sum.get(label) ?? { label, count: 0, ms: 0, order, timed };
    sum.set(label, { ...s, count: s.count + count, ms: s.ms + Number(l.ms ?? 0) });
  }
  const all = [...sum.values()].sort((a, b) => a.order - b.order || b.count - a.count);
  // One of each kind first: three times the same says less.
  const first = all.filter((s, i) => all.findIndex((x) => x.order === s.order) === i);
  const three = [...first, ...all.filter((s) => !first.includes(s))].slice(0, 3);
  return three.map((s) => ({ label: s.label, value: s.timed && s.ms > 0 ? (s.count === 1 ? took(s.ms / s.count) : `${times(s.count)} · ${took(s.ms / s.count)}`) : times(s.count) }));
}

type Open = { kept: Kept; screenshot: Buffer | null };

export class Privacy {
  readonly errors: ErrorLog;
  private readonly now: () => number;
  /** The reports the window looks at, by id. */
  private readonly open = new Map<string, Open>();

  constructor(private readonly d: PrivacyDeps) {
    this.now = d.now ?? (() => Math.floor(Date.now() / 1000));
    this.errors = new ErrorLog(this.now);
  }

  private async servers(dir: string): Promise<Record<string, unknown> | null> {
    try {
      const v: unknown = JSON.parse(await readFile(join(dir, this.d.servers), "utf8"));
      return v && typeof v === "object" ? (v as Record<string, unknown>) : null;
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === "ENOENT" ? {} : null;
    }
  }

  /**
   * The most any server this app has a profile for allows, as last heard: what
   * is recorded is not kept apart by server. `known` is false while the server
   * in use never said.
   */
  private async heard(dir: string): Promise<{ max: Level; known: boolean }> {
    const [servers, profiles] = [await this.servers(dir), this.d.profiles()];
    if (!servers || !profiles) return { max: "usage", known: false };
    const max = LEVELS[Math.min(2, ...profiles.all.map((p) => LEVELS.indexOf(servers[p] as Level)).filter((n) => n >= 0))];
    return { max, known: profiles.active === null || LEVELS.includes(servers[profiles.active] as Level) };
  }

  /** What the servers let this app send; null before the one in use has said. */
  async serverMax(dir: string): Promise<Level | null> {
    await this.asking;
    const { max, known } = await this.heard(dir);
    return known ? max : null;
  }

  private asking: Promise<void> = Promise.resolve();
  /** Asks the connected server for its maximum, and remembers it for when it cannot be reached. */
  connected(tries = 0): Promise<void> {
    this.asking = this.ask().then(
      (said) => {
        if (!said && tries < 3) setTimeout(() => void this.connected(tries + 1), 5000 * (tries + 1)).unref();
      },
      () => {},
    );
    return this.asking;
  }

  /** Whether it has said, or there is none to ask. */
  private async ask(): Promise<boolean> {
    const { active, all } = this.d.profiles() ?? { active: null, all: [] };
    if (!active) return true;
    const r = await this.d.server(false).catch(() => undefined);
    if (r === undefined) return false;
    // A server that is too old to say has no maximum.
    const max = r === null ? "usage" : LEVELS.includes(r.max as Level) ? (r.max as Level) : "off";
    const { dir, enabled, doNotTrack } = await this.d.place();
    // Turned off outside the app: no file of it is made.
    if (!enabled || doNotTrack) return true;
    const before = await this.servers(dir);
    const next = { ...Object.fromEntries(Object.entries(before ?? {}).filter(([p]) => all.includes(p))), [active]: max };
    if (JSON.stringify(next) !== JSON.stringify(before)) await writeWhole(join(dir, this.d.servers), JSON.stringify(next));
    return true;
  }

  async state(): Promise<PrivacyState> {
    await this.asking;
    const p = await this.d.place();
    const [c, { max: serverMax, known }, lastSent] = [await readChoices(p.dir), await this.heard(p.dir), await this.lastSent(p.dir)];
    const blocked = p.doNotTrack ? "do_not_track" : !p.enabled ? "disabled" : p.send === "off" ? "config" : !destination(p) ? "no_address" : null;
    const asks = blocked === null && p.doNotTrack === false && known && serverMax !== "off";
    const due = asks && p.send === "usage" && serverMax === "usage" ? question(c, this.now()) : null;
    const basic = c.basic !== false;
    return {
      basic,
      usage: basic && c.usage === true,
      reports: basic && c.auto_reports === true,
      serverMax,
      macMax: p.send,
      blocked,
      notice: asks && basic && (typeof c.notice_at !== "number" || c.notice_logged === true),
      question: due && { again: due.again, wording: wordingOf(c) },
      canSend: address(p) !== null,
      crashed: this.d.crashed(),
      lastSent,
      specUrl: this.d.specUrl,
    };
  }

  private async lastSent(dir: string): Promise<number | null> {
    const at = await Promise.all(
      ["server", "node", "mono", "desktop"].map(async (p) => {
        try {
          return (JSON.parse(await readFile(join(dir, "send", p, "state.json"), "utf8")) as { sent_at?: unknown }).sent_at;
        } catch {
          return null;
        }
      }),
    );
    const known = at.filter((t): t is number => typeof t === "number");
    return known.length ? Math.max(...known) : null;
  }

  async set(which: Switch, on: boolean): Promise<PrivacyState> {
    const { dir } = await this.d.place();
    await changeChoices(dir, (c) => (which !== "basic" && on && c.basic === false ? c : withSwitch(c, which, on, this.now())));
    return this.state();
  }

  /** The notice is on the screen, or the question is and how it went. */
  async told(what: "notice" | "shown" | "yes" | "no" | "closed", q: { wording: 1 | 2; again: boolean } | null): Promise<PrivacyState> {
    const state = await this.state();
    const { dir } = await this.d.place();
    const now = this.now();
    if (what === "notice") {
      // Without an address it is not true yet: a later version says it.
      if (state.notice) await changeChoices(dir, (c) => noticed(c, now));
    } else if (q) {
      if (what === "shown") await changeChoices(dir, (c) => ({ ...noticed(c, now), wording: q.wording, asked: [...(c.asked ?? []), now] }));
      else if (what !== "closed") await changeChoices(dir, (c) => withSwitch(c, "usage", what === "yes", now));
      await countQuestion(dir, what, q.wording, q.again, now);
    }
    return this.state();
  }

  async sample(): Promise<SampleRow[]> {
    await this.d.settle().catch(() => {});
    return sampleRows(await lastHour((await this.d.place()).dir, this.now()));
  }

  /** Everything recorded on this Mac in the last seven days, newest first. */
  async recorded(): Promise<Recorded> {
    await this.d.settle().catch(() => {});
    const { dir } = await this.d.place();
    const all = await logLines(dir, this.now() - 7 * 24 * HOUR);
    return { lines: all.slice(-SHOWN).reverse().map(lineText), total: all.length, dir };
  }

  private async reports() {
    return new Reports((await this.d.place()).dir);
  }

  async listReports(): Promise<ReportView[]> {
    return (await (await this.reports()).list(this.now())).map(viewOf);
  }

  async report(code: string): Promise<ReportFull | null> {
    const k = isCode(code) ? await (await this.reports()).get(code) : null;
    return k && fullOf(k);
  }

  async removeReport(code: string) {
    if (isCode(code)) await (await this.reports()).remove(code);
  }

  /** Starts a report, by a person or from what an agent wrote, or takes up a draft again (`code`). Nothing is kept or sent yet. */
  async openReport(from: ReportFrom): Promise<ReportParts> {
    const [screenshot, p] = [await this.d.screenshot().catch(() => null), await this.d.place()];
    const reports = new Reports(p.dir);
    let draft: ReportDraft | null = null;
    if (from && "blob" in from) {
      draft = readDraft(JSON.parse(await this.d.blob(from.blob)));
      if (!draft) throw new Error("this is not a problem report");
      draft.by = from.by;
    }
    const { names: list, all: allNames } = await this.d.names().catch(() => ({ names: [], all: false }));
    const names = nameRule(list);
    const hidden = (t: string) => hiddenText(hide(t, names));
    let kept: Kept;
    if (from && "code" in from) {
      const k = await reports.get(from.code);
      if (!k || k.sent_at || k.report.sent === "automatic") throw new Error("there is no such draft");
      // One an agent left with `axe report draft` was not looked at yet.
      const text = k.report.sent === "agent" ? hidden(k.report.text ?? "") : k.report.text;
      kept = { ...k, report: { ...k.report, text } };
    } else {
      await this.d.settle().catch(() => {});
      const server = await this.d.server(true).catch(() => null);
      const more = Array.isArray(server?.activity) ? (server.activity as unknown[]) : [];
      const now = this.now();
      const report: Report = {
        ...(await reports.newId()), at: now, sent: draft ? "agent" : "person", problem: problemOf(draft?.problem), area: areaOf(draft?.area),
        text: draft ? hidden(draft.text) : "", system: this.d.system(), activity: await lastHour(p.dir, now, more), errors: this.errors.last().map((e) => hidden(e).slice(0, 1900)),
      };
      kept = { report, ...(draft?.by && { by: draft.by }) };
    }
    this.open.clear();
    this.open.set(kept.report.id, { kept, screenshot });
    const r = kept.report;
    const shot = r.screenshot ? Buffer.from(r.screenshot, "base64") : screenshot;
    return {
      id: r.id, code: r.code, text: r.text ?? "", by: kept.by ?? null, agent: r.sent === "agent", system: r.system ? systemText(r.system) : null,
      activity: (r.activity ?? []).map(lineText).reverse(), errors: r.errors ?? [], failed: kept.failed ?? null, namesHidden: allNames,
      ticked: from && "code" in from ? PARTS.filter((k) => r[k] !== undefined) : draft && allNames ? ["system", "activity", "errors"] : ["system", "activity"],
      screenshot: shot && `data:image/${shot[0] === 0xff ? "jpeg" : "png"};base64,${shot.toString("base64")}`,
    };
  }

  /** What the person left ticked, as it is sent. */
  private take(s: ReportSend): Kept {
    const open = this.open.get(s.id);
    if (!open) throw new Error("this report is not open any more");
    const has = (p: ReportPart) => s.parts.includes(p);
    const { system, activity, errors, screenshot, text: _text, ...rest } = open.kept.report;
    const shot = screenshot ?? open.screenshot?.toString("base64");
    const text = s.text.trim();
    const report: Report = {
      ...rest,
      ...(text && { text }),
      ...(has("system") && system && { system }),
      ...(has("activity") && activity?.length && { activity }),
      ...(has("errors") && errors?.length && { errors }),
      ...(has("screenshot") && shot && { screenshot: shot }),
    };
    const wrong = check(report);
    if (wrong) throw new Error(wrong);
    return { ...open.kept, report };
  }

  /** Keeps it as a draft, or sends it. */
  async finishReport(s: ReportSend, send: boolean): Promise<ReportView> {
    const kept = this.take(s);
    const p = await this.d.place();
    const reports = new Reports(p.dir);
    const to = send ? address(p) : null;
    if (send && !to) throw new Error("this version of Axe has no address to send to");
    if (!to) await reports.keep(kept);
    const done = to ? await reports.send(kept, to, this.now()) : kept;
    // After a failed try the same report is still open, to try again.
    if (done.failed) this.open.set(s.id, { kept: { ...done, report: this.open.get(s.id)!.kept.report }, screenshot: this.open.get(s.id)!.screenshot });
    else this.open.delete(s.id);
    return viewOf(done);
  }

  /** Tries a draft again as it is. */
  async retryReport(code: string): Promise<ReportView> {
    const p = await this.d.place();
    const reports = new Reports(p.dir);
    const k = await reports.get(code);
    const to = address(p);
    if (!k || k.sent_at || !to || !k.failed) throw new Error("this report cannot be sent");
    // The file may have changed since: a report has listed lines only.
    const activity = k.report.activity?.map(reportLine).filter((l) => l !== null);
    k.report = { ...k.report, ...(activity && { activity }) };
    const wrong = check(k.report);
    if (wrong) throw new Error(wrong);
    return viewOf(await reports.send(k, to, this.now()));
  }
}
