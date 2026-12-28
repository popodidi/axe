import { afterEach, expect, it, vi } from "vitest";
import { nodeTransport, refusal } from "./node-transport";
import type { TerminalEnd } from "../../shared/terminal";

const text = (b: Uint8Array) => new TextDecoder().decode(b);
const bytes = (s: string) => new TextEncoder().encode(s);

class Socket {
  on = vi.fn((ev: string, cb: (...a: unknown[]) => void) => void (this.cbs[ev] = cb));
  cbs: Record<string, (...a: unknown[]) => void> = {};
  sent: string[] = [];
  send = (m: string | Uint8Array) => void this.sent.push(typeof m === "string" ? m : text(m));
  ping = vi.fn();
  pause = vi.fn();
  resume = vi.fn();
  close = vi.fn();
  terminate = vi.fn();
}

function setup(owner = false) {
  vi.useFakeTimers();
  const ws = new Socket();
  let shown = "";
  const ends: TerminalEnd[] = [];
  const shell = nodeTransport(() => ws as never, owner, { data: (b) => void (shown += text(b)), end: (e) => void ends.push(e) });
  return { ws, shell, ends, shown: () => shown };
}
afterEach(() => void vi.useRealTimers());

it("carries keys, sizes and output, and the exit code after the last output", () => {
  const { ws, shell, ends, shown } = setup();
  // Typed before the server answered: nothing is lost.
  shell.write(bytes("early"));
  ws.cbs.open();
  shell.resize({ cols: 90, rows: 20 });
  shell.write(new Uint8Array(70 * 1024).fill(97));
  expect(ws.sent.slice(0, 2)).toEqual(["early", '{"type":"resize","cols":90,"rows":20}']);
  // Each frame is below the server's 64 KiB.
  expect(ws.sent.slice(2).map((s) => s.length)).toEqual([32768, 32768, 6144]);
  ws.cbs.message(Buffer.from('{"type":"ready"}'), false);
  ws.cbs.message(Buffer.from('{"type":"exit","code":9}'), true);
  ws.cbs.message(Buffer.from('{"type":"exit","code":3}'), false);
  expect(ends).toEqual([]);
  ws.cbs.close(1000);
  expect(shown()).toBe('{"type":"exit","code":9}');
  expect(ends).toEqual([{ code: 3, signal: null }]);
});

it("says why the server ended it, and that a connection broke", () => {
  const a = setup();
  a.ws.cbs.open();
  a.ws.cbs.message(Buffer.from('{"type":"error","code":"node_lost","message":"the node disconnected"}'), false);
  a.ws.cbs.close(1001);
  expect(a.ends[0].message).toBe("The node disconnected.");
  const b = setup();
  b.ws.cbs.open();
  b.ws.cbs.close(1006);
  expect(b.ends).toEqual([{ code: null, signal: null, failed: true, message: "The connection to the server was lost." }]);
  const c = setup();
  c.ws.cbs.close(1006);
  expect(c.ends[0].message).toBe("The server could not be reached.");
});

it("gives a silent server up, not one that is only held back", () => {
  const { ws, shell, ends } = setup();
  ws.cbs.open();
  for (let i = 0; i < 10; i++) {
    vi.advanceTimersByTime(30_000);
    ws.cbs.ping();
  }
  // It hears from this side, also while nothing is typed.
  expect(ws.ping).toHaveBeenCalledTimes(10);
  shell.pause();
  vi.advanceTimersByTime(300_000);
  shell.resume();
  expect(ends).toEqual([]);
  vi.advanceTimersByTime(130_000);
  expect(ends[0].message).toBe("The connection to the server was lost.");
  expect(ws.terminate).toHaveBeenCalled();
});

it("ends an owner's shell when its access runs out, and no other", () => {
  for (const owner of [true, false]) {
    const { ws, ends } = setup(owner);
    ws.cbs.open();
    for (let i = 0; i < 24 * 120 + 1; i++) {
      vi.advanceTimersByTime(30_000);
      ws.cbs.ping();
    }
    expect(ends).toHaveLength(owner ? 1 : 0);
  }
});

it("closes for good, and does not wait for an answer for ever", () => {
  const { ws, shell, ends } = setup();
  shell.close();
  expect(ws.close).toHaveBeenCalledWith(1000);
  ws.cbs.close(1005);
  expect(ends).toEqual([]);
  const slow = setup();
  vi.advanceTimersByTime(30_000);
  expect(slow.ends[0].message).toBe("The server did not answer in time.");
});

it("says in plain words why the server refused", () => {
  expect(refusal(503, "node build is offline")).toBe("Node build is offline.");
  expect(refusal(404, "not found")).toContain("too old");
  expect(refusal(403, "tunnel.shell needs an API key of the owner with no narrower role")).toContain("your own API key");
  expect(refusal(502, "the tunnel's node did not open it: Node busy")).toBe("Node busy.");
  expect(refusal(500, "")).toBe("The server answered with HTTP 500.");
});
