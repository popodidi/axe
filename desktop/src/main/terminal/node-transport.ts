/**
 * A shell on a node, over the server's `GET /api/tunnels/dial`
 * (`crates/axe-server/src/server/tunnel_sessions.rs`): binary frames are the
 * terminal's bytes, text frames are control. Every end of the socket, the
 * app's own too, ends the shell and its owner token.
 */
import type { TerminalEnd } from "../../shared/terminal";
import type { WsLike } from "../client/client-bridge";
import type { TerminalTransport, TransportEvents } from "./transport";

/** Below the server's limit for one frame (64 KiB). */
const MAX_FRAME = 32 * 1024;
/** The server hears from this side at least this often. */
const PING_MS = 30_000;
/** A server silent this long is gone (it pings every 30 s). */
const LOST_MS = 90_000;
const OPEN_MS = 30_000;
/** How long an owner token works (`iam::SHELL_TTL`). */
const OWNER_MS = 24 * 60 * 60_000;

const LOST = "The connection to the server was lost.";

/** The server's words as a sentence. */
const sentence = (s: string) => s.charAt(0).toUpperCase() + s.slice(1).replace(/\.$/, "") + ".";

/** Why the server opened no shell. */
export function refusal(status: number, error: string): string {
  if (status === 404) return "This server is too old for a shell on a node. Update it.";
  if (status === 401 || error.startsWith("tunnel.shell ")) return "A shell on a node needs your own API key. Sign in with it in Settings.";
  return sentence(error.replace(/^the tunnel's node did not open it: /, "") || `the server answered with HTTP ${status}`);
}

export function nodeTransport(dial: () => WsLike, owner: boolean, on: TransportEvents): TerminalTransport {
  let end: TerminalEnd | null = null;
  let over = false;
  let open = false;
  let paused = false;
  /** Typed before the shell is there. */
  let early: (string | Uint8Array)[] = [];
  let heard = Date.now();
  const born = heard;

  const finish = (message: string) => {
    if (over) return;
    over = true;
    clearInterval(beat);
    clearTimeout(opening);
    on.end(end ?? { code: null, signal: null, failed: true, message });
  };
  const drop = (message: string) => {
    finish(message);
    ws?.terminate?.();
  };
  const beat = setInterval(() => {
    if (owner && Date.now() - born > OWNER_MS) drop("Owner access lasts 24 hours at most.");
    else if (!paused && Date.now() - heard > LOST_MS) drop(LOST);
    else if (open) ws?.ping?.();
  }, PING_MS);
  const opening = setTimeout(() => drop("The server did not answer in time."), OPEN_MS);

  let ws: WsLike | null = null;
  try {
    ws = dial();
  } catch {
    queueMicrotask(() => finish(LOST));
  }
  const hear = () => void (heard = Date.now());
  ws?.on("open", () => {
    open = true;
    hear();
    clearTimeout(opening);
    for (const m of early) ws.send?.(m);
    early = [];
  });
  ws?.on("ping", hear);
  ws?.on("pong", hear);
  ws?.on("message", (data, binary) => {
    hear();
    if (over) return;
    if (binary) return on.data(data as Uint8Array);
    let c: { type?: unknown; code?: unknown; signal?: unknown; message?: unknown };
    try {
      c = JSON.parse(String(data));
    } catch {
      return;
    }
    const number = (v: unknown) => (typeof v === "number" ? v : null);
    if (c?.type === "exit") end = { code: number(c.code), signal: number(c.signal) };
    else if (c?.type === "error") end ??= { code: null, signal: null, failed: true, message: sentence(String(c.message ?? "")) };
  });
  ws?.on("unexpected-response", (req, res) => {
    let body = "";
    res.setEncoding("utf8");
    res.on("data", (d: string) => (body.length < 4096 ? (body += d) : req.destroy()));
    const done = () => {
      let error = "";
      try {
        error = String((JSON.parse(body) as { error?: unknown }).error ?? "");
      } catch {
        // Not the server's own answer.
      }
      drop(refusal(res.statusCode ?? 0, error));
      req.destroy();
    };
    res.on("end", done).on("error", done);
  });
  ws?.on("error", () => {});
  ws?.on("close", () => finish(open ? LOST : "The server could not be reached."));

  const send = (m: string | Uint8Array) => {
    if (over) return;
    if (open) ws?.send?.(m);
    else early.push(m);
  };
  return {
    write(bytes) {
      for (let at = 0; at < bytes.byteLength; at += MAX_FRAME) send(bytes.subarray(at, at + MAX_FRAME));
    },
    resize: ({ cols, rows }) => send(JSON.stringify({ type: "resize", cols, rows })),
    pause() {
      paused = true;
      ws?.pause?.();
    },
    resume() {
      paused = false;
      hear();
      ws?.resume?.();
    },
    close() {
      if (over) return;
      over = true;
      clearInterval(beat);
      clearTimeout(opening);
      ws?.resume?.();
      ws?.close(1000);
    },
  };
}
