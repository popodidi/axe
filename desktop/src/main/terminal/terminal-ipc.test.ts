import { EventEmitter } from "node:events";
import { pathToFileURL } from "node:url";
import { expect, it, vi } from "vitest";
import { registerTerminalIpc } from "./terminal-ipc";

const rendererFile = "/app/index.html";
const PAGE = { url: pathToFileURL(rendererFile).href };

function setup() {
  let listener!: (e: never, ...args: unknown[]) => void;
  const manager = { call: vi.fn(), forget: vi.fn() };
  const windows: Record<number, object> = {
    2: { profile: "a", paneId: "pane_4", store: false, widget: { manifest: { id: "axe.terminal" } } },
    3: { profile: "a", paneId: "pane_5", store: false, widget: { manifest: { id: "axe.runs" } } },
    4: { profile: "a", paneId: "pane_6", store: true, widget: { manifest: { id: "axe.terminal" } } },
  };
  registerTerminalIpc(
    { on: (_c, fn) => void (listener = fn as never) },
    { app: { rendererFile }, manager: manager as never, mainSender: () => 1, profile: () => "a", widgetWindow: (id) => windows[id] as never },
  );
  const senders = new Map<number, EventEmitter & { id: number; send: ReturnType<typeof vi.fn> }>();
  const sender = (id: number) => {
    if (!senders.has(id)) senders.set(id, Object.assign(new EventEmitter(), { id, send: vi.fn(), isDestroyed: () => false }));
    return senders.get(id)!;
  };
  const call = (id: number, pane: unknown, op: unknown, frame: unknown = PAGE) => listener({ sender: sender(id), senderFrame: frame } as never, pane, op);
  return { call, manager, sender };
}

it("gives the canvas its panes, a terminal's own window that one pane, and no one else any", () => {
  const { call, manager, sender } = setup();
  const attach = { op: "attach", size: null };
  call(1, "pane_1", attach);
  expect(manager.call).toHaveBeenLastCalledWith("a/pane_1", expect.anything(), attach);
  call(2, "pane_1", attach);
  expect(manager.call).toHaveBeenLastCalledWith("a/pane_4", expect.anything(), attach);
  manager.call.mock.lastCall![1].send({ type: "end", end: { code: 0, signal: null } });
  expect(sender(2).send).toHaveBeenCalledWith("axe:terminal-event", { type: "end", end: { code: 0, signal: null }, paneId: "pane_1" });
  manager.call.mockClear();
  // Another widget's window, a store widget's, a web page or a sandbox (no window of ours).
  for (const id of [3, 4, 9]) call(id, "pane_4", attach);
  for (const frame of [null, { url: "https://example.com/" }, { ...PAGE, parent: {} }, { url: "axe-widget://sandbox/" }]) call(1, "pane_1", attach, frame);
  call(1, "../pane_1", attach);
  call(1, "pane_1", { op: "start", owner: false, after: null, source: { source: "local", command: "id" }, size: { cols: 1, rows: 1 } });
  expect(manager.call).not.toHaveBeenCalled();
});

it("lets go of a window that is gone or loads anew, not of one with a frame in it", () => {
  const { call, manager, sender } = setup();
  call(1, "pane_1", { op: "attach", size: null });
  sender(1).emit("did-start-navigation", { isMainFrame: false, isSameDocument: false });
  expect(manager.forget).not.toHaveBeenCalled();
  sender(1).emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
  sender(1).emit("render-process-gone");
  sender(1).emit("destroyed");
  expect(manager.forget.mock.calls).toEqual([[1], [1], [1]]);
});
