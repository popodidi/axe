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

test("close code 4000 reconnects at once from the last message, and tells the client to refetch", async () => {
  const r = rig();
  await r.link.start();
  r.hello(7);
  r.message(8);
  r.sockets[0]!.tell("close", 4000, "");
  for (let i = 0; i < 40; i++) await Promise.resolve();
  expect(r.sockets.at(-1)!.url).toContain("after=8");
  expect(r.sockets).toHaveLength(2);
  r.hello(9);
  r.message(9);
  expect(r.events).toEqual(["message", "resync", "message"]);
});

test("a send that got no answer is tried again with its key, and never on another server", async () => {
  const send = (r: ReturnType<typeof rig>) => r.link.sendMessage({ chatId: 1, text: "hi", attachments: [], idempotencyKey: "k" });
  const posts = (r: ReturnType<typeof rig>) => r.asked.filter((a) => a.url.endsWith("/messages"));
  const a = rig();
  a.net.down = true;
  const lost = send(a);
  await a.tick();
  a.net.down = false;
  await a.tick();
  expect((await lost).ok).toBe(true);
  expect(posts(a).map((p) => p.body)).toEqual([posts(a)[0]!.body, posts(a)[0]!.body]);

  const b = rig();
  b.net.down = true;
  const left = send(b);
  await Promise.resolve();
  void b.link.configure({ serverUrl: "https://other.example.com", bearerToken: "other" });
  b.net.down = false;
  await b.tick();
  await b.tick();
  expect(await left).toEqual({ ok: false, status: 0, error: "the connection changed" });
  expect(posts(b).map((p) => p.url)).toEqual(["https://axe.example.com/api/chats/1/messages"]);
});
