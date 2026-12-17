/**
 * Voice input's speech-to-text on this Mac, through the bundled `axe`:
 *
 * - `Transcriber` writes the recording to a private temp folder, runs
 *   `axe transcribe <file> --json --language <l> --model <id>` and deletes
 *   the folder. Cancel kills that child (`axe` then kills its engine). A
 *   model not installed is refused by `axe`, never downloaded: the composer
 *   asks first (the first-use picker).
 * - `LocalStt` lists, downloads (with progress; cancel kills the child,
 *   which leaves no partial files), and removes this Mac's models with
 *   `axe stt … --local`. They share `~/.cache/axe/stt` with a node on this
 *   Mac, so nothing is fetched twice.
 *
 * No audio leaves the machine and nothing is sent: the text goes back to
 * the composer.
 */
import { spawn as nodeSpawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Result } from "../../shared/ipc";
import { DEFAULT_STT_MODEL, sttFrom, type LocalStt as LocalSttView, type SttView } from "../../shared/stt";
import type { Transcribed, VoiceAudio } from "../../shared/voice";

/** What Main needs of a child process (`node:child_process` `spawn`). */
export type Child = {
  stdout: { on(e: "data", f: (b: Buffer | string) => void): unknown } | null;
  stderr: { on(e: "data", f: (b: Buffer | string) => void): unknown } | null;
  on(e: "close", f: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  on(e: "error", f: (err: Error) => void): unknown;
  kill(signal?: NodeJS.Signals): boolean;
};
export type Spawn = (cmd: string, args: string[]) => Child;

export const spawnAxe: Spawn = (cmd, args) =>
  nodeSpawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, AXE_UPDATE_CHECK: "0" } });

/** The engine takes at most five minutes of audio; a large model on a slow Mac takes a while. */
export const TRANSCRIBE_TIMEOUT_MS = 10 * 60_000;
/** `axe stt list|rm --local`: local disk only. */
export const LIST_TIMEOUT_MS = 30_000;

/** A running `axe`: its stdout (each line to `onLine` as it comes) and a kill. */
export function runAxe(
  spawn: Spawn,
  axe: string,
  args: string[],
  o: { timeoutMs?: number; onLine?: (line: string) => void } = {},
): { done: Promise<{ code: number | null; out: string; err: string; killed: boolean }>; kill: () => void } {
  let child: Child;
  let killed = false;
  let out = "";
  let err = "";
  let pending = "";
  const done = new Promise<{ code: number | null; out: string; err: string; killed: boolean }>((res) => {
    try {
      child = spawn(axe, args);
    } catch (e) {
      return res({ code: null, out: "", err: e instanceof Error ? e.message : String(e), killed: false });
    }
    const timer = o.timeoutMs ? setTimeout(() => ((killed = true), child.kill("SIGTERM")), o.timeoutMs) : null;
    child.stdout?.on("data", (b) => {
      const s = String(b);
      out += s;
      if (!o.onLine) return;
      pending += s;
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      for (const l of lines) if (l.trim()) o.onLine(l);
    });
    child.stderr?.on("data", (b) => {
      err = (err + String(b)).slice(-4096);
    });
    child.on("error", (e) => {
      if (timer) clearTimeout(timer);
      res({ code: null, out, err: e.message, killed });
    });
    child.on("close", (code) => {
      if (timer) clearTimeout(timer);
      if (o.onLine && pending.trim()) o.onLine(pending);
      res({ code, out, err, killed });
    });
  });
  return {
    done,
    kill: () => {
      killed = true;
      child?.kill("SIGTERM");
    },
  };
}

/** The last line of a failed `axe`'s stderr (its error), without the `error:` prefix. */
const lastLine = (err: string, code: number | null) => err.trim().split("\n").pop()?.replace(/^error:\s*/, "") || `axe exited with ${code ?? "a signal"}`;

export const CANCELLED = "Transcription cancelled";

export class Transcriber {
  private current: (() => void) | null = null;

  constructor(private o: { axe: string | null; spawn?: Spawn; tmp?: string; model?: () => Promise<string> }) {}

