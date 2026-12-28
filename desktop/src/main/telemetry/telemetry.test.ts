/** The Desktop side of the local activity log: what is counted, what is kept in order, the files, and the off switches. */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { AXE_CHAT_MANIFEST, AXE_DOC_MANIFEST } from "../../shared/canvas/presets";
import { CH } from "../../shared/ipc";
import { Telemetry } from "./index";
import { address, DESTINATION, logPlace } from "./config";
import { Panes } from "./panes";
import { Presses } from "./presses";
import { Recorder } from "./recorder";
import { RECENT_BYTES, TelemetryStore, prune, type Line } from "./store";

/** The rest of the app, for the Privacy page: none of it here. */
const NO_PRIVACY = { server: async () => null, profiles: () => ({ active: null, all: [] }), names: async () => ({ names: [], all: true }), blob: async () => "", screenshot: async () => null, openUrl: async () => {}, openFolder: async () => {}, osVersion: () => "26.2" };

type Row = Record<string, unknown> & { at: number; event: string };
const HOUR = 3600;
const DAY = 86_400;
/** Today, half past some hour. */
const NOW = Math.floor(Date.now() / 1000 / HOUR) * HOUR + HOUR / 2;
const tmp = () => mkdtempSync(join(tmpdir(), "axe-telemetry-"));
const names = (dir: string, ending = "") => readdirSync(dir).filter((f) => f.endsWith(ending)).sort();
const rowsOf = (dir: string, ending: string): Row[] =>
  names(dir, ending).flatMap((f) =>
    readFileSync(join(dir, f), "utf8").split("\n").flatMap((l) => {
      try {
        return [JSON.parse(l) as Row];
      } catch {
        return [];
      }
    }),
  );
const line = (at: number, n: number): Line => ({ at, text: JSON.stringify({ at, run: 1, event: "press", count: n }) });

function rig(dir = tmp()) {
  const clock = { ms: NOW * 1000 };
  const r = new Recorder({ version: "1.2.3", commit: "0000000000ff" + "0".repeat(28), edge: true }, () => TelemetryStore.open(dir, Math.floor(clock.ms / 1000)), () => clock.ms, () => ({ cpuMs: 5, memoryBytes: 7 }));
  return { dir, clock, r };
}

describe("the recorder", () => {
  it("counts by the hour, and keeps errors and slow calls on their own", async () => {
    const { dir, clock, r } = rig();
    for (const ms of [0.5, 5, 700]) r.see("ipc", { channel: "send-message", outcome: "ok" }, {}, { ms });
    r.see("ipc", { channel: "send-message", outcome: "failed" }, { status: 502 }, { ms: 3, error: true });
    await r.write();
    const hour = NOW - HOUR / 2;
    expect(rowsOf(dir, ".open")).toContainEqual(expect.objectContaining({ at: hour, event: "ipc", outcome: "ok", count: 3, ms: 705.5, max_ms: 700, under_1ms: 1, under_10ms: 1, over_500ms: 1 }));
    expect(rowsOf(dir, ".open")).toContainEqual(expect.objectContaining({ event: "process", major: 1, minor: 2, patch: 3, build: 255, edge: true, after_crash: false, memory_bytes_peak: 7 }));
    expect(rowsOf(dir, ".jsonl").map((x) => [x.event, x.ms, x.status])).toEqual([["ipc_single", 700, 0], ["ipc_single", 3, 502]]);
    expect(names(dir, ".recent")).toEqual([]);
    // The next hour: the last one goes to the log, once.
    clock.ms += HOUR * 1000;
    r.see("ipc", { channel: "send-message", outcome: "ok" });
    await r.write();
    expect(rowsOf(dir, ".jsonl").filter((x) => x.event === "ipc" && x.outcome === "ok")).toEqual([expect.objectContaining({ at: hour, count: 3 })]);
    expect(rowsOf(dir, ".open").filter((x) => x.event === "ipc")).toEqual([expect.objectContaining({ at: hour + HOUR, count: 1 })]);
  });

  it("writes what is left when the app quits, and leaves nothing to recover", async () => {
    const { dir, r } = rig();
    r.see("window", { change: "show" });
    await r.write();
    r.see("window", { change: "hide" });
    r.stop();
    r.see("window", { change: "focus" });
    expect(rowsOf(dir, ".recent").map((x) => x.change)).toEqual(["show", "hide"]);
    expect(rowsOf(dir, ".jsonl").filter((x) => x.event === "window").map((x) => [x.change, x.count])).toEqual([["show", 1], ["hide", 1]]);
    expect(names(dir).filter((f) => !/\.(jsonl|recent)$/.test(f))).toEqual([]);
  });

  it("writes nothing twice when it quits in the middle of a write", async () => {
    const { dir, r } = rig();
    r.see("window", { change: "show" });
    await r.write();
    r.see("window", { change: "hide" });
    r.see("error", { part: "main", error: "error", script: "main", line: 1, column: 2 }, {}, { error: true });
    const writing = r.write();
    r.stop();
    await writing;
    expect(rowsOf(dir, ".recent").map((x) => x.change)).toEqual(expect.arrayContaining(["show", "hide"]));
    expect(new Set(rowsOf(dir, ".jsonl").filter((x) => x.event === "error_single").map((x) => x.seq)).size).toBe(1);
  });

  it("bounds a flood", async () => {
    const { dir, r } = rig();
    for (let i = 0; i < 5000; i++) r.see("error", { part: "window", error: "error", script: "window", line: 1, column: 2 }, {}, { error: true });
    await r.write();
    expect(rowsOf(dir, ".jsonl")).toHaveLength(60);
    expect(rowsOf(dir, ".open").find((x) => x.event === "error")?.count).toBe(5000);
    expect(rowsOf(dir, ".open").find((x) => x.event === "process")?.singles_left_out).toBe(4940);
  });

  it("goes on when the folder cannot be written", async () => {
    const dir = tmp();
    const file = join(dir, "file");
    writeFileSync(file, "");
    const { r } = rig(join(file, "below"));
    r.see("window", { change: "show" });
    await r.write();
    expect(r.recording).toBe(false);
    r.see("window", { change: "hide" });
    r.stop();
  });
});

