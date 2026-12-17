/**
 * A half-open chat socket: after a laptop sleep or a network change the TCP
 * connection is gone, but nothing closes it on Desktop's side, so no frame
 * and no close ever arrive. The real bridge, the real `ws` client and a real
 * `ws` server, with a TCP proxy that freezes its open connections (keeps
 * them open, forwards nothing) to play the dead path. The bridge must notice
 * the silence on its own, reconnect with `after=` and deliver what it missed
 * exactly once.
 */
import { createServer, type Server } from "node:http";
import { createServer as createTcpServer, connect, type AddressInfo, type Server as TcpServer, type Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import type { BridgeEvent } from "../../shared/frames";
import { ClientBridge, type WsLike } from "./client-bridge";

type Msg = { id: number; chat_id: number };

const frame = (m: Msg) => ({
  type: "message",
  chat_id: m.chat_id,
  message: { id: m.id, chat_id: m.chat_id, sender: "bot:cos", kind: "text", text: `m${m.id}`, at: "t", refs: [], attachments: [], flags: {}, hops: 0, client: "" },
});

/** A tiny axe server: health, version and the user chat socket. */
function axe() {
  const msgs: Msg[] = [];
  const upgrades: string[] = [];
  const http: Server = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/healthz") return res.end("{}");
    if (req.url === "/api/version") return res.end(JSON.stringify({ version: "t", commit: null, protocol: 2, min_protocol: 0, capabilities: ["chat_ws"] }));
    res.statusCode = 404;
    res.end("{}");
  });
  const wss = new WebSocketServer({ server: http });
  wss.on("connection", (ws, req) => {
    upgrades.push(req.url ?? "");
    const q = new URL(req.url ?? "/", "http://x").searchParams;
    const after = q.has("after") ? Number(q.get("after")) : null;
    const last = msgs.at(-1)?.id ?? 0;
    ws.send(JSON.stringify({ type: "hello", protocol: 2, min_protocol: 0, capabilities: ["chat_ws"], server_version: "t", principal: "owner", last }));
    for (const m of msgs) if (after !== null && m.id > after) ws.send(JSON.stringify(frame(m)));
    ws.send(JSON.stringify({ type: "ready", last }));
  });
  const post = (chat: number) => {
    const m = { id: msgs.length + 1, chat_id: chat };
    msgs.push(m);
    for (const c of wss.clients) c.send(JSON.stringify(frame(m)));
    return m;
  };
  return { http, wss, post, upgrades };
}

/** A TCP proxy whose open connections can be frozen: open, but silent. */
function proxy(target: number) {
  const pairs: [Socket, Socket][] = [];
  const server: TcpServer = createTcpServer((down) => {
    const up = connect(target, "127.0.0.1");
    down.pipe(up);
    up.pipe(down);
    const swallow = () => {};
    down.on("error", swallow);
    up.on("error", swallow);
    pairs.push([down, up]);
  });
  const freeze = () => {
    for (const [down, up] of pairs.splice(0)) {
      down.unpipe(up);
      up.unpipe(down);
      down.pause();
      up.pause();
    }
  };
  const destroy = () => {
    for (const [down, up] of pairs.splice(0)) {
      down.destroy();
      up.destroy();
    }
  };
  return { server, freeze, destroy };
}

const listen = (s: Server | TcpServer) => new Promise<number>((res) => s.listen(0, "127.0.0.1", () => res((s.address() as AddressInfo).port)));

async function until(what: string, ok: () => boolean, ms = 3000) {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const f of cleanup.splice(0).reverse()) f();
});

async function rig(beat: { heartbeatMs: number; deadMs: number; wakeMs?: number } = { heartbeatMs: 100, deadMs: 300 }) {
  const s = axe();
  const port = await listen(s.http);
  const p = proxy(port);
  const pport = await listen(p.server);
  const events: BridgeEvent[] = [];
  const bridge = new ClientBridge(
    { serverUrl: `http://127.0.0.1:${pport}`, bearerToken: "t" },
    {
      // HTTP goes straight to the server: only the socket crosses the proxy.
      fetch: ((url: string, init: RequestInit) => globalThis.fetch(url.replace(`:${pport}`, `:${port}`), init)) as typeof fetch,
      openWs: (url, headers) => new WebSocket(url, { headers }) as unknown as WsLike,
      ...beat,
    },
  );
  bridge.onEvent((e) => events.push(e));
  cleanup.push(() => {
    bridge.stop();
    p.destroy();
    p.server.close();
    for (const c of s.wss.clients) c.terminate();
    s.wss.close();
    s.http.close();
  });
  const ids = () => events.flatMap((e) => (e.type === "message" ? [e.message.id] : []));
  return { s, p, bridge, events, ids };
}

describe("ClientBridge on a half-open socket", () => {
  it("notices the silence, reconnects after the last id and delivers what it missed once", async () => {
    const { s, p, bridge, events, ids } = await rig();
    await bridge.start();
    await until("connected", () => bridge.state.status === "connected");
    s.post(1);
    await until("message 1", () => ids().includes(1));

    // Sleep: the path dies with nothing closed on either side.
    p.freeze();
    s.post(2);
    s.post(3);
    await until("missed messages after the reconnect", () => ids().includes(3), 3000);
    expect(ids()).toEqual([1, 2, 3]);
    expect(s.upgrades.at(-1)).toBe("/api/chat/ws?after=1");
    expect(events.some((e) => e.type === "resync")).toBe(true);
    expect(bridge.state.status).toBe("connected");

    // And it stays live: a message after the reconnect arrives too.
    s.post(4);
    await until("message 4", () => ids().includes(4));
    expect(ids()).toEqual([1, 2, 3, 4]);
  });

  it("keeps a quiet but live socket: heartbeats are answered, nothing reconnects", async () => {
    const { s, bridge } = await rig();
    await bridge.start();
    await until("connected", () => bridge.state.status === "connected");
    await new Promise((r) => setTimeout(r, 1000));
    expect(s.upgrades).toHaveLength(1);
    expect(bridge.state.status).toBe("connected");
  });

  it("a wake (resume, focus) checks the socket at once and reconnects a dead one", async () => {
    // Heartbeats too slow to matter: only the wake can find the dead socket.
    const { s, p, bridge, ids } = await rig({ heartbeatMs: 60_000, deadMs: 60_000, wakeMs: 200 });
    await bridge.start();
    await until("connected", () => bridge.state.status === "connected");
    p.freeze();
    s.post(1);
    bridge.wake();
    await until("message 1 after the wake", () => ids().includes(1), 2000);
    expect(s.upgrades).toEqual(["/api/chat/ws", "/api/chat/ws?after=0"]);
  });
});
