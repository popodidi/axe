/** What Axe Desktop sends: the bytes, as the Rust library writes and reads them, when, and what happens when it cannot. */
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createTlsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { createServer as createSocketServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { TLSSocket } from "node:tls";
import { zstdDecompressSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import spec from "../../../../../telemetry/events.json";
import { destination } from "../config";
import { Telemetry } from "../index";
import { TelemetryStore } from "../store";
import { dictionary, plain, readReply, rounded, write, type Batch } from "./batch";
import { basic, usage, type Ids } from "./batches";
import { direct, judge, type Answer } from "./carrier";
import { allowed } from "./index";
import type { Kind } from "./outbox";
import { Sender, turnedOff, type Allowed, type SenderDeps } from "./sender";

/** The rest of the app, for the Privacy page: none of it here. */
const NO_PRIVACY = { server: async () => null, profiles: () => ({ active: null, all: [] }), names: async () => ({ names: [], all: true }), blob: async () => "", screenshot: async () => null, openUrl: async () => {}, openFolder: async () => {}, osVersion: () => "26.2" };

const HOUR = 3600;
const DAY = 86_400;
/** A Wednesday, 00:00 UTC. */
const T = 1_700_006_400;
const ALL: Allowed = { basicSince: T, usageSince: T };
const BASIC: Allowed = { basicSince: T, usageSince: null };
const FROM = { app: "desktop", version: "0.18.0", release: "release", os: "macos", arch: "arm64" };
const samples = resolve(import.meta.dirname, "../../../../../telemetry/samples");
const tmp = () => mkdtempSync(join(tmpdir(), "axe-send-"));
const unpack = (b: Uint8Array) => zstdDecompressSync(b, { dictionary });

/** The fields of a protobuf message, as far as these tests look. */
function fields(b: Buffer): Map<number, (number | Buffer)[]> {
  const out = new Map<number, (number | Buffer)[]>();
  let at = 0;
  const varint = () => {
    let n = 0;
    for (let scale = 1; ; scale *= 128) {
      const x = b[at++];
      n += (x & 127) * scale;
      if (x < 128) return n;
    }
  };
  while (at < b.length) {
    const key = varint();
    const kind = key % 8;
    let v: number | Buffer;
    if (kind === 0) v = varint();
    else {
      const len = kind === 2 ? varint() : kind === 5 ? 4 : 8;
      v = b.subarray(at, (at += len));
    }
    const f = Math.floor(key / 8);
    out.set(f, [...(out.get(f) ?? []), v]);
  }
  return out;
}
const M = spec.messages;
/** Of a sent batch: its level, id, losses and events by name. */
function open(b: Uint8Array) {
  const [[top, [body]]] = [...fields(unpack(b))];
  const isBasic = top === M.Batch.basic.number;
  const kind = isBasic ? M.Basic : M.Usage;
  const all = fields(body as Buffer);
  const holder: Record<string, { number: number }> = isBasic ? M.BasicEvent : M.UsageEvent;
  const events = (all.get(kind.events.number) ?? []).flatMap((e) =>
    [...fields(e as Buffer)].flatMap(([n, [v]]) => {
      const name = Object.keys(holder).find((k) => holder[k].number === n)!;
      return typeof v === "number" ? [] : [{ name, fields: fields(v) }];
    }),
  );
  return {
    basic: isBasic,
    id: (all.get(kind.batch_id.number)![0] as Buffer).toString("hex"),
    install: isBasic ? null : (all.get(M.Usage.install_id.number)![0] as Buffer).toString("hex"),
    lost: (all.get(kind.lost_batches.number)?.[0] as number | undefined) ?? 0,
    events,
    ipc: events.filter((e) => e.name === "ipc").reduce((n, e) => n + (e.fields.get(M.IpcTotals.count.number)![0] as number), 0),
  };
}

const ipc = (at: number, count = 1) => ({ at, run: T, event: "ipc", channel: "send-message", outcome: "ok", count, ms: 12.3, max_ms: 4 });

function log(dir: string, lines: { at: number }[]) {
  mkdirSync(dir, { recursive: true });
  for (const l of lines) appendFileSync(join(dir, `desktop-1-${new Date(l.at * 1000).toISOString().slice(0, 10).replaceAll("-", "")}-1.jsonl`), JSON.stringify(l) + "\n");
}

async function rig(dir: string, now: number, carry: (now: number, kind: Kind, b: Uint8Array) => Answer, more: Partial<SenderDeps> = {}) {
  const said: string[] = [];
  const seen: { now: number; kind: Kind; b: ReturnType<typeof open> }[] = [];
  let clock = now;
  // The store's own lock is not needed to read.
  const { store } = await TelemetryStore.open(dir, now);
  rmSync(join(dir, "desktop-1.lock"));
  const s = new Sender(
    {
      dir, from: FROM, random: () => 0.5, log: (m) => said.push(m), settle: async () => {},
      lines: (f, u, w) => store.lines(f, u, w),
      carry: async (kind, b) => {
        seen.push({ now: clock, kind, b: open(b) });
        return carry(clock, kind, b);
      },
      ...more,
    },
    now,
  );
  /** Steps as the app does, but at least `every` seconds at a time. */
  const drive = async (until: number, what: Allowed = ALL, every = 1) => {
    while (clock < until) clock += Math.max(every, await s.step(clock, what));
    return seen.splice(0);
  };
  return { s, said, drive, at: (t: number) => (clock = t) };
}
const stored = (b: Uint8Array): Answer => ({ is: "stored", id: open(b).id, latest: null });
const DOWN: Answer = { is: "later", why: "it could not be reached" };

describe("the bytes", () => {
  it.each(["v0.18-basic", "v0.18-usage", "v0.18-desktop-usage"])("are the ones the Rust library writes (%s)", (name) => {
    const j = JSON.parse(readFileSync(join(samples, `${name}.json`), "utf8")) as Record<string, never> & { events: { event: string; at?: number; session?: string }[] };
    const b: Batch = {
      id: Buffer.from(j.batch_id, "hex"),
      level: j.level === "basic" ? { basic: true, day: j.day } : { basic: false, hour: j.hour, installId: Buffer.from(j.install_id, "hex") },
      sender: { app: j.app, version: j.version, release: j.release, os: j.os, arch: j.arch },
      lost: { batches: j.lost_batches, events: j.lost_events },
      // Printed with its high byte first, sent with its low one first.
      events: j.events.map((e) => ({ name: e.event, at: e.at ?? 0, session: e.session ? Buffer.from(e.session, "hex").reverse() : undefined, line: e })),
    };
    expect(plain(b).equals(unpack(readFileSync(join(samples, `${name}.batch`))))).toBe(true);
  });

  /** The Rust tests read this file (telemetry/tests/batches.rs). A version's sample is made once, before its release, and then stays. */
  it("of a Desktop hour are the sample's", async () => {
    const path = join(samples, "v0.18-desktop-usage.batch");
    const ids: Ids = { install_id: "11".repeat(16), secret: "22".repeat(32), first_check: null, checked_at: null, basic_from: 0 };
    const at = T + 10 * HOUR;
    const lines = [
      ipc(at, 40),
      { at, run: T, event: "press", stage: "click", view: "app", app_active: true, window_focused: true, control: "send", count: 12 },
      { at, run: T, event: "pane", pane: "custom", change: "hidden", count: 2, ms: 91_000, max_ms: 60_000, over_500ms: 2 },
      { at: at + 125, run: T, event: "ipc_single", channel: "send-message", outcome: "failed", status: 502, ms: 812.4 },
      { at: at + 130, run: T, event: "hub_action_single", action: "sendMessage", outcome: "failed", status: 502, ms: 811 },
      { at: at + 130, run: T, event: "ipc_single", channel: "hub-action", outcome: "failed", status: 502, ms: 812 },
      { at, run: T, event: "process", major: 0, minor: 18, patch: 0, build: 5, edge: false, after_crash: true, uptime_seconds: 3600, cpu_ms: 5210, memory_bytes_peak: 210_000_000, singles_left_out: 0 },
    ];
    const [b, ...more] = usage(ids, FROM, at / HOUR, at / HOUR + 1, { batches: 1, events: 9 }, lines);
    expect(more).toEqual([]);
    expect(b.events.map((e) => e.name)).toEqual(["ipc", "press", "pane", "ipc_single", "hub_action_single", "process"]);
    if (process.env.AXE_BLESS === "1" && !existsSync(path)) writeFileSync(path, (await write(b))!);
    expect(unpack(readFileSync(path)).equals(plain(b))).toBe(true);
  });

  it("round to about 3%, and hold only numbers and listed names", () => {
    for (const v of [0.001, 1, 1.03, 7, 12.3, 499.9, 86_400, 3e9]) expect(Math.abs(rounded(v) - v) / v).toBeLessThan(1 / 32);
    for (const v of [0, -5, NaN, Infinity, 1e-40]) expect(rounded(v)).toBe(0);
    expect(rounded(1.99)).toBe(2);
    const ids: Ids = { install_id: "11".repeat(16), secret: "s", first_check: null, checked_at: null, basic_from: 0 };
    const odd = { ...ipc(T), channel: "zq7marker", ms: "zq7marker", title: "zq7marker", count: 3 };
    const [b] = usage(ids, { ...FROM, version: "zq7marker" }, T / HOUR, T / HOUR + 1, { batches: 0, events: 0 }, [odd, { ...odd, event: "zq7marker" }]);
    expect(b.events).toHaveLength(1);
    expect(plain(b).includes("zq7marker")).toBe(false);
  });

  it("of a reply are read, and of anything else are not", () => {
    const id = Buffer.alloc(16, 7);
    const reply = Buffer.concat([Buffer.from([0x0a, 16]), id, Buffer.from([0x10, 1, 0x18, 0xac, 0x02])]);
    expect(readReply(reply)).toEqual({ id, latest: [1, 300, 0] });
    for (const bad of ["", "<html>sign in</html>", "{}", reply.subarray(0, 9)]) expect(readReply(Buffer.from(bad))).toBeNull();
  });
});

describe("the sender", { timeout: 30_000 }, () => {
  it("checks the version within a minute and then daily, with the marks of a new week and month", async () => {
    const dir = tmp();
    const { drive } = await rig(dir, T, (_, __, b) => stored(b));
    const seen = [...(await drive(T + 120, BASIC)), ...(await drive(T + 20 * DAY, BASIC, 1800))];
    expect(seen).toHaveLength(20);
    expect(seen[0].now).toBeLessThanOrEqual(T + 60);
    const marks = seen.map(({ b }) => ["first_ever", "first_this_week", "first_this_month"].map((f) => b.events[0].fields.has((M.VersionCheck as Record<string, { number: number }>)[f].number)));
    expect(marks[0]).toEqual([true, true, true]);
    // The 15th of November is a Wednesday.
    expect(marks.flatMap((m, i) => (i && m[1] ? [i] : []))).toEqual([5, 12, 19]);
    expect(marks.flatMap((m, i) => (i && m[2] ? [i] : []))).toEqual([16]);
  });

  it("tells a crash after the next start", async () => {
    const dir = tmp();
    await (await rig(dir, T, (_, __, b) => stored(b))).drive(T + 120, BASIC);
    const at = T + 5 * HOUR;
    log(dir, [{ at, run: at - 60, event: "crash_single", part: "window", reason: "oom" } as { at: number }, { at, run: at, event: "critical_single", problem: "upgrade_failed", to_version: 18_001 } as { at: number }]);
    const seen = await (await rig(dir, at + HOUR, (_, __, b) => stored(b))).drive(at + 2 * HOUR, BASIC);
    expect(seen.map((x) => x.b.events.map((e) => e.name))).toEqual([["crash", "critical_error"]]);
  });

  it("sends each hour of Usage once, with an id that changes every week", async () => {
    const dir = tmp();
    log(dir, Array.from({ length: 8 * 24 }, (_, h) => ipc(T + h * HOUR)));
    const { drive } = await rig(dir, T, (_, __, b) => stored(b));
    const seen = (await drive(T + 8 * DAY + HOUR, ALL, 900)).filter((x) => x.kind === "usage");
    expect(seen.reduce((n, x) => n + x.b.ipc, 0)).toBe(8 * 24);
    const weeks = Map.groupBy(seen, (x) => x.b.install);
    expect([...weeks.values()].map((of) => new Set(of.map((x) => Math.floor((Math.floor(x.now / DAY) + 3) / 7))).size)).toEqual([1, 1]);
  });

  it("makes nothing before the answer, sends nothing from before it, and deletes what is turned off", async () => {
    const dir = tmp();
    log(dir, Array.from({ length: 6 }, (_, h) => ipc(T + h * HOUR)));
    const { s, drive } = await rig(dir, T, () => DOWN);
    expect(await drive(T + 2 * HOUR, { basicSince: null, usageSince: null })).toEqual([]);
    expect(existsSync(join(dir, "send"))).toBe(false);
    const since = T + 2 * HOUR + 60;
    await drive(T + 6 * HOUR + 2400, { basicSince: since, usageSince: since });
    const waiting = await s.outbox.waiting();
    const batches = await Promise.all(waiting.map(async (w) => open((await s.outbox.read(w.name))!)));
    expect(batches.reduce((n, b) => n + b.ipc, 0)).toBe(3);
    await s.step(T + 7 * HOUR, { basicSince: since, usageSince: null });
    expect((await s.outbox.waiting()).every((w) => w.kind === "basic")).toBe(true);
    await s.step(T + 7 * HOUR, { basicSince: null, usageSince: null });
    expect(await s.outbox.waiting()).toEqual([]);
  });

  it("stays quiet and bounded for two days without a server, and comes back without a burst", async () => {
    const dir = tmp();
    log(dir, Array.from({ length: 50 }, (_, h) => ipc(T + h * HOUR)));
    const up = T + 48 * HOUR;
    const { said, drive } = await rig(dir, T, (now, kind, b) => (kind === "usage" && now < up ? DOWN : stored(b)));
    const seen = [...(await drive(up, ALL, 900)), ...(await drive(T + 50 * HOUR + 2400, ALL, 5))];
    expect(said).toEqual(["telemetry cannot be sent to the axe server (it could not be reached); it is kept and tried again later", "telemetry is sent to the axe server again"]);
    const usageSeen = seen.filter((x) => x.kind === "usage");
    expect(usageSeen.filter((x) => x.now < up).length).toBeLessThan(48 * 2 + 10);
    const sent = usageSeen.filter((x) => x.now >= up);
    expect(sent.reduce((n, x) => n + x.b.ipc, 0)).toBe(50);
    expect(new Set(sent.map((x) => x.b.id)).size).toBe(sent.length);
    expect(sent.every((x, i) => i === 0 || x.now - sent[i - 1].now >= 5)).toBe(true);
    // Basic did not wait for the server.
    expect(seen.filter((x) => x.kind === "basic")).toHaveLength(2);
  });

  it("waits as asked, drops what is refused, and says what it gave up", async () => {
    const dir = tmp();
    log(dir, Array.from({ length: 5 }, (_, h) => ipc(T + h * HOUR)));
    let answer: Answer = { is: "later", why: "it asked to wait", after: 7200 };
    const { s, drive } = await rig(dir, T, (_, kind, b) => (kind === "basic" ? stored(b) : answer));
    const [, a, b] = await drive(T + 4 * HOUR);
    expect(b.now - a.now).toBeGreaterThanOrEqual(7200);
    answer = { is: "refused" };
    await drive(T + 8 * HOUR);
    expect((await s.outbox.waiting()).length).toBe(0);
    const dir2 = tmp();
    log(dir2, Array.from({ length: 30 }, (_, h) => ipc(T + h * HOUR)));
    const small = await rig(dir2, T, () => DOWN, { maxBytes: 1000 });
    await small.drive(T + 30 * HOUR, ALL, 300);
    const waiting = await small.s.outbox.waiting();
    expect(waiting.reduce((n, w) => n + w.bytes, 0)).toBeLessThan(1300);
    const lost = await Promise.all(waiting.map(async (w) => open((await small.s.outbox.read(w.name))!).lost));
    expect(lost.reduce((x, y) => x + y, 0)).toBeGreaterThan(0);
  });

  it("makes the same batch again when it is killed at any step", async () => {
    for (const kill of ["before the batch", "before the state"]) {
      const dir = tmp();
      log(dir, [ipc(T), ipc(T + HOUR)]);
      await (await rig(dir, T, (_, __, b) => stored(b))).drive(T + 120);
      const state = join(dir, "send", "desktop", "state.json");
      const before = JSON.parse(readFileSync(state, "utf8")) as object;
      const at = T + 2 * HOUR + 2400;
      const one = await rig(dir, at, () => DOWN);
      // The first look after a start is for crashes.
      await one.s.step(at, ALL);
      await one.s.step(at + 1, ALL);
      const [made] = await one.s.outbox.waiting();
      writeFileSync(state, JSON.stringify({ ...before, making: { basic: false, from: T / HOUR, to: Math.floor(at / HOUR), due: false } }));
      if (kill === "before the batch") await one.s.outbox.remove(made);
      writeFileSync(`${state}.1.tmp`, "half");
      const seen = await (await rig(dir, at + 60, (_, __, b) => stored(b))).drive(at + 600);
      expect(seen.map((x) => [x.b.id, x.b.ipc])).toEqual([[made.id, 2]]);
      expect(readdirSync(join(dir, "send", "desktop"))).toEqual(["state.json"]);
    }
  });

  it("loses nothing on a full disk", async () => {
    const dir = tmp();
    log(dir, [ipc(T), ipc(T + HOUR)]);
    // Nothing can be written there: a file has the folder's name.
    writeFileSync(join(dir, "send"), "");
    const { drive } = await rig(dir, T, (_, __, b) => stored(b));
    expect(await drive(T + 3 * HOUR)).toEqual([]);
    rmSync(join(dir, "send"));
    expect((await drive(T + 4 * HOUR)).reduce((n, x) => n + x.b.ipc, 0)).toBe(2);
  });

  it("sends once what it cannot delete, and not at all once it is off", async () => {
    const dir = tmp();
    log(dir, [ipc(T), ipc(T + HOUR)]);
    const r = await rig(dir, T, (now, _k, b) => (now < T + 2 * HOUR ? DOWN : stored(b)));
    await r.drive(T + 2 * HOUR);
    vi.spyOn(r.s.outbox, "remove").mockResolvedValue(false);
    const names = (await r.s.outbox.waiting()).map((w) => w.id);
    expect(names).toHaveLength(2);
    const seen = await r.drive(T + 5 * HOUR);
    expect(new Set(seen.map((x) => x.b.id)).size).toBe(seen.length);
    expect(seen.map((x) => x.b.id)).toEqual(expect.arrayContaining(names));
    log(dir, [ipc(T + 5 * HOUR)]);
    expect((await r.drive(T + 10 * HOUR, BASIC)).filter((x) => x.kind === "usage")).toEqual([]);
  });

  it("goes on when the clock was ahead, and never sends again what a damaged state may have sent", async () => {
    const ahead = T + 30 * DAY;
    const dir = tmp();
    log(dir, [ipc(ahead), ipc(T + HOUR)]);
    const r = await rig(dir, ahead, (_n, _k, b) => stored(b));
    expect(await r.drive(ahead + 2 * HOUR)).toHaveLength(2);
    log(dir, [ipc(T + 2 * HOUR), ipc(T + 25 * HOUR)]);
    r.at(T + HOUR);
    const seen = await r.drive(T + 35 * HOUR);
    expect(seen.reduce((n, x) => n + x.b.ipc, 0)).toBe(3);
    expect(seen.some((x) => x.b.basic)).toBe(true);

    log(dir, [ipc(T + 36 * HOUR)]);
    writeFileSync(join(dir, "send", "desktop", "state.json"), '{"week":');
    const next = await rig(dir, T + 36 * HOUR, (_n, _k, b) => stored(b));
    expect((await next.drive(T + 38 * HOUR)).map((x) => [x.kind, x.b.ipc])).toEqual([["usage", 1]]);
  });

  it.each(["an answer", "the config"])("never sends what happened while %s had it off", async (by) => {
    const dir = tmp();
    const none: Allowed = { basicSince: null, usageSince: null };
    log(dir, Array.from({ length: 5 * 24 }, (_, h) => ipc(T + h * HOUR)));
    log(dir, [{ at: T + 2 * DAY, run: T + 2 * DAY, event: "process", after_crash: true } as never, { at: T + 2 * DAY, run: T, event: "crash_single", part: "window", reason: "crashed" } as never]);
    const r = await rig(dir, T, (now, _k, b) => (now < T + DAY ? stored(b) : DOWN));
    await r.drive(T + DAY + 2 * HOUR);
    const [off, on] = [T + DAY + 2 * HOUR, T + 4 * DAY];
    if (by === "the config") await turnedOff(dir, off);
    else expect(await r.drive(on, none)).toEqual([]);
    expect(await r.s.outbox.waiting()).toEqual([]);
    const seen = await (await rig(dir, on, (_n, _k, b) => stored(b))).drive(on + DAY + 5 * HOUR);
    expect(seen.reduce((n, x) => n + x.b.ipc, 0)).toBe(24);
    const V = M.VersionCheck;
    const events = seen.filter((x) => x.b.basic).flatMap((x) => x.b.events);
    expect(events.map((e) => e.name)).toEqual(["version_check", "version_check"]);
    expect(events.every((e) => !e.fields.has(V.crashes.number) && !e.fields.has(V.starts.number))).toBe(true);
  });

  it("counts the runs since the last check", () => {
    const ids: Ids = { install_id: "", secret: "", first_check: T, checked_at: T, basic_from: 0 };
    const run = (at: number, after_crash: boolean) => ({ at, run: at, event: "process", after_crash });
    const b = basic(ids, FROM, T, T + DAY, true, false, { batches: 0, events: 0 }, [run(T + 5, false), run(T + 5, false), run(T + 9, true)]);
    expect(b!.events[0].line).toMatchObject({ starts: 2, crashes: 1, first_ever: false, install_age: "under_1_week" });
  });
});

const listen = (handler: (req: IncomingMessage, res: ServerResponse) => void) =>
  new Promise<string>((done) => {
    const s = createServer(handler).listen(0, "127.0.0.1", () => done(`http://127.0.0.1:${(s.address() as AddressInfo).port}`));
    s.unref();
  });
const body = async (req: IncomingMessage) => Buffer.concat(await req.toArray());
const confirm = (b: Uint8Array) => Buffer.concat([Buffer.from([0x0a, 16]), Buffer.from(open(b).id, "hex")]);
const sample = readFileSync(join(samples, "v0.18-basic.batch"));

describe("one upload", () => {
  it("has an answer for every way it fails", async () => {
    const at = async (status: number, headers: Record<string, string> = {}, text = "") => direct(await listen((_req, res) => res.writeHead(status, headers).end(text)), sample);
    expect(await at(200, {}, "<html></html>")).toMatchObject({ is: "later", why: "the answer is not from Axe" });
    expect(await at(302, { Location: "https://login.example/" })).toMatchObject({ is: "later", why: "the address is blocked or wrong" });
    expect(await at(400)).toEqual({ is: "refused" });
    expect(await at(429, { "Retry-After": "120" })).toMatchObject({ is: "later", after: 120 });
    expect(await at(503)).toMatchObject({ is: "later", why: "the server has a problem" });
    expect(await direct("http://127.0.0.1:1", sample)).toMatchObject({ is: "later", why: "it could not be reached" });
    expect(await direct("https://telemetry.invalid", sample)).toMatchObject({ is: "later" });
    const closes = createSocketServer((s) => s.destroy()).listen(0, "127.0.0.1").unref();
    await new Promise((r) => closes.once("listening", r));
    expect(await direct(`http://127.0.0.1:${(closes.address() as AddressInfo).port}`, sample)).toMatchObject({ is: "later" });
    expect(judge(503, "soon", new Uint8Array())).toMatchObject({ after: undefined });
  });

  it("ends in time when nothing is said", async () => {
    const silent = await listen(() => {});
    const started = Date.now();
    expect(await direct(silent, sample, { totalMs: 300 })).toMatchObject({ is: "later", why: "no answer in time" });
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it("never takes up a TLS session again, and trusts only known certificates", async () => {
    const dir = tmp();
    const [key, cert] = [join(dir, "key.pem"), join(dir, "cert.pem")];
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert, "-days", "2", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost"], { stdio: "ignore" });
    const reused: boolean[] = [];
    const heads: string[][] = [];
    const s = createTlsServer({ key: readFileSync(key), cert: readFileSync(cert) }, (req, res) => {
      reused.push((req.socket as TLSSocket).isSessionReused());
      heads.push(Object.keys(req.headers).sort());
      void body(req).then((b) => res.end(confirm(b)));
    }).listen(0, "127.0.0.1");
    await new Promise((r) => s.once("listening", r));
    const url = `https://localhost:${(s.address() as AddressInfo).port}`;
    for (let i = 0; i < 3; i++) expect(await direct(url, sample, { ca: readFileSync(cert, "utf8") })).toMatchObject({ is: "stored" });
    expect(reused).toEqual([false, false, false]);
    expect(heads[0]).toEqual(["connection", "content-length", "content-type", "host", "user-agent"]);
    expect(await direct(url, sample)).toMatchObject({ is: "later" });
    s.close();
  });
});

describe("the app", () => {
  // The first check within a minute, and Usage at its earliest: at once here.
  beforeEach(() => void vi.spyOn(Math, "random").mockReturnValue(0));
  afterEach(() => void vi.restoreAllMocks());

  /** One start of the app: what reached the destination and the axe server. `checked`: today's version check was made already. */
  async function run(config: string, choices: object | null, o: { env?: NodeJS.ProcessEnv; checked?: boolean } = {}) {
    const home = tmp();
    const dir = join(home, "log");
    const got: ReturnType<typeof open>[] = [];
    const relayed: ReturnType<typeof open>[] = [];
    const url = await listen((req, res) => void body(req).then((b) => (got.push(open(b)), res.end(confirm(b)))));
    writeFileSync(join(home, "c.toml"), `[telemetry]\ndir = "${dir}"\n${config.replace("URL", url)}`);
    const now = Math.floor(Date.now() / 1000);
    log(dir, [ipc(Math.floor(now / HOUR) * HOUR - HOUR, 4)]);
    if (choices) writeFileSync(join(dir, "choices.json"), JSON.stringify(choices));
    if (o.checked) {
      mkdirSync(join(dir, "send", "desktop"), { recursive: true });
      writeFileSync(join(dir, "send", "desktop", "state.json"), JSON.stringify({ checked_at: now, first_check: now, basic_until: now }));
    }
    const t = new Telemetry({
      info: { version: "0.18.0", commit: null, edge: false },
      privacy: NO_PRIVACY,
      env: { AXE_CONFIG: join(home, "c.toml"), ...o.env },
      home,
      relay: async (b) => (relayed.push(open(b)), { status: 200, retryAfter: null, body: confirm(b) }),
    });
    t.shortcut("zoom_in", "app");
    // The store opens a second after the first event, and the first look is at once.
    await new Promise((r) => setTimeout(r, 3000));
    return { got, relayed, sendDir: existsSync(join(dir, "send")) };
  }
  const past = Math.floor(Date.now() / 1000) - 3 * HOUR;
  const yes = { notice_at: past, usage: true, usage_at: past };

  it("sends nothing without a destination, a notice and every switch on", async () => {
    const cases: [string, object | null, NodeJS.ProcessEnv?][] = [
      ["", yes],
      ['endpoint = "URL"', null],
      ['endpoint = "URL"', yes, { DO_NOT_TRACK: "1" }],
      ['endpoint = "URL"\nenabled = false', yes],
      ['endpoint = "URL"\nsend = "off"', yes],
      ['endpoint = "URL"\nsend = "everything"', yes],
    ];
    for (const r of await Promise.all(cases.map(([c, choices, env]) => run(c, choices, { env })))) expect(r).toEqual({ got: [], relayed: [], sendDir: false });
  }, 20_000);

  it("sends Basic itself and Usage only through the axe server", async () => {
    // Usage waits for the third minute of an hour, so the clock stands at the tenth.
    vi.useFakeTimers({ toFake: ["Date"], now: Math.floor(Date.now() / 1000 / HOUR) * HOUR * 1000 + 600_000 });
    const [first, both, basicOnly, noUsage] = await Promise.all([
      run('endpoint = "URL"', yes),
      run('endpoint = "URL"', yes, { checked: true }),
      run('endpoint = "URL"\nsend = "basic"', yes),
      run('endpoint = "URL"', { ...yes, usage: false }),
    ]);
    vi.useRealTimers();
    expect(both.got).toEqual([]);
    expect(both.relayed.map((b) => [b.basic, b.ipc])).toEqual([[false, 4]]);
    for (const r of [first, basicOnly, noUsage]) {
      expect(r.got.map((b) => b.events[0].name)).toEqual(["version_check"]);
      expect(r.relayed).toEqual([]);
    }
  }, 20_000);

  it("takes only a clear answer, and only a destination it may use", async () => {
    const dir = tmp();
    const place = { dir, send: "usage" as const, endpoint: "https://telemetry.example/" };
    const say = (v: string) => (writeFileSync(join(dir, "choices.json"), v), allowed(place));
    const none = { basicSince: null, usageSince: null };
    expect(await allowed(place)).toEqual(none);
    expect(await say("{")).toEqual(none);
    expect(await say("null")).toEqual(none);
    expect(await say('{"usage": true, "usage_at": 5}')).toEqual(none);
    expect(await say('{"notice_at": 5, "usage": true}')).toMatchObject({ basicSince: 5, usageSince: null });
    expect(await say('{"notice_at": 5, "usage": true, "usage_at": 9}')).toMatchObject({ basicSince: 5, usageSince: 9 });
    expect(destination(place)).toBe("https://telemetry.example");
    expect(destination({ ...place, send: "off" })).toBeNull();
    for (const bad of ["", "x", "http://a.example", "https://u:p@a.example", "https://a.example/?q=1", "ftp://a.example"]) expect(destination({ ...place, endpoint: bad })).toBeNull();
  });
});