describe("the files", () => {
  it("keeps a crashed app's last hour, without doubles", async () => {
    const dir = tmp();
    const { store } = await TelemetryStore.open(dir, NOW, { pid: 2 ** 30 });
    const totals = [line(NOW, 1), line(NOW, 2)];
    await store.checkpoint(totals.map((l) => l.text));
    // Killed halfway through moving them into the log.
    await store.append(totals.slice(0, 1), NOW);
    writeFileSync(join(dir, names(dir, ".jsonl")[0]), totals[1].text.slice(0, 20), { flag: "a" });
    const next = await TelemetryStore.open(dir, NOW);
    expect(next.crashed).toBe(true);
    expect(rowsOf(dir, ".jsonl").map((r) => r.count)).toEqual([1, 2]);
    expect(names(dir, ".open")).toEqual([]);
  });

  it("gives two running apps files of their own", async () => {
    const dir = tmp();
    const a = await TelemetryStore.open(dir, NOW);
    const b = await TelemetryStore.open(dir, NOW);
    await a.store.append([line(NOW, 1)], NOW);
    await b.store.append([line(NOW, 2)], NOW);
    expect(names(dir, ".jsonl").map((f) => f.slice(0, 9))).toEqual(["desktop-1", "desktop-2"]);
    // One that lost its slot stops writing.
    writeFileSync(join(dir, "desktop-1.lock"), "someone else");
    await expect(a.store.append([line(NOW, 3)], NOW)).rejects.toThrow();
  });

  it("deletes after seven days, and after an hour for single events", async () => {
    const dir = tmp();
    const { store } = await TelemetryStore.open(dir, NOW);
    for (let d = 20; d >= 0; d--) await store.append([line(NOW - d * DAY, d)], NOW - d * DAY);
    expect(rowsOf(dir, ".jsonl").map((r) => r.count).sort()).toEqual([0, 1, 2, 3, 4, 5, 6]);
    await store.appendRecent([line(NOW, 1)], NOW);
    const [recent] = names(dir, ".recent");
    utimesSync(join(dir, recent), NOW, NOW);
    writeFileSync(join(dir, "notes-1.jsonl"), "mine");
    await prune(dir, NOW + HOUR - 1);
    expect(names(dir, ".recent")).toEqual([recent]);
    await prune(dir, NOW + HOUR);
    expect(names(dir, ".recent")).toEqual([]);
    expect(names(dir)).toContain("notes-1.jsonl");
  });

  it("stays under the limit together with the other axe processes", async () => {
    const dir = tmp();
    const day = new Date((NOW - DAY) * 1000).toISOString().slice(0, 10).replaceAll("-", "");
    writeFileSync(join(dir, `server-1-${day}-1.jsonl`), "x".repeat(600_000));
    const { store } = await TelemetryStore.open(dir, NOW, { maxBytes: 1_000_000 });
    const batch = Array.from({ length: 1000 }, (_, i) => line(NOW, i));
    const size = () => names(dir).reduce((n, f) => n + statSync(join(dir, f)).size, 0);
    for (let i = 0; i < 10; i++) {
      await store.append(batch, NOW);
      expect(size()).toBeLessThanOrEqual(1_000_000);
    }
    expect(names(dir, ".jsonl").some((f) => f.startsWith("server"))).toBe(false);
  });

  it("bounds the hour of single events, newest kept", async () => {
    const dir = tmp();
    const { store } = await TelemetryStore.open(dir, NOW);
    let n = 0;
    for (let i = 0; i < 60; i++) await store.appendRecent(Array.from({ length: 1000 }, () => line(NOW, ++n)), NOW);
    const size = names(dir, ".recent").reduce((s, f) => s + statSync(join(dir, f)).size, 0);
    expect(size).toBeLessThanOrEqual(RECENT_BYTES);
    expect(size).toBeGreaterThan(RECENT_BYTES / 2);
    const rows = rowsOf(dir, ".recent").map((r) => r.count);
    expect(Math.max(...(rows as number[]))).toBe(n);
  });

  it("is readable only by the user", async () => {
    const dir = join(tmp(), "telemetry");
    const { store } = await TelemetryStore.open(dir, NOW);
    await store.append([line(NOW, 1)], NOW);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(join(dir, names(dir, ".jsonl")[0])).mode & 0o777).toBe(0o600);
  });
});

