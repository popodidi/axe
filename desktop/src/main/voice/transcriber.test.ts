/** Transcriber and LocalStt against a stub `axe` (a shell script standing in
 * for the bundled binary): the recording on a private temp copy, its JSON
 * read back, the copy always deleted; cancel kills the child; this Mac's
 * models listed, downloaded with progress, cancelled and removed; and the
 * IPC validators in front of them. */
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { InvalidPayload, validate } from "../../shared/ipc";
import { MAX_LIVE_CHUNK } from "../../shared/voice";
import { CANCELLED, LocalStt, parseTranscript, Transcriber } from "./transcriber";

const audio = { bytes: new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 9, 9]), mime: "audio/webm;codecs=opus", language: "en" as const };

/** A stub `axe`: logs its arguments (and, for `transcribe`, the file's
 * bytes and mode) to `log`, then runs `body` (sh). */
function stub(body: string) {
  const dir = mkdtempSync(join(tmpdir(), "t3780-axe-"));
  const axe = join(dir, "axe");
  const log = join(dir, "log");
  writeFileSync(
    axe,
    `#!/bin/sh
printf '%s\\n' "$*" >> "${log}"
if [ "$1" = transcribe ]; then od -An -tu1 "$2" | tr -s ' \\n' ' ' >> "${log}"; echo >> "${log}"; stat -c %a "$2" 2>/dev/null >> "${log}" || stat -f %Lp "$2" >> "${log}"; fi
${body}
`,
  );
  chmodSync(axe, 0o755);
  return { axe, lines: () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []) };
}

const LIST = JSON.stringify({
  configured: null,
  active: "sensevoice-small",
  default: "sensevoice-small",
  cache: "/x",
  models: [
    { id: "sensevoice-small", label: "SenseVoice Small", blurb: "b", size_bytes: 0, languages: ["zh", "en"], dir: "/x/sense", status: "installed" },
    { id: "whisper-small", label: "Whisper Small", blurb: "b", size_bytes: 190_000_000, status: "not_installed" },
    { id: "apple-speech", label: "Apple Speech", blurb: "b", size_bytes: 19_000, status: "not_installed" },
  ],
});

describe("Transcriber", () => {
  it("runs the bundled axe with the model on a private copy and returns the text", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "t3780-"));
    const s = stub(`echo '${JSON.stringify({ text: " hello there ", lang: "en", audio_secs: 2.5 })}'`);
    const r = await new Transcriber({ axe: s.axe, tmp }).transcribe({ ...audio, model: "whisper-small" });
    expect(r).toEqual({ ok: true, value: { text: "hello there", lang: "en", audioSecs: 2.5 } });
    const [args, bytes, mode] = s.lines();
    expect(args).toMatch(/^transcribe \S+voice\.webm --json --language en --model whisper-small$/);
    expect(bytes.trim()).toBe([...audio.bytes].join(" "));
    expect(mode).toBe("600");
    // The copy and its folder are gone.
    expect(readdirSync(tmp)).toEqual([]);
  });

  it("an Ogg recording keeps its extension; no model passes none", async () => {
    const s = stub(`echo '{"text":"x"}'`);
    await new Transcriber({ axe: s.axe }).transcribe({ ...audio, mime: "audio/ogg;codecs=opus" });
    expect(s.lines()[0]).toMatch(/voice\.ogg --json --language en$/);
  });

  it("an engine failure or a refusal is an error result, and the copy is still deleted", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "t3780-"));
    const failed = await new Transcriber({ axe: stub(`echo '{"error":"too long (301s or more; the limit is 300s)"}'`).axe, tmp }).transcribe(audio);
    expect(failed).toEqual({ ok: false, status: 422, error: "Transcription failed: too long (301s or more; the limit is 300s)" });
    const refused = await new Transcriber({ axe: stub(`echo 'error: speech model "whisper-small" is not installed (axe stt install whisper-small)' >&2; exit 1`).axe, tmp }).transcribe(audio);
    expect(refused).toEqual({ ok: false, status: 500, error: 'Transcription failed: speech model "whisper-small" is not installed (axe stt install whisper-small)' });
    expect(readdirSync(tmp)).toEqual([]);
  });

  it("cancel kills the axe child and answers cancelled", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "t3780-"));
    const s = stub("exec sleep 30");
    const t = new Transcriber({ axe: s.axe, tmp });
    expect(t.cancel()).toBe(false);
    const p = t.transcribe(audio);
    await vi.waitFor(() => expect(s.lines().length).toBeGreaterThan(2));
    const started = Date.now();
    expect(t.cancel()).toBe(true);
    expect(await p).toEqual({ ok: false, status: 499, error: CANCELLED });
    expect(Date.now() - started).toBeLessThan(5000);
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

