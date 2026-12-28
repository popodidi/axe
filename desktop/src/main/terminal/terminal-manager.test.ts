import { describe, expect, it } from "vitest";
import type { TerminalNews, TerminalSize, TerminalSource } from "../../shared/terminal";
import { Replay, REPLAY_BYTES } from "./replay";
import { TerminalManager } from "./terminal-manager";
import { FrameReader, frame, type TerminalTransport, type TransportEvents } from "./transport";

const text = (b: Uint8Array) => new TextDecoder().decode(b);
const bytes = (s: string) => new TextEncoder().encode(s);
const SIZE = { cols: 80, rows: 24 };
const LOCAL = { source: "local" } as const;
const NODE = { source: "node", nodeId: "build-box" } as const;
const start = (after: string | null = null, source: TerminalSource = LOCAL, owner = false) => ({ op: "start", source, owner, after, size: SIZE }) as const;
const idOf = (n: TerminalNews) => (n.type === "screen" && n.screen?.sessionId) || null;

class Shell implements TerminalTransport {
  typed = "";
  sizes: TerminalSize[] = [];
  paused = false;
  closed = false;
  constructor(readonly on: TransportEvents) {}
  write = (b: Uint8Array) => void (this.typed += text(b));
  resize = (s: TerminalSize) => void this.sizes.push(s);
  pause = () => void (this.paused = true);
  resume = () => void (this.paused = false);
  close = () => void (this.closed = true);
}

function setup() {
  const shells: Shell[] = [];
  const manager = new TerminalManager((_source, _owner, _size, on) => {
    const s = new Shell(on);
    shells.push(s);
    return s;
  });
  const viewer = (id: number) => {
    const news: TerminalNews[] = [];
    return { id, news, send: (n: TerminalNews) => void news.push(n), last: () => news[news.length - 1] };
  };
  return { manager, shells, viewer };
}