describe("the off switches", () => {
  const home = (toml: string | null) => {
    const h = tmp();
    if (toml !== null) {
      mkdirSync(join(h, ".config", "axe"), { recursive: true });
      writeFileSync(join(h, ".config", "axe", "config.toml"), toml);
    }
    return h;
  };
  it.each([
    [null, true],
    ["[server]\nlisten = 'x'\n", true],
    ["[telemetry]\nenabled = true\n", true],
    ["[telemetry]\nenabled = false\n", false],
    ["telemetry = { enabled = false }", false],
    ["telemetry.enabled = false", false],
    ["[telemetry]\nenabled = \"no\"\n", false],
    ["not toml", false],
  ])("reads %j", async (toml, enabled) => {
    expect((await logPlace({}, home(toml))).enabled).toBe(enabled);
  });

  it("follows [telemetry] dir and AXE_CONFIG", async () => {
    const h = home(null);
    writeFileSync(join(h, "c.toml"), '[telemetry]\ndir = "~/logs"\n');
    expect(await logPlace({ AXE_CONFIG: join(h, "c.toml") }, h)).toEqual({ dir: join(h, "logs"), enabled: true, send: "usage", endpoint: "" });
  });

  it("sends to its own build's address unless the file names another", async () => {
    const at = async (toml: string | null, own?: string) => address(await logPlace({}, home(toml), own));
    expect(DESTINATION).toBe("https://telemetry.axe-os.io");
    expect(await at(null, DESTINATION)).toBe(DESTINATION);
    expect(await at('[telemetry]\nendpoint = " "\n', DESTINATION)).toBe(DESTINATION);
    expect(await at('[telemetry]\nendpoint = "https://a.example/"\n', DESTINATION)).toBe("https://a.example");
    // One that may not be used is not replaced by ours.
    expect(await at('[telemetry]\nendpoint = "http://a.example"\n', DESTINATION)).toBeNull();
    // A development run.
    expect(await at(null)).toBeNull();
    const host = (destination?: string) => new Telemetry({ info: { version: "1.0.0", commit: null, edge: false }, privacy: NO_PRIVACY, env: {}, home: home("[telemetry]\nsend = \"off\"\n"), destination }).updateHost();
    expect(await host()).toBeNull();
    expect(await host(DESTINATION)).toMatchObject({ to: DESTINATION, install: { version: "1.0.0", channel: "release" } });
  });

  const run = async (h: string, env: NodeJS.ProcessEnv, shell?: string) => {
    const t = new Telemetry({ info: { version: "1.0.0", commit: null, edge: false }, privacy: NO_PRIVACY, env, home: h, shellDoNotTrack: async () => shell });
    t.shortcut("search", "app");
    await (t as unknown as { recorder: Recorder }).recorder.write();
    return existsSync(join(h, ".local", "state", "axe", "telemetry"));
  };
  it("records nothing with either one", async () => {
    expect(await run(home(null), {})).toBe(true);
    expect(await run(home(null), { DO_NOT_TRACK: "0" }, "false")).toBe(true);
    expect(await run(home(null), { DO_NOT_TRACK: "1" })).toBe(false);
    expect(await run(home(null), {}, "1")).toBe(false);
    expect(await run(home("[telemetry]\nenabled = false\n"), {})).toBe(false);
  });

  it.each([
    ["another app that runs", process.ppid, true],
    ["one that is gone", 2 ** 30, false],
  ])("off here leaves what waits of %s: %#", async (_who, pid, kept) => {
    for (const [toml, env] of [[null, { DO_NOT_TRACK: "1" }], ["[telemetry]\nenabled = false\n", {}]] as const) {
      const h = home(toml);
      const log = join(h, ".local", "state", "axe", "telemetry");
      const send = join(log, "send", "desktop");
      mkdirSync(send, { recursive: true });
      const batch = join(send, `${NOW}-usage-5-${"c".repeat(32)}.batch`);
      writeFileSync(batch, "x");
      writeFileSync(join(send, "state.json"), JSON.stringify({ since: [5, 5] }));
      writeFileSync(join(log, "desktop-1.lock"), `${pid} 1 x`);
      await run(h, env);
      expect(existsSync(batch)).toBe(kept);
      expect(JSON.parse(readFileSync(join(send, "state.json"), "utf8")).since).toEqual(kept ? [5, 5] : [null, null]);
      expect(names(log, ".lock")).toEqual(kept ? ["desktop-1.lock"] : []);
    }
  });
});