describe("LocalStt", () => {
  const listing = (install = "") => stub(`case "$1 $2" in "stt list") echo '${LIST}';; "stt install") ${install};; "stt rm") echo "$3: removed";; esac`);

  it("lists this Mac's models; voice input takes the setting, else the default", async () => {
    const s = listing();
    let setting: string | null = null;
    const l = new LocalStt({ axe: s.axe, setting: () => setting });
    const v = await l.view();
    if (!v.ok) throw new Error(v.error);
    expect(v.value.models.map((m) => [m.id, m.status, m.sizeBytes])).toEqual([
      ["sensevoice-small", "installed", 0],
      ["whisper-small", "not_installed", 190_000_000],
      ["apple-speech", "not_installed", 19_000],
    ]);
    expect(v.value.models[0].languages).toEqual(["zh", "en"]);
    expect(v.value).toMatchObject({ setting: null, voiceModel: "sensevoice-small" });
    expect(s.lines()[0]).toBe("stt list --local --json");
    expect(await l.dir("sensevoice-small")).toBe("/x/sense");
    expect(await l.dir("whisper-small")).toBeNull();
    setting = "apple-speech";
    expect(await l.view()).toMatchObject({ value: { voiceModel: "apple-speech" } });
    // One this Mac cannot run.
    setting = "gone";
    expect(await l.view()).toMatchObject({ value: { voiceModel: "sensevoice-small" } });
  });

  it("says when a model was downloaded, and before one is removed", async () => {
    const s = listing("true");
    const [installed, removing] = [vi.fn(), vi.fn()];
    const l = new LocalStt({ axe: s.axe, setting: () => null, installed, removing });
    l.install("sensevoice-small");
    await vi.waitFor(() => expect(installed).toHaveBeenCalledWith("sensevoice-small", "/x/sense"));
    await l.remove("sensevoice-small");
    expect(removing).toHaveBeenCalledWith("sensevoice-small");
  });

  it("downloads with progress, once at a time, and reports a failure", async () => {
    const s = listing(`echo '{"model":"whisper-small","status":"downloading","downloaded_bytes":0,"total_bytes":190000000}'; sleep 0.3; echo '{"model":"whisper-small","status":"downloading","downloaded_bytes":95000000,"total_bytes":190000000}'; sleep 0.3; echo '{"model":"whisper-small","status":"error","error":"sha256 mismatch"}'; exit 1`);
    const changed = vi.fn();
    const l = new LocalStt({ axe: s.axe, setting: () => null, changed });
    expect(l.install("whisper-small")).toEqual({ ok: true, value: null });
    expect(l.install("whisper-small")).toEqual({ ok: true, value: null });
    await vi.waitFor(async () => {
      const v = await l.view();
      expect(v.ok && v.value.models[1]).toMatchObject({ status: "downloading", downloaded: 95_000_000, total: 190_000_000 });
    });
    await vi.waitFor(async () => {
      const v = await l.view();
      expect(v.ok && v.value.models[1]).toMatchObject({ status: "error", error: "sha256 mismatch" });
    });
    expect(changed).toHaveBeenCalled();
    expect(s.lines().filter((x) => x.startsWith("stt install"))).toEqual(["stt install whisper-small --local --json"]);
  });

  it("cancel kills the download child and leaves the model not installed, no error", async () => {
    const s = listing(`echo '{"model":"whisper-small","status":"downloading","downloaded_bytes":1,"total_bytes":190000000}'; exec sleep 30`);
    const l = new LocalStt({ axe: s.axe, setting: () => null });
    expect(l.cancel("whisper-small")).toMatchObject({ ok: false, status: 409 });
    l.install("whisper-small");
    await vi.waitFor(async () => {
      const v = await l.view();
      expect(v.ok && v.value.models[1].status).toBe("downloading");
    });
    expect(await l.remove("whisper-small")).toMatchObject({ ok: false, status: 409 });
    expect(l.cancel("whisper-small")).toEqual({ ok: true, value: null });
    await vi.waitFor(async () => {
      const v = await l.view();
      expect(v.ok && v.value.models[1]).toMatchObject({ status: "not_installed" });
      expect(v.ok && v.value.models[1].error).toBeUndefined();
    });
  });

  it("removes a model with the bundled axe", async () => {
    const s = listing();
    const l = new LocalStt({ axe: s.axe, setting: () => null });
    expect(await l.remove("whisper-small")).toEqual({ ok: true, value: null });
    expect(s.lines()).toContain("stt rm whisper-small --local");
  });

  it("without a bundled axe it answers 404", async () => {
    const l = new LocalStt({ axe: null, setting: () => null });
    expect(await l.view()).toMatchObject({ ok: false, status: 404 });
    expect(l.install("whisper-small")).toMatchObject({ ok: false, status: 404 });
  });
});