describe("the shells of the terminal panes", () => {
  it("starts one only when asked, and shows it to every view of the pane", () => {
    const { manager, shells, viewer } = setup();
    const canvas = viewer(1);
    manager.call("p/pane_1", canvas, { op: "attach", size: SIZE });
    expect(canvas.news).toEqual([{ type: "screen", screen: null }]);
    expect(shells).toHaveLength(0);
    manager.call("p/pane_1", canvas, start());
    shells[0].on.data(bytes("hello"));
    // A click that comes twice is one shell.
    manager.call("p/pane_1", canvas, start());
    expect(shells).toHaveLength(1);

    const popped = viewer(2);
    manager.call("p/pane_1", popped, { op: "attach", size: { cols: 100, rows: 30 } });
    const first = popped.news[0];
    expect(first.type === "screen" && text(first.screen!.data)).toBe("hello");
    // The shell has the size of the view used last, and the others follow.
    expect(shells[0].sizes).toEqual([{ cols: 100, rows: 30 }]);
    expect(canvas.last()).toEqual({ type: "size", size: { cols: 100, rows: 30 } });
    const id = idOf(first)!;
    // Both would answer a program's question: the one used last does.
    manager.call("p/pane_1", canvas, { op: "write", to: id, data: bytes("no") });
    manager.call("p/pane_1", popped, { op: "write", to: id, data: bytes("yes") });
    expect(shells[0].typed).toBe("yes");
    manager.call("p/pane_1", popped, { op: "detach" });
    expect(shells[0].sizes.at(-1)).toEqual(SIZE);
    expect(shells[0].closed).toBe(false);
  });

  it("keeps what was on its way to the last shell from the next one", () => {
    const { manager, shells, viewer } = setup();
    const canvas = viewer(1);
    manager.call("p/pane_1", canvas, { op: "attach", size: SIZE });
    manager.call("p/pane_1", canvas, start());
    const id = idOf(canvas.last())!;
    manager.call("p/pane_1", canvas, start(id, NODE));
    manager.call("p/pane_1", canvas, { op: "write", to: id, data: bytes("late") });
    manager.call("p/pane_1", canvas, { op: "write", to: idOf(canvas.last())!, data: bytes("new") });
    expect(shells.map((s) => s.typed)).toEqual(["", "new"]);
  });

  it("ends a shell with its pane, and only that one", () => {
    const { manager, shells, viewer } = setup();
    for (const key of ["p/pane_1", "p/pane_2", "q/pane_1"]) {
      manager.call(key, viewer(1), { op: "attach", size: SIZE });
      manager.call(key, viewer(1), start());
    }
    manager.reconcile("p", new Set(["pane_2"]));
    expect(shells.map((s) => s.closed)).toEqual([true, false, false]);
    manager.forget(1);
    expect(shells.map((s) => s.closed)).toEqual([true, false, false]);
    manager.closeAll();
    expect(shells.map((s) => s.closed)).toEqual([true, true, true]);
  });

  it("keeps the output of a shell that ended until the next one", () => {
    const { manager, shells, viewer } = setup();
    const v = viewer(1);
    manager.call("p/pane_1", v, { op: "attach", size: SIZE });
    manager.call("p/pane_1", v, start());
    shells[0].on.data(bytes("bye"));
    const end = { code: 3, signal: null };
    shells[0].on.end(end);
    expect(v.last()).toEqual({ type: "end", end });
    manager.call("p/pane_1", v, { op: "attach", size: SIZE });
    const back = v.last();
    expect(back.type === "screen" && [text(back.screen!.data), back.screen!.end]).toEqual(["bye", end]);
    manager.call("p/pane_1", v, start(idOf(back)));
    shells[0].on.data(bytes("late"));
    const fresh = v.last();
    expect(fresh.type === "screen" && fresh.screen!.data.byteLength).toBe(0);
  });

  it("switches the source: the shell before ends, and a click that comes late starts nothing", () => {
    const { manager, shells, viewer } = setup();
    const v = viewer(1);
    manager.call("p/pane_1", v, { op: "attach", size: SIZE });
    manager.call("p/pane_1", v, start(null, NODE, true));
    const first = v.last();
    expect(first.type === "screen" && [first.screen!.source, first.screen!.owner]).toEqual([NODE, true]);
    manager.call("p/pane_1", v, start(idOf(first)));
    expect(shells.map((s) => s.closed)).toEqual([true, false]);
    const second = v.last();
    expect(second.type === "screen" && [second.screen!.source, second.screen!.owner]).toEqual([LOCAL, false]);
    manager.call("p/pane_1", v, start(idOf(first), NODE, true));
    expect(shells).toHaveLength(2);
    expect(idOf(v.last())).toBe(idOf(second));
  });

  it("keeps the output when the same source gives no new shell", () => {
    const { manager, shells, viewer } = setup();
    const v = viewer(1);
    const lost = { code: null, signal: null, failed: true, message: "The node disconnected." };
    manager.call("p/pane_1", v, { op: "attach", size: SIZE });
    manager.call("p/pane_1", v, start(null, NODE));
    const id = idOf(v.last());
    shells[0].on.data(bytes("result"));
    shells[0].on.end(lost);
    manager.call("p/pane_1", v, start(id, NODE));
    const offline = { ...lost, message: "Node build-box is offline." };
    shells[1].on.end(offline);
    const kept = v.last();
    expect(kept.type === "screen" && [text(kept.screen!.data), kept.screen!.end]).toEqual(["result", offline]);
    manager.call("p/pane_1", v, start(idOf(kept)));
    shells[2].on.end(offline);
    expect(v.last()).toEqual({ type: "end", end: offline });
  });

  it("holds a flood back until every view has drawn it", () => {
    const { manager, shells, viewer } = setup();
    const v = viewer(1);
    manager.call("p/pane_1", v, { op: "attach", size: SIZE });
    manager.call("p/pane_1", v, start());
    const chunk = new Uint8Array(300 * 1024);
    shells[0].on.data(chunk);
    expect(shells[0].paused).toBe(false);
    shells[0].on.data(chunk);
    expect(shells[0].paused).toBe(true);
    manager.call("p/pane_1", v, { op: "drawn", bytes: chunk.byteLength });
    expect(shells[0].paused).toBe(true);
    manager.call("p/pane_1", v, { op: "drawn", bytes: chunk.byteLength });
    expect(shells[0].paused).toBe(false);
    // A window that goes away holds nothing up.
    shells[0].on.data(chunk);
    shells[0].on.data(chunk);
    manager.forget(1);
    expect(shells[0].paused).toBe(false);
  });

  it("knows which window has a running shell under its keyboard", () => {
    const { manager, shells, viewer } = setup();
    const v = viewer(1);
    manager.call("p/pane_1", v, { op: "attach", size: SIZE });
    manager.call("p/pane_1", v, { op: "focus", on: true });
    expect(manager.hasKeyboard(1)).toBe(false);
    manager.call("p/pane_1", v, start());
    expect(manager.hasKeyboard(1)).toBe(true);
    expect(manager.hasKeyboard(2)).toBe(false);
    shells[0].on.end({ code: 0, signal: null });
    expect(manager.hasKeyboard(1)).toBe(false);
  });
});

it("replays the end of a long output from a whole line, with the modes set before it", () => {
  const r = new Replay();
  r.push(bytes("\x1b[?1049h\x1b[?25l\x1b[?2004;1h"));
  const line = "0123456789abcdef\r\n";
  for (let i = 0; i < 40; i++) r.push(bytes(line.repeat(1000)));
  const out = text(r.bytes());
  expect(out.startsWith("\x1b[?1049h\x1b[?25l\x1b[?2004h\x1b[?1h0123")).toBe(true);
  expect(out.endsWith(line)).toBe(true);
  expect(out.length).toBeLessThan(REPLAY_BYTES + 128 * 1024);
});

it("reads frames however the pipe cuts them", () => {
  const all = Buffer.concat([frame(0, bytes("ab")), frame(0, bytes("cd")), frame(1, bytes('{"type":"exit","code":0}'))]);
  for (const step of [1, 3, 7, all.length]) {
    const reader = new FrameReader();
    let shown = "";
    const control: unknown[] = [];
    for (let at = 0; at < all.length; at += step) {
      const got = reader.push(all.subarray(at, at + step));
      if (got.bytes) shown += text(got.bytes);
      control.push(...got.control);
    }
    expect([shown, control]).toEqual(["abcd", [{ type: "exit", code: 0 }]]);
  }
});
