import { expect, test } from "vitest";
import { ServerLink, type LinkSocket } from "./server-link";

/** A link on a fake server: `sockets` as opened, `tick` runs the timers that wait. `down`: no request gets an answer. */
function rig() {
  const net = { down: false };
  const timers = new Map<number, () => void>();
  let n = 0;
  const sockets: { url: string; closed: boolean; tell: (ev: string, ...a: unknown[]) => void }[] = [];
  const asked: { url: string; headers: Record<string, string>; body?: string }[] = [];
  const link = new ServerLink(
    { serverUrl: "https://axe.example.com/", bearerToken: "key" },
    {
      client: "test",
      timers: { setTimeout: (fn) => (timers.set(++n, fn), n), clearTimeout: (h) => void timers.delete(h as number) },
      fetch: async (url, init) => {
        asked.push({ url, headers: init.headers, body: init.body });
        if (net.down) throw new TypeError("no network");
        const body = url.endsWith("/api/version") ? { version: "0.18.0", protocol: 6, min_protocol: 0, capabilities: [] } : {};
        return { ok: true, status: 200, text: async () => JSON.stringify(body) };
      },
      openWs: (url) => {
        const on: Record<string, ((...a: unknown[]) => void)[]> = {};
        const s = { url, closed: false, tell: (ev: string, ...a: unknown[]) => on[ev]?.forEach((cb) => cb(...a)) };
        sockets.push(s);
        return { on: (ev: string, cb: () => void) => (on[ev] ??= []).push(cb), close: () => (s.closed = true) } as unknown as LinkSocket;
      },
    },
  );
  const tick = async () => {
    for (const [h, fn] of [...timers]) if (timers.delete(h)) fn();
    for (let i = 0; i < 40; i++) await Promise.resolve();
  };
  const events: string[] = [];
  link.onEvent((e) => events.push(e.type));
  const hello = (last: number) =>
    sockets.at(-1)!.tell("message", JSON.stringify({ type: "hello", protocol: 2, min_protocol: 0, capabilities: [], server_version: "0.18.0", principal: "owner", last }));
  const message = (id: number) =>
    sockets.at(-1)!.tell("message", JSON.stringify({ type: "message", chat_id: 1, message: { id, chat_id: 1, sender: "bot:a", kind: "text", text: "x", at: "" } }));
  return { net, tick, link, sockets, asked, events, hello, message, waiting: () => timers.size };
}

test("a client can include archived conversations in its list without changing search", async () => {
  for (const include of [undefined, true]) {
    const { link, asked } = rig();
    await link.listChats(undefined, include);
    await link.pageChats({ q: "guide" });
    expect(asked.map((r) => new URL(r.url).searchParams.has("archived"))).toEqual([!!include, false]);
  }
});

test("a pause closes the socket, and the next start catches up like after a drop", async () => {
  const r = rig();
  await r.link.start();
  r.hello(7);
  r.message(8);
  expect(r.link.state).toMatchObject({ status: "connected", host: "axe.example.com" });
  expect(r.events).toEqual(["message"]);

  r.link.pause();
  expect(r.sockets[0]!.closed).toBe(true);
  expect(r.waiting()).toBe(0);

  await r.link.start();
  expect(r.sockets).toHaveLength(2);
  expect(r.sockets[1]!.url).toBe("wss://axe.example.com/api/chat/ws?after=8");
  r.hello(9);
  r.message(8);
  r.message(9);
  expect(r.events).toEqual(["message", "resync", "message"]);
});

test("a connection that never got a hello before says that something may be missing", async () => {
  const r = rig();
  const gaps: unknown[] = [];
  r.link.onEvent((e) => e.type === "resync" && gaps.push(e.gap));
  await r.link.start();
  r.sockets[0]!.tell("close", 1006, "");
  await r.tick();
  expect(r.sockets[1]!.url).not.toContain("after=");
  r.hello(7);
  r.sockets[1]!.tell("close", 1006, "");
  await r.tick();
  expect(r.sockets[2]!.url).toContain("after=7");
  r.hello(7);
  expect(gaps).toEqual([true, undefined]);
});

test("every request carries the key and the protocol; a client names itself on what it sends", async () => {
  const r = rig();
  await r.link.start();
  await r.link.sendMessage({ chatId: 1, text: "hi", attachments: [], idempotencyKey: "k" });
  for (const a of r.asked) expect(a.headers).toMatchObject({ authorization: "Bearer key", "x-axe-protocol": "2" });
  expect(r.asked.at(-1)!.body).toContain('"client":"test"');
});

test("a thread starts with its first message, once per key, and names the message it replies to", async () => {
  const r = rig();
  await r.link.start();
  const m = { chatId: 3, text: "hi", attachments: [], idempotencyKey: "k" };
  r.net.down = true;
  const lost = r.link.startThread({ ...m, replyTo: 7 });
  await r.tick();
  r.net.down = false;
  await r.tick();
  expect((await lost).ok).toBe(true);
  await r.link.startThread(m);
  const [first, again, plain] = r.asked.filter((a) => a.url.endsWith("/api/chats/3/threads")).map((a) => a.body!);
  expect(JSON.parse(first!)).toEqual({ text: "hi", attachments: [], idempotency_key: "k", reply_to: 7, client: "test" });
  expect(again).toBe(first);
  expect(JSON.parse(plain!)).not.toHaveProperty("reply_to");
});

