/**
 * Transcriber: voice input's speech-to-text on this Mac. It writes the
 * recording to a private temp folder, runs the bundled `axe transcribe
 * <file> --json --language <l>` (SenseVoice-Small through sherpa-onnx, the
 * engine a node runs on voice messages; fetched once into
 * `~/.cache/axe/stt` on first use) and deletes the folder. No audio leaves
 * the machine and nothing is sent: the text goes back to the composer.
 */
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Result } from "../../shared/ipc";
import type { Transcribed, VoiceAudio } from "../../shared/voice";

/** Runs `axe` with `args`: its stdout, or a rejection with its stderr. */
export type RunAxe = (axe: string, args: string[], o: { timeoutMs: number }) => Promise<string>;

/** First use downloads the engine and the model (~180 MB): give it time. */
export const TRANSCRIBE_TIMEOUT_MS = 10 * 60_000;

export const runAxe: RunAxe = (axe, args, o) =>
  new Promise((res, rej) =>
    execFile(
      axe,
      args,
      { timeout: o.timeoutMs, maxBuffer: 1 << 20, env: { ...process.env, AXE_UPDATE_CHECK: "0" } },
      (err, out, errOut) => (err ? rej(new Error(String(errOut).trim().split("\n").pop() || err.message)) : res(String(out))),
    ),
  );

export class Transcriber {
  constructor(private o: { axe: string | null; run?: RunAxe; tmp?: string }) {}

  async transcribe(a: VoiceAudio): Promise<Result<Transcribed>> {
    if (!this.o.axe) return { ok: false, status: 404, error: "This build of Axe Desktop has no bundled axe to transcribe with" };
    const dir = await mkdtemp(join(this.o.tmp ?? tmpdir(), "axe-voice-"));
    try {
      const file = join(dir, a.mime.startsWith("audio/ogg") ? "voice.ogg" : "voice.webm");
      await writeFile(file, a.bytes, { mode: 0o600 });
      const out = await (this.o.run ?? runAxe)(this.o.axe, ["transcribe", file, "--json", "--language", a.language], { timeoutMs: TRANSCRIBE_TIMEOUT_MS });
      return parseTranscript(out);
    } catch (e) {
      return { ok: false, status: 500, error: `Transcription failed: ${e instanceof Error ? e.message : "unknown error"}` };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
}

/** `axe transcribe --json`'s transcript (`transcribe::Transcript`) as a result. */
export function parseTranscript(out: string): Result<Transcribed> {
  let t: { text?: unknown; error?: unknown; lang?: unknown; audio_secs?: unknown };
  try {
    t = JSON.parse(out);
  } catch {
    return { ok: false, status: 500, error: "Transcription failed: unreadable engine output" };
  }
  if (typeof t.text === "string") {
    const r: Transcribed = { text: t.text.trim() };
    if (typeof t.lang === "string") r.lang = t.lang;
    if (typeof t.audio_secs === "number") r.audioSecs = t.audio_secs;
    return { ok: true, value: r };
  }
  return { ok: false, status: 422, error: `Transcription failed: ${typeof t.error === "string" ? t.error : "no result"}` };
}
