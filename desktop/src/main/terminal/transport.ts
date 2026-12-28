/**
 * How Main reaches a shell. The session above it (`terminal-manager.ts`) knows
 * nothing of where the shell runs.
 */
import { spawn } from "node:child_process";
import type { TerminalEnd, TerminalSize } from "../../shared/terminal";

export type TransportEvents = {
  data(bytes: Uint8Array): void;
  /** Once, after all data. */
  end(end: TerminalEnd): void;
};

export interface TerminalTransport {
  write(bytes: Uint8Array): void;
  resize(size: TerminalSize): void;
  /** Holds the output back: the shell waits. */
  pause(): void;
  resume(): void;
  /** Ends the shell and what it started. */
  close(): void;
}

const BYTES = 0;
const CONTROL = 1;
const HEAD = 5;
/** Below the helper's limit for one frame. */
const MAX_FRAME = 512 * 1024;

export function frame(kind: number, payload: Uint8Array): Buffer {
  const out = Buffer.allocUnsafe(HEAD + payload.byteLength);
  out.writeUInt8(kind, 0);
  out.writeUInt32BE(payload.byteLength, 1);
  out.set(payload, HEAD);
  return out;
}

/** Cuts a byte stream into the helper's frames (`crates/axe-node/src/pty.rs`). */
export class FrameReader {
  private rest: Buffer = Buffer.alloc(0);

  /** The complete frames so far: neighbouring terminal bytes come as one. */
  push(chunk: Buffer): { bytes: Buffer | null; control: unknown[] } {
    let buf = this.rest.length ? Buffer.concat([this.rest, chunk]) : chunk;
    const bytes: Buffer[] = [];
    const control: unknown[] = [];
    while (buf.length >= HEAD) {
      const end = HEAD + buf.readUInt32BE(1);
      if (buf.length < end) break;
      const payload = buf.subarray(HEAD, end);
      if (buf[0] === BYTES) bytes.push(payload);
      else control.push(JSON.parse(payload.toString("utf8")));
      buf = buf.subarray(end);
    }
    this.rest = buf;
    return { bytes: bytes.length ? Buffer.concat(bytes) : null, control };
  }
}

const FAILED: TerminalEnd = { code: null, signal: null, failed: true };

/** No shell to be had: the build has no `axe` of its own, or as `message` says. */
export function failedTransport(on: TransportEvents, message?: string): TerminalTransport {
  queueMicrotask(() => on.end({ ...FAILED, ...(message && { message }) }));
  const none = () => {};
  return { write: none, resize: none, pause: none, resume: none, close: none };
}

/** A shell on this computer: the bundled `axe pty --stdio`. It ends with its input, so also when the app is gone. */
export function localTransport(axe: string, size: TerminalSize, on: TransportEvents): TerminalTransport {
  const child = spawn(axe, ["pty", "--stdio", "--cols", String(size.cols), "--rows", String(size.rows)], { stdio: ["pipe", "pipe", "ignore"] });
  const reader = new FrameReader();
  let end: TerminalEnd = FAILED;
  let over = false;
  const finish = () => {
    if (over) return;
    over = true;
    on.end(end);
  };
  child.stdout.on("data", (chunk: Buffer) => {
    if (over) return;
    const { bytes, control } = reader.push(chunk);
    if (bytes) on.data(bytes);
    for (const c of control as { type?: string; code?: number; signal?: number }[]) {
      if (c.type === "exit") end = { code: c.code ?? null, signal: c.signal ?? null };
    }
  });
  // It is gone: `close` says so.
  child.stdin.on("error", () => {});
  child.on("error", finish);
  child.on("close", finish);
  const control = (c: object) => child.stdin.write(frame(CONTROL, Buffer.from(JSON.stringify(c))));
  return {
    write(bytes) {
      for (let at = 0; at < bytes.byteLength; at += MAX_FRAME) child.stdin.write(frame(BYTES, bytes.subarray(at, at + MAX_FRAME)));
    },
    resize: ({ cols, rows }) => void control({ type: "resize", cols, rows }),
    pause: () => void child.stdout.pause(),
    resume: () => void child.stdout.resume(),
    close() {
      child.stdin.end();
      // Nobody reads on: the last output must not hold the shell up.
      child.stdout.resume();
    },
  };
}