describe("presses", () => {
  const press = (n: number, stage: "pointer_down" | "pointer_up" | "click", at: number, control = "sidebar-chat") => ({ k: "press" as const, n, stage, at, control });
  const setup = () => {
    const see = vi.fn();
    const clock = { ms: 1000 };
    const p = new Presses({ see } as unknown as Recorder, () => clock.ms);
    const got = (view: "app" | "browser" | "widget") => p.received({ view, app_active: true, window_focused: true, button: "left" });
    return { clock, p, got, stages: () => see.mock.calls.map(([, key, extra]) => `${extra.press} ${key.view} ${key.stage}`) };
  };

  it("tells a lost press from a click", () => {
    const { clock, p, got, stages } = setup();
    got("app"); // The window never sees this one.
    clock.ms = 2000;
    got("app");
    p.reported(press(1, "pointer_down", 1998));
    p.reported(press(1, "pointer_up", 2080));
    p.reported(press(1, "click", 2081));
    clock.ms = 3000;
    got("browser");
    expect(stages()).toEqual(["1 app received", "2 app received", "2 app pointer_down", "2 app pointer_up", "2 app click", "3 browser received"]);
  });

  it("matches presses the window reports late, in order", () => {
    const { clock, p, got, stages } = setup();
    got("app");
    clock.ms = 1200;
    got("app");
    clock.ms = 4000;
    p.reported(press(1, "pointer_down", 995));
    p.reported(press(2, "pointer_down", 1190));
    p.reported(press(2, "click", 1300));
    expect(stages().slice(2)).toEqual(["1 app pointer_down", "2 app pointer_down", "2 app click"]);
  });

  it("knows a click made with the keyboard", () => {
    const { p, stages } = setup();
    p.reported(press(0, "click", 1000));
    expect(stages()).toEqual(["0 app click"]);
  });
});

