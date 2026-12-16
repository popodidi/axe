/** Transcriber: the bundled `axe transcribe` on a private temp copy of the
 * recording, its JSON read back, the copy always deleted; and the IPC
 * validator in front of it. */
import { existsSync, mkdtempSync, readFileSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { InvalidPayload, validate } from "../../shared/ipc";
import { parseTranscript, Transcriber, type RunAxe } from "./transcriber";

const audio = { bytes: new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 9, 9]), mime: "audio/webm;codecs=opus", language: "en" as const };

function fake(out: string | Error) {
  const seen: { axe: string; args: string[]; bytes: Buffer; mode: number }[] = [];
  const run: RunAxe = async (axe, args) => {
    seen.push({ axe, args, bytes: readFileSync(args[1]), mode: statSync(args[1]).mode & 0o777 });
    if (out instanceof Error) throw out;
    return out;
  };
  return { run, seen };
}

describe("Transcriber", () => {
  it("runs the bundled axe on a private copy and returns the text", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "t3671-"));
    const f = fake(JSON.stringify({ text: " hello there ", lang: "en", audio_secs: 2.5, engine: "sensevoice", ms: 900 }));
    const r = await new Transcriber({ axe: "/Apps/Axe Desktop.app/Contents/Resources/bin/axe", run: f.run, tmp }).transcribe(audio);
    expect(r).toEqual({ ok: true, value: { text: "hello there", lang: "en", audioSecs: 2.5 } });
    expect(f.seen[0].axe).toBe("/Apps/Axe Desktop.app/Contents/Resources/bin/axe");
    expect(f.seen[0].args).toEqual(["transcribe", f.seen[0].args[1], "--json", "--language", "en"]);
    expect(f.seen[0].args[1]).toMatch(/voice\.webm$/);
    expect([...f.seen[0].bytes]).toEqual([...audio.bytes]);
    expect(f.seen[0].mode).toBe(0o600);
    // The copy and its folder are gone.
    expect(existsSync(f.seen[0].args[1])).toBe(false);
    expect(readdirSync(tmp)).toEqual([]);
  });

  it("an Ogg recording keeps its extension", async () => {
    const f = fake(JSON.stringify({ text: "x" }));
    await new Transcriber({ axe: "axe", run: f.run }).transcribe({ ...audio, mime: "audio/ogg;codecs=opus" });
    expect(f.seen[0].args[1]).toMatch(/voice\.ogg$/);
  });

  it("an engine failure or a crash is an error result, and the copy is still deleted", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "t3671-"));
    const failed = await new Transcriber({ axe: "axe", run: fake(JSON.stringify({ error: "too long (301s or more; the limit is 300s)" })).run, tmp }).transcribe(audio);
    expect(failed).toEqual({ ok: false, status: 422, error: "Transcription failed: too long (301s or more; the limit is 300s)" });
    const crashed = await new Transcriber({ axe: "axe", run: fake(new Error("Error: no speech engine for linux/riscv64")).run, tmp }).transcribe(audio);
    expect(crashed).toEqual({ ok: false, status: 500, error: "Transcription failed: Error: no speech engine for linux/riscv64" });
    expect(readdirSync(tmp)).toEqual([]);
  });

  it("without a bundled axe it answers 404", async () => {
    expect(await new Transcriber({ axe: null }).transcribe(audio)).toMatchObject({ ok: false, status: 404 });
  });

  it("empty text is no speech, not an error", () => {
    expect(parseTranscript(JSON.stringify({ text: "" }))).toEqual({ ok: true, value: { text: "" } });
    expect(parseTranscript("not json")).toMatchObject({ ok: false, status: 500 });
  });
});

describe("validate.transcribe", () => {
  it("takes a bounded Opus recording and a known language", () => {
    expect(validate.transcribe(audio)[0]).toEqual(audio);
    expect(validate.transcribe({ ...audio, mime: "audio/ogg", language: "auto" })[0].language).toBe("auto");
  });
  it.each([
    ["no bytes", { ...audio, bytes: new Uint8Array() }],
    ["not bytes", { ...audio, bytes: [1, 2] }],
    ["over the limit", { ...audio, bytes: new Uint8Array((20 << 20) + 1) }],
    ["another type", { ...audio, mime: "video/webm" }],
    ["an unknown language", { ...audio, language: "fr" }],
    ["not an object", "x"],
  ])("refuses %s", (_, a) => {
    expect(() => validate.transcribe(a)).toThrow(InvalidPayload);
  });
});
