/** What the user is told and asked about telemetry, the switches, and problem reports: the rules, on real files. */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DRAFT_TYPE, readDraft, WORDINGS } from "../../shared/privacy";
import { question, wordingOf } from "./choices";
import { logPlace } from "./config";
import { specUrl } from "./index";
import { Privacy, sampleRows, type PrivacyDeps } from "./privacy";
import { isCode, lastHour, reportLine, Reports } from "./reports";

const ISSUE = "https://github.com/popodidi/axe/issues/new";
const NOW = 1_766_800_000;
const DAY = 86_400;
const SYSTEM = { app: "desktop", version: [0, 18, 0] as [number, number, number], release: "release", os: "macos", os_version: "26.2", arch: "arm64" };

type Over = Partial<PrivacyDeps> & { config?: string; doNotTrack?: boolean | null; heard?: boolean };
/** A Mac whose build has an address, unless `config` says otherwise. */
function rig(over: Over = {}) {
  const home = mkdtempSync(join(tmpdir(), "axe-privacy-"));
  const dir = join(home, "log");
  mkdirSync(dir);
  const clock = { now: NOW };
  const env = { AXE_CONFIG: join(home, "c.toml") };
  const config = (more: string) => writeFileSync(env.AXE_CONFIG, `[telemetry]\ndir = "${dir}"\n${more}\n`);
  config(over.config ?? 'endpoint = "http://127.0.0.1:9"');
  const deps: PrivacyDeps = {
    place: async () => ({ ...(await logPlace(env, home)), doNotTrack: over.doNotTrack === undefined ? false : over.doNotTrack }),
    specUrl: "https://github.com/popodidi/axe/tree/v0.18.0/telemetry",
    system: () => SYSTEM,
    settle: async () => {},
    crashed: () => false,
    server: async () => ({ max: "usage" }),
    profiles: () => ({ active: "a", all: ["a", "b"] }),
    servers: "servers-axe.json",
    names: async () => ({ names: ["zeus-planner"], all: true }),
    blob: async () => "",
    screenshot: async () => Buffer.from([0xff, 0xd8, 0xff, 1]),
    now: () => clock.now,
    openUrl: async () => {},
    openFolder: async () => {},
  };
  const opened: string[] = [];
  deps.openUrl = async (url) => void opened.push(url);
  deps.openFolder = async (path) => void opened.push(path);
  Object.assign(deps, over);
  const p = new Privacy(deps);
  // Heard before, as on most starts.
  if (over.heard !== false) writeFileSync(join(dir, "servers-axe.json"), JSON.stringify({ a: "usage" }));
  const read = (f: string) => JSON.parse(readFileSync(join(dir, f), "utf8")) as Record<string, unknown>;
  const counted = () => (existsSync(join(dir, "questions.jsonl")) ? readFileSync(join(dir, "questions.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>) : []);
  return { p, dir, clock, opened, config, choices: () => read("choices.json"), counted, again: () => new Privacy(deps) };
}

/** The telemetry server, and every request it gets. */
async function far() {
  const got: string[] = [];
  const s = createServer((req, res) => {
    got.push(req.url ?? "");
    res.end();
  }).listen(0, "127.0.0.1");
  s.unref();
  await new Promise((r) => s.once("listening", r));
  return { got, config: `endpoint = "http://127.0.0.1:${(s.address() as AddressInfo).port}"` };
}

describe("the notice and the question", () => {
  it("are due on the very first start, when the server answers before the folder is there", async () => {
    const { p, dir } = rig({ heard: false });
    rmSync(dir, { recursive: true });
    await p.connected();
    expect(await p.state()).toMatchObject({ notice: true, question: { again: false } });
    expect(await p.serverMax(dir)).toBe("usage");
  });

  it("leave no file with DO_NOT_TRACK or a config that turns the log off", async () => {
    for (const over of [{ doNotTrack: true }, { config: "enabled = false" }]) {
      const { p, dir } = rig({ heard: false, ...over });
      rmSync(dir, { recursive: true });
      await p.connected();
      expect(await p.state()).toMatchObject({ notice: false, question: null });
      expect(existsSync(dir)).toBe(false);
    }
  });

  it("are due once to someone who upgrades, and again once 7 days after it was closed", async () => {
    const { p, clock, choices, counted } = rig();
    const first = await p.state();
    expect(first).toMatchObject({ basic: true, usage: false, notice: true, question: { again: false }, blocked: null });
    const q = first.question!;
    await p.told("shown", q);
    const closed = await p.told("closed", q);
    // Closed is no answer: Usage is off, and nothing says no.
    expect(closed).toMatchObject({ notice: false, question: null, usage: false });
    expect(choices()).not.toHaveProperty("usage");
    clock.now += 7 * DAY - 1;
    expect((await p.state()).question).toBeNull();
    clock.now += 1;
    expect((await p.state()).question).toEqual({ wording: q.wording, again: true });
    await p.told("shown", { ...q, again: true });
    await p.told("closed", { ...q, again: true });
    clock.now += 365 * DAY;
    expect((await p.state()).question).toBeNull();
    expect(counted().map((c) => [c.change, c.wording, c.again])).toEqual([
      ["shown", q.wording, false],
      ["closed", q.wording, false],
      ["shown", q.wording, true],
      ["closed", q.wording, true],
    ]);
  });

  it.each([["yes", true], ["no", false]] as const)("%s is kept, counted and not asked about again", async (answer, usage) => {
    const { p, clock, choices, counted } = rig();
    const q = (await p.state()).question!;
    await p.told("shown", q);
    expect(await p.told(answer, q)).toMatchObject({ usage, question: null });
    expect(choices()).toMatchObject({ usage, usage_at: NOW, notice_at: NOW, asked: [NOW], wording: q.wording });
    clock.now += 30 * DAY;
    expect((await p.state()).question).toBeNull();
    expect(counted().map((c) => c.change)).toEqual(["shown", answer]);
  });

  it("closed by the end of the app counts as shown", async () => {
    const { p, again } = rig();
    await p.told("shown", (await p.state()).question);
    expect((await again().state()).question).toBeNull();
  });

  it("picks each wording about half the time, and keeps it", () => {
    const n = Array.from({ length: 2000 }, () => wordingOf({})).filter((w) => w === 1).length;
    expect(n).toBeGreaterThan(850);
    expect(n).toBeLessThan(1150);
    expect(WORDINGS).toHaveLength(2);
    expect(Array.from({ length: 50 }, () => wordingOf({ wording: 2 })).every((w) => w === 2)).toBe(true);
    expect(question({ basic: false }, NOW)).toBeNull();
  });

  it.each([
    ["DO_NOT_TRACK=1", { doNotTrack: true }, "do_not_track"],
    ["a shell that does not say", { doNotTrack: null }, null],
    ["enabled = false", { config: "enabled = false" }, "disabled"],
    ['send = "off"', { config: 'send = "off"\nendpoint = "http://127.0.0.1:9"' }, "config"],
    ["no address", { config: "" }, "no_address"],
  ] as const)("say nothing with %s", async (_name, over, blocked) => {
    const { p, choices, dir } = rig(over);
    expect(await p.state()).toMatchObject({ blocked, notice: false, question: null });
    // The notice would not be true: it is not said, so not kept as said.
    await p.told("notice", null);
    expect(existsSync(join(dir, "choices.json")) && choices()).toBe(false);
  });

  it("shows the notice that only went to a service's log", async () => {
    const { p, dir, choices } = rig();
    writeFileSync(join(dir, "choices.json"), JSON.stringify({ notice_at: 5, notice_logged: true }));
    expect(await p.state()).toMatchObject({ notice: true });
    expect(await p.told("notice", null)).toMatchObject({ notice: false });
    expect(choices()).toEqual({ notice_at: 5 });
  });

  it("only the notice where Usage cannot be turned on", async () => {
    const { p } = rig({ config: 'send = "basic"\nendpoint = "http://127.0.0.1:9"' });
    expect(await p.state()).toMatchObject({ notice: true, question: null, macMax: "basic" });
  });
});

describe("the admin's maximum", () => {
  it("holds for every server of a profile, also when it cannot be reached", async () => {
    let answer: { max?: unknown } | null | Error = { max: "basic" };
    let active = "a";
    const { p, dir } = rig({
      profiles: () => ({ active, all: active === "gone" ? ["b"] : ["a", "b"] }),
      server: async () => {
        if (answer instanceof Error) throw answer;
        return answer;
      },
    });
    await p.connected();
    expect(await p.state()).toMatchObject({ serverMax: "basic", question: null, notice: true });
    answer = new Error("unreachable");
    await p.connected();
    expect(await p.serverMax(dir)).toBe("basic");
    active = "b";
    answer = { max: "off" };
    await p.connected();
    expect(await p.state()).toMatchObject({ serverMax: "off", question: null, notice: false });
    // Too old to have one.
    answer = null;
    await p.connected();
    expect(await p.serverMax(dir)).toBe("basic");
    // A profile that was deleted has no say.
    active = "gone";
    expect(await p.serverMax(dir)).toBeNull();
    expect(await p.state()).toMatchObject({ serverMax: "usage", question: null });
  });

  it("is not known before the server has said it: nothing is asked or sent, and what Axe Edge heard stays", async () => {
    let up = false;
    const { p, dir } = rig({
      heard: false,
      server: async () => {
        if (!up) throw new Error("no answer in time");
        return { max: "usage" };
      },
    });
    writeFileSync(join(dir, "servers-edge.json"), '{"x":"basic"}');
    await p.connected();
    expect(await p.state()).toMatchObject({ notice: false, question: null });
    expect(await p.serverMax(dir)).toBeNull();
    up = true;
    await p.connected();
    expect(await p.state()).toMatchObject({ notice: true, question: { again: false } });
    expect(readFileSync(join(dir, "servers-edge.json"), "utf8")).toBe('{"x":"basic"}');
    writeFileSync(join(dir, "servers-axe.json"), "{");
    expect(await p.serverMax(dir)).toBeNull();
  });

  it("takes an answer it does not know as off", async () => {
    const { p, dir } = rig({ server: async () => ({ max: "some" }) });
    await p.connected();
    expect(await p.serverMax(dir)).toBe("off");
  });
});

describe("the switches", () => {
  it("turn Usage off with the version check, and not on without it", async () => {
    const { p, choices, dir } = rig();
    writeFileSync(join(dir, "choices.json"), JSON.stringify({ later: "kept" }));
    expect(await p.set("usage", true)).toMatchObject({ usage: true, notice: false, question: null });
    expect(await p.set("basic", false)).toMatchObject({ basic: false, usage: false });
    expect(await p.set("usage", true)).toMatchObject({ basic: false, usage: false });
    expect(choices()).toMatchObject({ later: "kept", usage: false });
    expect(readdirSync(dir).filter((f) => f.endsWith(".new"))).toEqual([]);
  });

  it("in a file that cannot be read count as a no, and are not written over", async () => {
    const { p, dir } = rig();
    writeFileSync(join(dir, "choices.json"), '{"basic": false,}');
    expect(await p.state()).toMatchObject({ basic: false, notice: false, question: null });
    await expect(p.set("usage", true)).rejects.toThrow("cannot be read");
    expect(readFileSync(join(dir, "choices.json"), "utf8")).toBe('{"basic": false,}');
  });

  it("wait for another process that changes them, and not for one that is gone", async () => {
    const { p, dir, choices } = rig();
    const lock = join(dir, "choices.lock");
    writeFileSync(lock, "");
    const set = p.set("usage", true);
    await new Promise((r) => setTimeout(r, 100));
    expect(existsSync(join(dir, "choices.json"))).toBe(false);
    writeFileSync(join(dir, "choices.json"), '{"basic": true, "later": "kept"}');
    rmSync(lock);
    await set;
    expect(choices()).toMatchObject({ later: "kept", usage: true });
    writeFileSync(lock, "");
    const old = Date.now() / 1000 - 60;
    utimesSync(lock, old, old);
    await p.set("usage", false);
    expect(choices()).toMatchObject({ usage: false });
    expect(existsSync(lock)).toBe(false);
  });

  it("are not lost when two change at once", async () => {
    const { p, choices } = rig();
    await Promise.all([p.set("usage", true), p.told("shown", { wording: 2, again: false })]);
    expect(await p.state()).toMatchObject({ usage: true });
    expect(choices()).toMatchObject({ usage: true, wording: 2 });
  });
});

const MARK = "ghp_SECRET\n/Users/ann/plan.md";
const day = (at: number) => new Date(at * 1000).toISOString().slice(0, 10).replaceAll("-", "");

describe("what goes into a report", () => {
  it("keeps only listed names of a line, whoever wrote it", () => {
    const l = reportLine({ at: NOW, run: NOW, event: "op_single", op: MARK, title: MARK, ms: 3, __proto__: { x: MARK }, [MARK]: MARK });
    expect(l).toEqual({ at: NOW, run: NOW, event: "op_single", op: "other", ms: 3 });
    for (const bad of [null, "x", { event: MARK, at: NOW }, { event: "constructor", at: NOW }, { event: "op_single", at: MARK }]) expect(reportLine(bad)).toBeNull();
    expect(reportLine({ at: NOW, event: "op_single", ms: MARK, run: MARK, process: MARK })).toEqual({ at: NOW, event: "op_single" });
  });

  it("has the last hour of this Mac and of the server, once each", async () => {
    const { dir } = rig();
    const line = (at: number, op: string) => ({ at, run: 1, seq: at, event: "op_single", op, outcome: "ok", ms: 1 });
    const here = [line(NOW - 3700, "task.add"), line(NOW - 60, "task.add")];
    writeFileSync(join(dir, `server-1-${day(NOW)}-1.jsonl`), here.map((l) => `${JSON.stringify(l)}\n`).join(""));
    const got = await lastHour(dir, NOW, [{ ...here[1], process: "server" }, line(NOW - 30, "task.add"), MARK]);
    expect(got.map((l) => l.at)).toEqual([NOW - 60, NOW - 30]);
  });

  it("shows three real things of the last hour", () => {
    const line = (event: string, more: object) => ({ at: NOW, event, count: 1, ms: 0, ...more });
    expect(
      sampleRows([
        line("shortcut", { shortcut: "search", count: 4 }),
        line("child_exit", { program: "bot_run", ms: 480_000 }),
        line("pane", { pane: "chat", change: "open", count: 6 }),
        line("ipc", { channel: "send-message", ms: 420, count: 2 }),
      ]),
    ).toEqual([
      { label: "Agent run finished", value: "8 min" },
      { label: "Chat opened", value: "6 times" },
      { label: "Message sent", value: "2 times · 210 ms" },
    ]);
    expect(sampleRows([])).toEqual([]);
  });
});

describe("problem reports", () => {
  const draft = (text: string) => JSON.stringify({ v: 1, text });
  const bodyOf = (url: string) => new URL(url).searchParams.get("body")!;
  const line = (at: number) => ({ at, run: 1, seq: at, event: "op_single", op: "task.add", outcome: "ok", ms: 1, process: "server" });

  it("opens a GitHub issue with what was ticked, keeps it, and asks our server nothing", async () => {
    const to = await far();
    const { p, dir, opened } = rig({ config: to.config, server: async () => ({ max: "usage", activity: [line(NOW - 60)] }) });
    p.errors.add(new Error("cannot open /Users/ann/plan.md"));
    const parts = await p.openReport(null);
    expect(parts).toMatchObject({ agent: false, by: null, text: "", system: "Axe 0.18.0 · macOS 26.2 · Apple silicon", ticked: ["system"] });
    expect(parts.errors[0]).not.toContain("/Users/ann");
    expect(parts.activity).toHaveLength(1);
    expect(parts.screenshot).toMatch(/^data:image\/jpeg;base64,/);
    // Looking at it opens and keeps nothing.
    expect([opened, await p.listReports()]).toEqual([[], []]);
    const text = "The chat hangs & 停 #1\nMore";
    expect(await p.openIssue({ code: parts.code, text, parts: ["system"] })).toEqual({ files: [], folder: null });
    expect(opened).toHaveLength(1);
    expect(opened[0].split("?")[0]).toBe(ISSUE);
    expect(new URL(opened[0]).searchParams.get("title")).toBe("The chat hangs & 停 #1");
    expect(bodyOf(opened[0])).toBe(`### What happened?\n\n${text}\n\n### Version and system\n\nAxe 0.18.0 · macOS 26.2 · Apple silicon`);
    // What was not ticked is not kept either.
    const kept = JSON.parse(readFileSync(join(dir, "reports", `${parts.code}.json`), "utf8")) as object;
    expect(Object.keys(kept).sort()).toEqual(["agent", "at", "code", "opened_at", "system", "text"]);
    expect(await p.listReports()).toEqual([{ code: parts.code, title: "The chat hangs & 停 #1", at: NOW, agent: false, by: null, openedAt: NOW }]);
    await p.removeReport(parts.code);
    expect(await p.listReports()).toEqual([]);
    expect(to.got).toEqual([]);
  });

  it("puts a long log and the screenshot into a folder, and takes them away again", async () => {
    const lines = Array.from({ length: 300 }, (_, i) => line(NOW - 600 + i));
    const { p, dir, opened } = rig({ server: async () => ({ max: "usage", activity: lines }) });
    p.errors.add("it broke");
    const { code } = await p.openReport(null);
    const folder = join(dir, "reports", code);
    expect(await p.openIssue({ code, text: "Slow", parts: ["activity", "screenshot"] })).toEqual({ files: ["last-hour.log", "screenshot.jpg"], folder });
    expect(opened).toEqual([expect.stringContaining(ISSUE), folder]);
    expect(readdirSync(folder).sort()).toEqual(["last-hour.log", "screenshot.jpg"]);
    expect(readFileSync(join(folder, "last-hour.log"), "utf8").split("\n")).toHaveLength(300);
    // In UTC, wherever this Mac is.
    expect(readFileSync(join(folder, "last-hour.log"), "utf8")).toMatch(new RegExp(`^${new Date((NOW - 600) * 1000).toISOString().replace(".000", "(.000)?")} `));
    expect([...readFileSync(join(folder, "screenshot.jpg"))]).toEqual([0xff, 0xd8, 0xff, 1]);
    expect(bodyOf(opened[0])).toContain("Too long for this text: attached as last-hour.log.");
    expect(bodyOf(opened[0])).not.toMatch(/it broke|Version/);
    // Opened again with less, the folder has less.
    expect(await p.openIssue({ code, text: "Slow", parts: [] })).toEqual({ files: [], folder: null });
    expect(existsSync(folder)).toBe(false);
    await p.openIssue({ code, text: "Slow", parts: ["screenshot"] });
    await p.keepReport({ code, text: "Slow", parts: [] });
    expect(existsSync(folder)).toBe(false);
    await p.openIssue({ code, text: "Slow", parts: ["screenshot"] });
    await p.removeReport(code);
    expect(readdirSync(join(dir, "reports"))).toEqual([]);
  });

  it("keeps it when there is no browser, and works with telemetry off", async () => {
    const { p } = rig({ config: 'send = "off"', doNotTrack: true, openUrl: async () => Promise.reject(new Error("no browser")) });
    const { code } = await p.openReport(null);
    await expect(p.openIssue({ code, text: "It hangs", parts: [] })).rejects.toThrow("no browser");
    expect(await p.listReports()).toMatchObject([{ code, openedAt: null }]);
    expect(await p.openReport({ code })).toMatchObject({ code, text: "It hangs" });
  });

  it("hides names, paths and keys in what an agent wrote, before anyone sees it", async () => {
    const { p, dir, opened } = rig({ blob: async () => draft("zeus-planner wrote /Users/ann/plan.md with sk-ant-REDACTED") });
    const parts = await p.openReport({ blob: "a".repeat(64), by: "cos" });
    expect(parts).toMatchObject({ agent: true, by: "cos", ticked: ["system"] });
    for (const bad of ["zeus", "ann", "sk-ant"]) expect(parts.text).not.toContain(bad);
    expect(await p.keepReport({ code: parts.code, text: parts.text, parts: [] })).toMatchObject({ by: "cos", openedAt: null });
    // Who prepared it is for the user only.
    await p.openIssue({ code: parts.code, text: parts.text, parts: ["system"] });
    expect(opened[0]).not.toContain("cos");
    // One of the command line, which hides nothing itself.
    await new Reports(dir).keep({ code: "AX-2222", at: NOW, agent: true, text: "zeus-planner fell over" });
    expect((await p.openReport({ code: "AX-2222" })).text).toBe("[name hidden] fell over");
  });

  it("says when names could not be looked up", async () => {
    const { p } = rig({ blob: async () => draft("It hangs"), names: async () => ({ names: [], all: false }) });
    expect(await p.openReport({ blob: "a".repeat(64), by: "cos" })).toMatchObject({ namesHidden: false });
  });

  it("opens a draft with the parts it had", async () => {
    const { p } = rig();
    p.errors.add("it broke");
    const { code } = await p.openReport(null);
    await p.keepReport({ code, text: "It hangs", parts: ["errors", "screenshot"] });
    expect((await p.openReport({ code })).ticked).toEqual(["errors", "screenshot"]);
  });

  it("takes only listed names from the log in a report's file, whoever changed it", async () => {
    const { p, dir } = rig();
    await new Reports(dir).keep({ code: "AX-2222", at: NOW, agent: false, text: "It hangs", activity: [{ ...line(NOW), op: MARK, note: MARK }, { text: MARK }] });
    const { activity } = await p.openReport({ code: "AX-2222" });
    expect(activity).toHaveLength(1);
    expect(activity[0]).toContain("op=other");
    expect(activity[0]).not.toContain("SECRET");
  });

  it("deletes a report after 90 days, with its files", async () => {
    const { p, dir, clock } = rig();
    const { code } = await p.openReport(null);
    await p.openIssue({ code, text: "It hangs", parts: ["screenshot"] });
    clock.now += 91 * DAY;
    expect(await p.listReports()).toEqual([]);
    expect(readdirSync(join(dir, "reports"))).toEqual([]);
  });

  it("takes no other thing for an agent's draft", async () => {
    for (const bad of ["{}", '{"v":2,"text":"x"}', '{"v":1,"text":""}', '{"v":1,"text":5}', "[]", "null"]) expect(readDraft(JSON.parse(bad))).toBeNull();
    expect(readDraft({ v: 1, text: "x", more: MARK })).toBe("x");
    expect(DRAFT_TYPE).toContain("axe");
    const { p } = rig({ blob: async () => "<html>" });
    await expect(p.openReport({ blob: "a".repeat(64), by: "cos" })).rejects.toThrow();
  });

  it("keeps an error for an hour, the last twenty", () => {
    const { p, clock } = rig();
    for (let i = 0; i < 30; i++) p.errors.add(`error ${i}`);
    p.errors.add("error 29");
    p.errors.add({ text: MARK });
    expect(p.errors.last()).toHaveLength(20);
    clock.now += 3601;
    expect(p.errors.last()).toEqual([]);
  });

  it("has a code that can be read aloud", async () => {
    const { dir } = rig();
    for (let i = 0; i < 100; i++) expect(isCode(await new Reports(dir).newCode())).toBe(true);
    for (const bad of ["AX-7K2", "AX-7K2O", "AX-7K2U", "ax-7K2M", "../choices", null]) expect(isCode(bad)).toBe(false);
  });
});

describe("the public list on GitHub", () => {
  const of = (i: object) => specUrl({ version: "0.18.0", commit: null, edge: false, ...i });
  const SHA = "3b8ab63a1b199ef5aa94b0b68c895ece9b8e12f8";
  it("is the one of this build: never a branch", () => {
    expect(of({ released: true, commit: SHA })).toBe("https://github.com/popodidi/axe/tree/v0.18.0/telemetry");
    expect(of({ version: "0.18.0-edge.12", edge: true, commit: SHA })).toBe(`https://github.com/popodidi/axe/tree/${SHA}/telemetry`);
    expect(of({ version: "0.18.0-dev", commit: null })).toBe("https://github.com/popodidi/axe/tree/v0.18.0/telemetry");
  });
});