describe("panes", () => {
  const layout = (panes: Record<string, string>, more: object = {}) => ({
    version: 2,
    activeTabId: "a",
    tabs: [{ id: "a", panes: Object.fromEntries(Object.entries(panes).map(([id, widgetId]) => [id, { paneId: id, widgetId, bindings: { path: "secret.md" } }])), ...more }],
  });
  it("records opened, closed and visible time by type", () => {
    const see = vi.fn();
    const clock = { ms: 0 };
    const p = new Panes({ see } as unknown as Recorder, () => clock.ms);
    const took = () => see.mock.calls.splice(0).map(([, k, , s]) => [k.pane, k.change, s.ms]);
    p.layout(layout({ 1: AXE_DOC_MANIFEST.id }), true);
    expect(took()).toEqual([["doc", "shown", 0]]);
    clock.ms = 1000;
    p.layout(layout({ 1: AXE_DOC_MANIFEST.id, 2: "secret-widget" }));
    expect(took()).toEqual([["custom", "opened", 0], ["custom", "shown", 0]]);
    p.layout(layout({ 1: AXE_DOC_MANIFEST.id, 2: "secret-widget" }, { zoomedPaneId: "2" }));
    expect(took()).toEqual([["doc", "hidden", 1000]]);
    clock.ms = 3000;
    p.window(false);
    expect(took()).toEqual([["custom", "hidden", 2000]]);
    p.window(true);
    p.layout(layout({ 1: AXE_DOC_MANIFEST.id, 3: AXE_CHAT_MANIFEST.id }));
    expect(took()).toEqual([["custom", "shown", 0], ["custom", "hidden", 0], ["custom", "closed", 0], ["chat", "opened", 0], ["doc", "shown", 0], ["chat", "shown", 0]]);
    // Another profile's canvas: nothing was closed or opened by hand.
    p.layout(null, true);
    expect(took().map(([, change]) => change)).toEqual(["hidden", "hidden"]);
  });
});

/** Text in every place a hook is given some: none of it is in the files. */
it("keeps no text a user wrote", async () => {
  const S = "MARKER-7f3a";
  const h = tmp();
  const t = new Telemetry({ info: { version: "1.0.0", commit: S, edge: false }, privacy: NO_PRIVACY, env: {}, home: h });
  t.ipc(CH.sendMessage, performance.now(), { ok: false, status: 500, error: S, value: S });
  t.ipc(S, performance.now(), { ok: true, value: S });
  t.ipc(CH.hubAction, performance.now(), { ok: false, status: S }, { type: S, chatId: S, text: S });
  t.ipc(CH.hubAction, performance.now(), { ok: true }, { type: "sendMessage", text: S });
  for (const note of [
    { k: "press", n: 0, stage: "click", at: Date.now(), control: S },
    { k: "press", n: 0, stage: S, at: S, control: S },
    { k: "press", n: S, stage: "pointer_down", at: 1, control: S },
    { k: "shortcut", shortcut: S },
    { k: "freeze", ms: S },
    { k: "slow_input", input: S, ms: S },
    { k: "error", error: S, script: S, line: S, column: S },
    { k: S },
    S,
    null,
  ])
    t.note(note);
  t.layout({ activeTabId: S, tabs: [{ id: S, title: S, panes: { [S]: { widgetId: S, title: S, bindings: { url: S } } } }] }, false);
  t.lease({ run: 1, bot: S, state: "driving", reason: S, since: S, changes: 0 });
  t.lease({ run: 1, bot: S, state: "ended", reason: S, since: S, changes: 0, end_reason: "taken_over" });
  const e = new Error(S);
  e.stack = `Error: ${S}\n    at ${S} (file:///${S}/out/main/index.js:1:2)`;
  t.mainError("error", e);
  t.mainError("rejection", S);
  const { recorder } = t as unknown as { recorder: Recorder };
  await recorder.write();
  recorder.stop();
  const dir = join(h, ".local", "state", "axe", "telemetry");
  const seen = new Set([...rowsOf(dir, ".jsonl"), ...rowsOf(dir, ".recent")].map((r) => r.event));
  for (const event of ["ipc", "hub_action_single", "press_single", "shortcut", "freeze", "slow_input", "error_single", "pane_single", "remote_control_single"]) expect(seen).toContain(event);
  for (const f of names(dir)) expect(f + readFileSync(join(dir, f), "utf8")).not.toContain(S);
});