  async transcribe(a: VoiceAudio): Promise<Result<Transcribed>> {
    if (!this.o.axe) return { ok: false, status: 404, error: "This build of Axe Desktop has no bundled axe to transcribe with" };
    const dir = await mkdtemp(join(this.o.tmp ?? tmpdir(), "axe-voice-"));
    try {
      const file = join(dir, a.mime.startsWith("audio/ogg") ? "voice.ogg" : "voice.webm");
      await writeFile(file, a.bytes, { mode: 0o600 });
      const model = this.o.model ? await this.o.model() : null;
      const args = ["transcribe", file, "--json", "--language", a.language, ...(model ? ["--model", model] : [])];
      // One transcription at a time: a new one ends the one before.
      this.current?.();
      const run = runAxe(this.o.spawn ?? spawnAxe, this.o.axe, args, { timeoutMs: TRANSCRIBE_TIMEOUT_MS });
      this.current = run.kill;
      const r = await run.done;
      if (this.current === run.kill) this.current = null;
      if (r.killed) return { ok: false, status: 499, error: CANCELLED };
      if (r.code !== 0) return { ok: false, status: 500, error: `Transcription failed: ${lastLine(r.err, r.code)}` };
      return parseTranscript(r.out);
    } catch (e) {
      return { ok: false, status: 500, error: `Transcription failed: ${e instanceof Error ? e.message : "unknown error"}` };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  /** Kills the transcription in progress (the composer's ✕ or Esc). */
  cancel(): boolean {
    const k = this.current;
    this.current = null;
    k?.();
    return k !== null;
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

const NO_AXE = { ok: false, status: 404, error: "This build of Axe Desktop has no bundled axe" } as const;

type Install = { downloaded: number; total: number; kill: () => void; cancelled: boolean };

/** This Mac's speech models (`axe stt … --local`), and voice input's pick. */
export class LocalStt {
  private installs = new Map<string, Install>();
  /** A failed download's error, until the next try or a removal. */
  private errors = new Map<string, string>();

  constructor(
    private o: {
      axe: string | null;
      spawn?: Spawn;
      /** The Settings choice (`AppSettings.sttModel`). */
      setting: () => string | null;
      /** This Mac's node (the active profile's enrolled node) and its model, when the server answers. */
      nodeModel?: () => Promise<{ node: string; model: string } | null>;
      /** A download moved on or ended (the renderer re-reads). */
      changed?: () => void;
    },
  ) {}

  /** The models this Mac supports, with downloads in progress, and voice input's model. */
  async view(): Promise<Result<LocalSttView>> {
    if (!this.o.axe) return NO_AXE;
    const r = await runAxe(this.o.spawn ?? spawnAxe, this.o.axe, ["stt", "list", "--local", "--json"], { timeoutMs: LIST_TIMEOUT_MS }).done;
    if (r.code !== 0) return { ok: false, status: 500, error: `Could not list speech models: ${lastLine(r.err, r.code)}` };
    let v: SttView | null = null;
    try {
      v = sttFrom(JSON.parse(r.out));
    } catch {
      // Below.
    }
    if (!v) return { ok: false, status: 500, error: "Could not list speech models: unreadable output" };
    for (const m of v.models) {
      const i = this.installs.get(m.id);
      if (i && m.status !== "installed") Object.assign(m, { status: "downloading", downloaded: i.downloaded, total: i.total || m.sizeBytes });
      else if (this.errors.has(m.id) && m.status !== "installed") Object.assign(m, { status: "error", error: this.errors.get(m.id) });
    }
    const supported = (id: string | null | undefined) => !!id && v.models.some((m) => m.id === id);
    const setting = this.o.setting();
    let voiceModel = v.default;
    let follows: string | null = null;
    if (supported(setting)) voiceModel = setting!;
    else {
      const n = await this.o.nodeModel?.().catch(() => null);
      if (n && supported(n.model)) {
        voiceModel = n.model;
        follows = n.node;
      }
    }
    return { ok: true, value: { ...v, configured: setting, active: voiceModel, setting, voiceModel, follows } };
  }

  /** Voice input's model: the Settings choice, else this Mac's node's, else the default. */
  async voiceModel(): Promise<string> {
    const v = await this.view();
    return v.ok ? v.value.voiceModel : (this.o.setting() ?? DEFAULT_STT_MODEL);
  }

  /** Starts downloading model `id` (a second call while it runs is a no-op). */
  install(id: string): Result<null> {
    const axe = this.o.axe;
    if (!axe) return NO_AXE;
    if (this.installs.has(id)) return { ok: true, value: null };
    this.errors.delete(id);
    let failed: string | null = null;
    const i: Install = { downloaded: 0, total: 0, kill: () => {}, cancelled: false };
    let last = 0;
    const run = runAxe(this.o.spawn ?? spawnAxe, axe, ["stt", "install", id, "--local", "--json"], {
      onLine: (line) => {
        let e: { status?: unknown; downloaded_bytes?: unknown; total_bytes?: unknown; error?: unknown };
        try {
          e = JSON.parse(line);
        } catch {
          return;
        }
        if (e.status === "downloading") {
          i.downloaded = typeof e.downloaded_bytes === "number" ? e.downloaded_bytes : i.downloaded;
          i.total = typeof e.total_bytes === "number" ? e.total_bytes : i.total;
          // About once a second (the CLI's own pace), not per chunk.
          const now = Date.now();
          if (now - last >= 500) {
            last = now;
            this.o.changed?.();
          }
        } else if (e.status === "error") failed = typeof e.error === "string" ? e.error : "download failed";
      },
    });
    i.kill = () => {
      i.cancelled = true;
      run.kill();
    };
    this.installs.set(id, i);
    this.o.changed?.();
    void run.done.then((r) => {
      this.installs.delete(id);
      if (!i.cancelled && r.code !== 0) this.errors.set(id, failed ?? lastLine(r.err, r.code));
      this.o.changed?.();
    });
    return { ok: true, value: null };
  }

  /** Stops model `id`'s download: the child is killed and leaves no partial files. */
  cancel(id: string): Result<null> {
    const i = this.installs.get(id);
    if (!i) return { ok: false, status: 409, error: `${id} is not downloading` };
    i.kill();
    return { ok: true, value: null };
  }

  /** Removes model `id` from this Mac (and its engine when no other model uses it). */
  async remove(id: string): Promise<Result<null>> {
    const axe = this.o.axe;
    if (!axe) return NO_AXE;
    if (this.installs.has(id)) return { ok: false, status: 409, error: `${id} is downloading: cancel it first` };
    const r = await runAxe(this.o.spawn ?? spawnAxe, axe, ["stt", "rm", id, "--local"], { timeoutMs: LIST_TIMEOUT_MS }).done;
    this.errors.delete(id);
    this.o.changed?.();
    return r.code === 0 ? { ok: true, value: null } : { ok: false, status: 409, error: lastLine(r.err, r.code) };
  }

  /** Kills every download (the app is quitting). */
  stop() {
    for (const i of this.installs.values()) i.kill();
  }
}
