/** The Parakeet helper's life, against a stand-in helper (a shell or node
 * script speaking its protocol): one process for many recordings, cancel,
 * a crash, the idle end; and what the Transcriber lets through to it. */
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PARAKEET } from "../../shared/stt";
import { PCM_MIME } from "../../shared/voice";
import { IDLE_MS, Parakeet, STOPPED, type HelperChild } from "./parakeet";
import { CANCELLED, Transcriber } from "./transcriber";

const pcm = (secs: number) => new Uint8Array(secs * 32_000).fill(7);
const alive: Parakeet[] = [];
afterEach(() => {
  vi.useRealTimers();
  alive.splice(0).forEach((p) => p.stop());
});

/** A helper that answers each `end` by running `onEnd` (JavaScript; `id`,
 * `bytes` and `say` in scope) and logs its start and end. */
function helper(onEnd: string) {
  const dir = mkdtempSync(join(tmpdir(), "axe-parakeet-"));
  const [bin, log] = [join(dir, "axe-parakeet"), join(dir, "log")];
  writeFileSync(
    bin,
    `#!${process.execPath}
const fs = require("node:fs");
const log = (s) => fs.appendFileSync(${JSON.stringify(log)}, s + "\\n");
const say = (e) => process.stdout.write(JSON.stringify(e) + "\\n");
log("start " + process.argv[2]);
say({ event: "ready", ms: 1 });
let bytes = 0, chunks = 0, heard = null;
const rl = require("node:readline").createInterface({ input: process.stdin });
rl.on("line", (l) => {
  const { op, id, pcm, live } = JSON.parse(l);
  if (op === "start") { bytes = 0; heard = live ? "so" : null; }
  if (op === "audio") { bytes += Buffer.from(pcm, "base64").length; if (heard) say({ event: "partial", id, fixed: "", text: heard += " " + ++chunks }); }
  if (op === "cancel") { log("cancel " + id); say({ event: "cancelled", id }); }
  if (op === "end") { ${onEnd} }
});
rl.on("close", () => { log("stdin closed"); process.exit(0); });
process.on("SIGTERM", () => { log("terminated"); process.exit(0); });
`,
  );
  chmodSync(bin, 0o755);
  const p = new Parakeet({ bin });
  alive.push(p);
  return { p, lines: () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []) };
}

describe("the Parakeet helper", () => {
  it("stays running between recordings and gets each one's whole audio", async () => {
    const h = helper(`say({ event: "partial", id, text: "he" }); say({ event: "final", id, text: " heard " + bytes });`);
    expect(await h.p.transcribe("/m", pcm(2.5))).toEqual({ ok: true, value: { text: "heard 80000", lang: "en" } });
    expect(await h.p.transcribe("/m", pcm(1))).toEqual({ ok: true, value: { text: "heard 32000", lang: "en" } });
    expect(h.lines()).toEqual(["start /m"]);
  });

  it("cancel answers at once, and the next recording gets its own text", async () => {
    const h = helper(`if (bytes > 40000) setTimeout(() => say({ event: "final", id, text: "late" }), 100); else setTimeout(() => say({ event: "final", id, text: "second" }), 200);`);
    expect(h.p.cancel()).toBe(false);
    const first = h.p.transcribe("/m", pcm(2));
    expect(h.p.cancel()).toBe(true);
    expect(await first).toEqual({ ok: false, status: 499, error: CANCELLED });
    expect(await h.p.transcribe("/m", pcm(1))).toMatchObject({ value: { text: "second" } });
    expect(h.lines()).toEqual(["start /m", "cancel 1"]);
  });

  it("a crash is a clear error, and the next recording starts a new helper", async () => {
    const h = helper(`if (bytes > 40000) process.exit(9); say({ event: "final", id, text: "back" });`);
    expect(await h.p.transcribe("/m", pcm(2))).toEqual({ ok: false, status: 500, error: STOPPED });
    expect(await h.p.transcribe("/m", pcm(1))).toMatchObject({ value: { text: "back" } });
    expect(h.lines().filter((l) => l.startsWith("start"))).toHaveLength(2);
  });

  it("says why when the helper does, and when there is no helper", async () => {
    const h = helper(`say({ event: "error", message: "the model did not load" }); process.stdout.write("", () => process.exit(1));`);
    expect(await h.p.transcribe("/m", pcm(1))).toEqual({ ok: false, status: 500, error: "Transcription failed: the model did not load" });
    const none = new Parakeet({ bin: "/nonexistent/axe-parakeet" });
    expect(await none.transcribe("/m", pcm(1))).toEqual({ ok: false, status: 500, error: STOPPED });
  });

  it("ends when stopped", async () => {
    const h = helper(`say({ event: "final", id, text: "x" });`);
    await h.p.transcribe("/m", pcm(1));
    h.p.stop();
    await vi.waitFor(() => expect(h.lines().at(-1)).toMatch(/terminated|stdin closed/));
  });

  it("ends after idle minutes, never during a recording", async () => {
    vi.useFakeTimers();
    let say: (e: object) => void = () => {};
    const kill = vi.fn(() => true);
    const child = {
      stdout: { on: (_: "data", f: (b: string) => void) => (say = (e) => f(JSON.stringify(e) + "\n")) },
      stderr: null,
      stdin: { write: vi.fn(), end: vi.fn(), on: vi.fn() },
      on: vi.fn(),
      kill,
    } as unknown as HelperChild;
    const spawn = vi.fn(() => child);
    const p = new Parakeet({ bin: "x", spawn });
    p.warm("/m");
    vi.advanceTimersByTime(IDLE_MS - 1);
    const r = p.transcribe("/m", pcm(1));
    vi.advanceTimersByTime(IDLE_MS + 1);
    expect(kill).not.toHaveBeenCalled();
    say({ event: "final", id: 1, text: "ok" });
    expect(await r).toMatchObject({ ok: true });
    vi.advanceTimersByTime(IDLE_MS - 1);
    expect(kill).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(kill).toHaveBeenCalledOnce();
    expect(spawn).toHaveBeenCalledOnce();
  });
});