describe("validate.transcribe", () => {
  it("takes a bounded Opus recording and a known language", () => {
    expect(validate.transcribe(audio)[0]).toEqual(audio);
    expect(validate.transcribe({ ...audio, mime: "audio/ogg", language: "auto" })[0].language).toBe("auto");
    const raw = { ...audio, mime: "audio/pcm;rate=16000", model: "parakeet-tdt-0.6b-v2" };
    expect(validate.transcribe(raw)[0]).toEqual(raw);
  });
  it.each([
    ["no bytes", { ...audio, bytes: new Uint8Array() }],
    ["not bytes", { ...audio, bytes: [1, 2] }],
    ["over the limit", { ...audio, bytes: new Uint8Array((20 << 20) + 1) }],
    ["another type", { ...audio, mime: "video/webm" }],
    ["another rate of raw audio", { ...audio, mime: "audio/pcm;rate=44100" }],
    ["a model that is no id", { ...audio, model: "../x" }],
    ["an unknown language", { ...audio, language: "fr" }],
    ["not an object", "x"],
  ])("refuses %s", (_, a) => {
    expect(() => validate.transcribe(a)).toThrow(InvalidPayload);
  });
});

describe("validate live audio", () => {
  const id = "0b7c9a52-live";
  it("takes a recording's id and a bounded chunk of 16-bit audio", () => {
    expect(validate.liveAudio(id, new Uint8Array(3200))).toEqual([id, new Uint8Array(3200)]);
    for (const bad of ["", "short", "../../x-long-enough", 7, null]) expect(() => validate.liveId(bad)).toThrow(InvalidPayload);
    for (const bad of [new Uint8Array(), new Uint8Array(3), new Uint8Array(MAX_LIVE_CHUNK + 2), [1, 2], "x"]) expect(() => validate.liveAudio(id, bad)).toThrow(InvalidPayload);
  });
});

describe("validate speech models", () => {
  it("takes model ids and node names only", () => {
    expect(validate.sttModel("whisper-large-v3-turbo")).toEqual(["whisper-large-v3-turbo"]);
    expect(validate.setNodeStt("macbook-pro-2", null)).toEqual(["macbook-pro-2", null]);
    expect(validate.nodeSttModel("gpu.1", "whisper-small")).toEqual(["gpu.1", "whisper-small"]);
    for (const bad of ["", "../x", "Whisper", "a b", 3, null]) expect(() => validate.sttModel(bad)).toThrow(InvalidPayload);
    for (const bad of ["", "../x", "a/b", "x".repeat(65)]) expect(() => validate.nodeStt(bad)).toThrow(InvalidPayload);
  });
});
