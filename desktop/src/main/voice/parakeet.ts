/**
 * Parakeet for voice input: the `axe-parakeet` helper inside the app
 * (tools/parakeet, which documents the protocol), started at the first
 * recording it transcribes and kept, its model loaded, for the next ones.
 * It ends with Desktop (its stdin closes) and after `IDLE_MS` without a
 * recording, to free its memory. Audio goes to it in memory only: a whole
 * recording (`transcribe`), or as it is recorded (`live`), and then text comes
 * back while the user speaks.
 */
import { spawn as nodeSpawn } from "node:child_process";
import type { Result } from "../../shared/ipc";
import type { Transcribed } from "../../shared/voice";
import { Steady } from "./steady";
import { CANCELLED, TRANSCRIBE_TIMEOUT_MS, type Child } from "./transcriber";

export type HelperChild = Child & {
  stdin: { write(s: string): unknown; end(): unknown; on(e: "error", f: (err: Error) => void): unknown } | null;
};
export type SpawnHelper = (bin: string, args: string[]) => HelperChild;
const spawnHelper: SpawnHelper = (bin, args) => nodeSpawn(bin, args, { stdio: ["pipe", "pipe", "ignore"] });

export const IDLE_MS = 5 * 60_000;
export const STOPPED = "Voice input stopped unexpectedly: nothing was added. Try again";
/** One second of audio per line. */
const CHUNK = 32_000;

type Event = { event?: unknown; id?: unknown; fixed?: unknown; text?: unknown; message?: unknown };
type OnText = (t: { fixed: string; text: string }) => void;
type Pending = { id: number; done: (r: Result<Transcribed>) => void; timer: NodeJS.Timeout | null; onText?: OnText };
/** A recording that goes on: `result` settles after `end`, or before it when it fails. */
export type LiveRecording = { audio(pcm: Uint8Array): void; end(): void; result: Promise<Result<Transcribed>> };

export class Parakeet {
  private child: HelperChild | null = null;
  private pending: Pending | null = null;
  private idle: NodeJS.Timeout | null = null;
  private next = 1;
  /** Why the helper says it is ending. */
  private why: string | null = null;

  constructor(private o: { bin: string; spawn?: SpawnHelper }) {}

  /** Transcribes 16 kHz mono 16-bit audio with the model in folder `dir`. */
  transcribe(dir: string, pcm: Uint8Array): Promise<Result<Transcribed>> {
    const r = this.open(dir);
    r.audio(pcm);
    r.end();
    return r.result;
  }

  /** The same for a recording that has just begun: `onText` gets the text so far. */
  live(dir: string, onText: OnText): LiveRecording {
    const steady = new Steady();
    return this.open(dir, ({ fixed, text }) => onText({ fixed, text: steady.next(fixed, text) }));
  }

  private open(dir: string, onText?: OnText): LiveRecording {
    // One transcription at a time: a new one ends the one before.
    this.cancel();
    const id = this.next++;
    const result = new Promise<Result<Transcribed>>((done) => (this.pending = { id, done, timer: null, onText }));
    this.warm(dir);
    const send = (c: { op: string; live?: true; pcm?: string }) => this.pending?.id === id && this.child?.stdin?.write(JSON.stringify({ ...c, id }) + "\n");
    send({ op: "start", ...(onText ? { live: true } : {}) });
    return {
      result,
      audio: (pcm) => {
        const b = Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength);
        for (let i = 0; i < b.length; i += CHUNK) send({ op: "audio", pcm: b.toString("base64", i, i + CHUNK) });
      },
      end: () => {
        if (this.pending?.id !== id) return;
        this.pending.timer = setTimeout(() => this.stop(), TRANSCRIBE_TIMEOUT_MS);
        send({ op: "end" });
      },
    };
  }

  /** Starts the helper, which loads the model. */
  warm(dir: string) {
    if (this.idle) clearTimeout(this.idle);
    this.idle = null;
    if (!this.child) this.start(dir);
    if (!this.pending) this.rest();
  }

  /** Drops the transcription in progress; the helper stays. */
  cancel(): boolean {
    if (!this.pending) return false;
    this.child?.stdin?.write(JSON.stringify({ op: "cancel", id: this.pending.id }) + "\n");
    this.finish({ ok: false, status: 499, error: CANCELLED });
    return true;
  }

  /** Ends the helper (the app quits, the model is removed, nobody dictates). */
  stop() {
    const c = this.child;
    if (c) this.ended(c);
    c?.stdin?.end();
    c?.kill("SIGTERM");
  }

  private start(dir: string) {
    this.why = null;
    let c: HelperChild;
    try {
      c = this.o.spawn ? this.o.spawn(this.o.bin, [dir]) : spawnHelper(this.o.bin, [dir]);
    } catch {
      return this.finish({ ok: false, status: 500, error: STOPPED });
    }
    this.child = c;
    let rest = "";
    c.stdout?.on("data", (b) => {
      const lines = (rest + String(b)).split("\n");
      rest = lines.pop() ?? "";
      for (const l of lines) if (this.child === c) this.heard(l);
    });
    // Writing to a helper that just died: its close says so.
    c.stdin?.on("error", () => {});
    c.on("error", () => this.ended(c));
    c.on("close", () => this.ended(c));
  }

  private heard(line: string) {
    let e: Event;
    try {
      e = JSON.parse(line) as Event;
    } catch {
      return;
    }
    const message = typeof e.message === "string" ? e.message : "no result";
    if (e.event === "error" && e.id === undefined) this.why = message;
    if (!this.pending || e.id !== this.pending.id) return;
    if (e.event === "final" && typeof e.text === "string") this.finish({ ok: true, value: { text: e.text.trim(), lang: "en" } });
    else if (e.event === "partial" && typeof e.fixed === "string" && typeof e.text === "string") this.pending.onText?.({ fixed: e.fixed, text: e.text });
    else if (e.event === "error") this.finish({ ok: false, status: 500, error: `Transcription failed: ${message}` });
  }

  private ended(c: HelperChild) {
    if (this.child !== c) return;
    this.child = null;
    this.finish({ ok: false, status: 500, error: this.why ? `Transcription failed: ${this.why}` : STOPPED });
    if (this.idle) clearTimeout(this.idle);
    this.idle = null;
  }

  private finish(r: Result<Transcribed>) {
    const p = this.pending;
    if (!p) return;
    this.pending = null;
    if (p.timer) clearTimeout(p.timer);
    this.rest();
    p.done(r);
  }

  private rest() {
    if (this.idle) clearTimeout(this.idle);
    this.idle = setTimeout(() => this.stop(), IDLE_MS);
    this.idle.unref?.();
  }
}