describe("live text", () => {
  /** Its text so far is one number per chunk. */
  const LIVE = `say({ event: "final", id, text: " all " + bytes + " ", whole: true });`;

  it("audio goes in while it is recorded, text comes back, and the end gives the final text", async () => {
    const h = helper(LIVE);
    const got: { fixed: string; text: string }[] = [];
    const r = h.p.live("/m", (t) => got.push(t));
    r.audio(pcm(0.5));
    r.audio(pcm(0.5));
    await vi.waitFor(() => expect(got).toEqual([
      { fixed: "", text: "so 1" },
      { fixed: "", text: "so 1 2" },
    ]));
    r.end();
    expect(await r.result).toEqual({ ok: true, value: { text: "all 32000", lang: "en" } });
    // After the end nothing more goes in.
    r.audio(pcm(1));
    expect(await h.p.transcribe("/m", pcm(1))).toMatchObject({ value: { text: "all 32000" } });
    expect(h.lines()).toEqual(["start /m"]);
  });

  it("cancel ends it at once, and it says nothing more", async () => {
    const h = helper(LIVE);
    const say = vi.fn();
    const r = h.p.live("/m", say);
    expect(h.p.cancel()).toBe(true);
    r.audio(pcm(1));
    r.end();
    expect(await r.result).toEqual({ ok: false, status: 499, error: CANCELLED });
    await h.p.transcribe("/m", pcm(1));
    expect(say).not.toHaveBeenCalled();
  });
});

describe("Transcriber with live text", () => {
  const fake = () => {
    let say: (t: { fixed: string; text: string }) => void = () => {};
    let done: (r: { ok: true; value: { text: string } } | { ok: false; status: number; error: string }) => void = () => {};
    const audio = vi.fn();
    const end = vi.fn(() => done({ ok: true, value: { text: "final" } }));
    const parakeet = {
      transcribe: vi.fn(),
      cancel: vi.fn(() => (done({ ok: false, status: 499, error: CANCELLED }), true)),
      live: vi.fn((_: string, f: typeof say) => ((say = f), { audio, end, result: new Promise<Parameters<typeof done>[0]>((d) => (done = d)) })),
    };
    const said = vi.fn();
    const t = new Transcriber({ axe: null, parakeet, dir: async () => "/m", say: said });
    return { t, parakeet, audio, end, said, say: (fixed: string, text: string) => say({ fixed, text }), fail: (error: string) => done({ ok: false, status: 500, error }) };
  };

  it("passes on one recording's audio and text, by its id", async () => {
    const f = fake();
    expect(await f.t.startLive("one")).toEqual({ ok: true, value: null });
    f.t.liveAudio("other", pcm(1));
    expect(f.audio).not.toHaveBeenCalled();
    f.t.liveAudio("one", pcm(1));
    expect(f.audio).toHaveBeenCalledOnce();
    f.say("A.", "b");
    expect(f.said).toHaveBeenCalledWith({ id: "one", fixed: "A.", text: "b" });
    expect(await f.t.endLive("other")).toMatchObject({ ok: false, status: 409 });
    expect(await f.t.endLive("one")).toEqual({ ok: true, value: { text: "final" } });
    expect(await f.t.endLive("one")).toMatchObject({ ok: false, status: 409 });
  });

  it("says when the helper dies, keeping the text so far", async () => {
    const f = fake();
    await f.t.startLive("one");
    f.say("A.", "b");
    f.fail(STOPPED);
    await vi.waitFor(() => expect(f.said).toHaveBeenLastCalledWith({ id: "one", fixed: "A.", text: "b", error: STOPPED }));
  });

  it("a cancel is no error, and one that comes while it starts keeps it from starting", async () => {
    const f = fake();
    await f.t.startLive("one");
    expect(f.t.cancel()).toBe(true);
    const starting = f.t.startLive("two");
    f.t.cancel();
    expect(await starting).toMatchObject({ ok: false, status: 499 });
    expect(f.parakeet.live).toHaveBeenCalledOnce();
    expect(f.said).not.toHaveBeenCalled();
  });
});

describe("Transcriber with Parakeet", () => {
  const audio = { bytes: pcm(1), mime: PCM_MIME, language: "auto" as const, model: PARAKEET };
  it("sends it English only, and only raw audio", async () => {
    const transcribe = vi.fn(async () => ({ ok: true as const, value: { text: "hi" } }));
    const parakeet = { transcribe, cancel: () => true };
    const t = new Transcriber({ axe: "/no/axe", parakeet, dir: async () => "/m" });
    expect(await t.transcribe({ ...audio, language: "ja" })).toMatchObject({ ok: false, status: 400, error: expect.stringContaining("English only") });
    expect(await t.transcribe({ ...audio, mime: "audio/webm" })).toMatchObject({ ok: false, status: 400 });
    expect(await t.transcribe({ ...audio, model: "sensevoice-small" })).toMatchObject({ ok: false, status: 400 });
    expect(transcribe).not.toHaveBeenCalled();
    expect(await t.transcribe(audio)).toEqual({ ok: true, value: { text: "hi" } });
    expect(transcribe).toHaveBeenCalledWith("/m", audio.bytes);
    expect(t.cancel()).toBe(true);
    expect(await new Transcriber({ axe: "/no/axe", parakeet, dir: async () => null }).transcribe(audio)).toMatchObject({ ok: false, status: 409 });
  });
});