test("saved server facts open the socket in one round trip and fall back to full handshake on failure", async () => {
  const asked: string[] = [];
  const sockets: { url: string; tell: (ev: string, ...a: unknown[]) => void }[] = [];
  const link = new ServerLink(
    {
      serverUrl: "http://example",
      bearerToken: "key",
      savedFacts: {
        principal: "owner",
        capabilities: ["chat_ws_user", "chat_ws_topics", "node_samples_topic", "chat_ws_sync"],
        serverVersion: "0.20.0",
        messageAt: 42,
      },
    },
    {
      client: "test",
      fetch: async (url) => {
        asked.push(url);
        if (url.endsWith("/healthz")) return { ok: true, status: 200, text: async () => "ok" };
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ version: "0.20.0", protocol: 2, min_protocol: 0, capabilities: ["chat_ws_user", "chat_ws_topics", "chat_ws_sync"] }),
        };
      },
      openWs: (url) => {
        const on: Record<string, ((...a: unknown[]) => void)[]> = {};
        const s = { url, tell: (ev: string, ...a: unknown[]) => on[ev]?.forEach((cb) => cb(...a)) };
        sockets.push(s);
        return {
          on: (ev: string, cb: (...a: unknown[]) => void) => void (on[ev] ??= []).push(cb),
          close: () => {},
          terminate: () => {},
        } as unknown as import("./server-link").LinkSocket;
      },
    },
  );
  const events: unknown[] = [];
  link.onEvent((e) => events.push(e));

  // Fast path: 0 HTTP requests (/healthz and /api/version skipped), WS opened immediately with after=42&max_missed=500.
  await link.start();
  expect(asked).toEqual([]);
  expect(sockets).toHaveLength(1);
  expect(sockets[0]!.url).toContain("after=42");
  expect(sockets[0]!.url).toContain("max_missed=500");
  expect(sockets[0]!.url).toContain("topics=1");

  // If the fast-path socket closes before hello, fall back to full handshake (/healthz -> /api/version -> WS).
  sockets[0]!.tell("close", 1006, "");
  await new Promise((r) => setTimeout(r, 0));
  expect(asked).toEqual(["http://example/healthz", "http://example/api/version"]);
  expect(sockets).toHaveLength(2);

  // Hello with boot_id + topic_seqs emits sync_hello.
  sockets[1]!.tell(
    "message",
    JSON.stringify({
      type: "hello",
      protocol: 2,
      min_protocol: 0,
      capabilities: ["chat_ws_user", "chat_ws_topics", "chat_ws_sync"],
      server_version: "0.20.0",
      principal: "owner",
      last: 42,
      boot_id: "b-1",
      seq: 9,
      topic_seqs: { bots: 4 },
    }),
  );
  expect(events).toContainEqual(
    expect.objectContaining({ type: "sync_hello", bootId: "b-1", seq: 9, topicSeqs: { bots: 4 }, missedOverflow: false }),
  );
  link.stop();
});

test("resets message cursor when hello.last is below saved messageAt so new messages are not dropped", async () => {
  const sockets: { url: string; tell: (ev: string, ...a: unknown[]) => void }[] = [];
  const link = new ServerLink(
    {
      serverUrl: "http://example",
      bearerToken: "k",
      savedFacts: {
        principal: "owner",
        serverVersion: "0.20.0",
        capabilities: ["chat_ws_user", "chat_ws_topics"],
        messageAt: 210,
      },
    },
    {
      client: "test",
      fetch: async () => ({ ok: true, status: 200, text: async () => "ok" }),
      openWs: (url) => {
        const on: Record<string, ((...a: unknown[]) => void)[]> = {};
        const s = { url, tell: (ev: string, ...a: unknown[]) => on[ev]?.forEach((cb) => cb(...a)) };
        sockets.push(s);
        return {
          on: (ev: string, cb: (...a: unknown[]) => void) => void (on[ev] ??= []).push(cb),
          close: () => {},
          terminate: () => {},
        } as unknown as import("./server-link").LinkSocket;
      },
    },
  );
  const events: unknown[] = [];
  link.onEvent((e) => events.push(e));

  await link.start();
  expect(sockets[0]!.url).toContain("after=210");

  // Server restarted with lower highest message id (208 < 210).
  sockets[0]!.tell(
    "message",
    JSON.stringify({
      type: "hello",
      protocol: 2,
      min_protocol: 0,
      capabilities: ["chat_ws_user", "chat_ws_topics"],
      server_version: "0.20.0",
      principal: "owner",
      last: 208,
    }),
  );
  expect(link.lastMessageId).toBe(208);
  expect(events).toContainEqual({ type: "resync", gap: true, messageAt: 208 });

  // Messages 209 and 210 from the reset server must be delivered, not dropped.
  sockets[0]!.tell(
    "message",
    JSON.stringify({
      type: "message",
      chat_id: 1,
      message: { id: 209, chat_id: 1, sender: "owner", kind: "text", text: "one", at: "2026-01-01T00:00:00Z" },
    }),
  );
  sockets[0]!.tell(
    "message",
    JSON.stringify({
      type: "message",
      chat_id: 1,
      message: { id: 210, chat_id: 1, sender: "bot:ledger", kind: "text", text: "two", at: "2026-01-01T00:00:01Z" },
    }),
  );
  const delivered = events.filter((e): e is { type: "message"; message: { id: number } } => (e as { type: string }).type === "message");
  expect(delivered.map((e) => e.message.id)).toEqual([209, 210]);
  link.stop();
});
