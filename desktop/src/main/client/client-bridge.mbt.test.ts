/**
 * Model-based test of ClientBridge: the real bridge (handshake, single chat
 * socket, reconnect and resync, idempotent retried writes, profile switch)
 * against a fake axe server at the transport (fetch and the WebSocket) on a
 * virtual clock. The server's behavior is a generated dimension: version
 * skew (compatible, partial capabilities, 426, client too old, server too
 * old, 401, and for this bridge, Axe Edge's, a stable server on another
 * protocol), the server going down and up, socket drops with 1006, 4000 and
 * 4004, a half-open socket (silent, never closed: found by the heartbeat or
 * by a wake), duplicate and out-of-order frames, and writes that fail with 5xx or
 * a lost connection before they succeed. After every step:
 *
 * - every request and the socket upgrade carry `x-axe-protocol: 2`;
 * - at most one socket is open;
 * - delivered messages are in strictly increasing id order, with no
 *   duplicates, and once connected none of the server's is missing;
 * - nothing from a previous server (profile) is delivered after a switch;
 * - a write retried after a fault reuses its idempotency key: the server
 *   stores at most one message per key;
 * - the state is the model's: connected (degraded, not blocked, when a
 *   capability is missing), offline, unauthorized, client/server too old,
 *   use Axe (stable).
 */
import { describe, expect, it } from "vitest";
import { Coverage, fc, mbtCommands, mbtConfig, runMbt } from "@axe-os/ui/testing";
import type { BridgeEvent } from "../../shared/frames";
import { CAP, DESKTOP_PROTOCOL } from "../../shared/protocol";
import { ClientBridge, DEAD_MS, WAKE_MS, type Timers, type WsLike } from "./client-bridge";

const config = mbtConfig({ cases: 150, seed: 20261215 });
const COMMAND = "npm -w axe-desktop test";
const ALL = [CAP.chatWs, CAP.threads, CAP.press, CAP.voiceWebm];
type Version = "ok" | "partial" | "426" | "client_too_old" | "server_too_old" | "use_stable" | "401";

class Clock implements Timers {
  now = 0;
  private q: { at: number; seq: number; fn: () => void }[] = [];
  private seq = 0;
  setTimeout(fn: () => void, ms: number) {
    const t = { at: this.now + ms, seq: this.seq++, fn };
    this.q.push(t);
    return t;
  }
  clearTimeout(h: unknown) {
    this.q = this.q.filter((t) => t !== h);
  }
  async advance(ms: number) {
    const end = this.now + ms;
    for (;;) {
      await flush();
      this.q.sort((a, b) => a.at - b.at || a.seq - b.seq);
      const t = this.q[0];
      if (!t || t.at > end) break;
      this.q.shift();
      this.now = t.at;
      t.fn();
    }
    this.now = end;
    await flush();
  }
}

const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

class FakeWs implements WsLike {
  handlers: Record<string, ((...a: unknown[]) => void)[]> = {};
  closed = false;
  /** Half-open: open on both ends, but nothing crosses either way. */
  dead = false;
  constructor(
    readonly url: string,
    readonly headers: Record<string, string>,
    readonly server: FakeServer,
  ) {}
  on(ev: string, cb: (...a: never[]) => void) {
    (this.handlers[ev] ??= []).push(cb as (...a: unknown[]) => void);
  }
  fire(ev: string, ...a: unknown[]) {
    for (const h of this.handlers[ev] ?? []) h(...a);
  }
  send(v: unknown) {
    if (!this.closed && !this.dead) this.fire("message", JSON.stringify(v));
  }
  ping() {
    queueMicrotask(() => {
      if (!this.closed && !this.dead) this.fire("pong");
    });
  }
  terminate() {
    this.closed = true;
  }
  serverClose(code: number) {
    if (this.closed) return;
    this.closed = true;
    this.fire("close", code, "");
  }
  close() {
    this.closed = true;
  }
}

type Msg = { id: number; chat_id: number; key?: string };

/** One fake axe server (one per profile). */
class FakeServer {
  up = true;
  version: Version = "ok";
  /** Faults the next writes meet, in order. */
  writeFaults: ("500" | "net")[] = [];
  msgs: Msg[] = [];
  sockets: FakeWs[] = [];
  /** The newest message id when the bridge first connected here. */
  firstHello?: number;
  requests: { path: string; headers: Record<string, string>; body?: string }[] = [];
  constructor(
    readonly url: string,
    private readonly ids: { next: number },
  ) {}
  post(chat: number, key?: string) {
    const m = { id: ++this.ids.next, chat_id: chat, key };
    this.msgs.push(m);
    for (const s of this.sockets) if (!s.closed) s.send(frame(m));
    return m;
  }
  open(url: string, headers: Record<string, string>) {
    const ws = new FakeWs(url, headers, this);
    this.sockets.push(ws);
    queueMicrotask(() => {
      if (!this.up) return ws.serverClose(1006);
      const q = new URL(url).searchParams;
      const after = q.has("after") ? Number(q.get("after")) : null;
      const last = this.msgs.at(-1)?.id ?? 0;
      ws.send({ type: "hello", protocol: 2, min_protocol: 0, capabilities: this.version === "partial" ? [CAP.chatWs] : ALL, server_version: "t", principal: "owner", last });
      for (const m of this.msgs) if (after !== null && m.id > after) ws.send(frame(m));
      ws.send({ type: "ready", last });
    });
    return ws;
  }
  async fetch(path: string, init: RequestInit): Promise<Response> {
    const headers = (init.headers ?? {}) as Record<string, string>;
    this.requests.push({ path, headers, body: init.body as string | undefined });
    if (!this.up) throw new TypeError("fetch failed");
    if (path === "/healthz") return new Response("ok");
    if (path === "/api/version") {
      const v = (protocol: number, min: number, caps = ALL) =>
        Response.json({ version: "t", commit: null, protocol, min_protocol: min, capabilities: caps, max_blob_bytes: 1000 });
      switch (this.version) {
        case "ok":
          return v(2, 0);
        case "partial":
          return v(2, 0, [CAP.chatWs]);
        case "client_too_old":
          return v(4, 3);
        case "server_too_old":
          return v(1, 0);
        case "use_stable":
          // A release server on protocol 2: Axe Edge speaks NODE_PROTOCOL.
          return Response.json({ version: "0.16.2", commit: null, build: { version: "0.16.2", commit: null, artifact: "v0.16.2" }, protocol: 2, min_protocol: 0, capabilities: ALL });
        case "426":
          return Response.json({ code: "upgrade_required", error: "upgrade", min_protocol: 3 }, { status: 426 });
        case "401":
          return Response.json({ error: "unauthorized" }, { status: 401 });
      }
    }
    const send = /^\/api\/chats\/(\d+)\/messages$/.exec(path);
    if (send && init.method === "POST") {
      const fault = this.writeFaults.shift();
      const body = JSON.parse(init.body as string) as { idempotency_key: string };
      if (fault === "net") {
        // Stored, but the reply is lost.
        this.store(Number(send[1]), body.idempotency_key);
        throw new TypeError("connection reset");
      }
      if (fault === "500") return Response.json({ error: "internal" }, { status: 500 });
      const m = this.store(Number(send[1]), body.idempotency_key);
      return Response.json({ id: m.id, chat_id: m.chat_id, sender: "owner", kind: "text", text: "x", at: "t" }, { status: 201 });
    }
    return Response.json({ error: "not found" }, { status: 404 });
  }
  private store(chat: number, key: string) {
    return this.msgs.find((m) => m.chat_id === chat && m.key === key) ?? this.post(chat, key);
  }
}

const frame = (m: Msg) => ({
  type: "message",
  chat_id: m.chat_id,
  message: { id: m.id, chat_id: m.chat_id, sender: "bot:cos", kind: "text", text: "hi", at: "t", refs: [], attachments: [], flags: {}, hops: 0, client: "" },
});

type Model = { server: 0 | 1; version: Version[]; up: boolean[]; status: string };
/** States that wait for the user (Retry, a new key, an update): no auto-retry. */
const sticky = (s: string) => s === "unauthorized" || s === "client_too_old" || s === "server_too_old" || s === "use_stable";
/** A handshake ran: the state follows the server. */
const handshake = (m: Model) => void (m.status = expectedStatus(m));
type Real = {
  servers: FakeServer[];
  bridge: ClientBridge;
  clock: Clock;
  events: { server: number; e: BridgeEvent }[];
  baseline: number;
  sends: number;
};

const cov = new Coverage("client-bridge", {
  states: ["connected", "offline", "unauthorized", "client_too_old", "server_too_old", "use_stable", "reconnecting"],
  transitions: ["post", "drop", "half_open", "wake", "send", "switch", "version", "down", "up", "stale", "retry"],
  guards: ["capabilities:threads"],
  invariants: ["protocol_header", "one_socket", "ordered_no_dups", "no_gaps", "no_stale_profile", "idempotent_writes", "state"],
  faults: ["half_open_heartbeat", "half_open_wake", "drop_1006", "resync_4000", "revoked_4004", "server_down", "write_500", "write_lost", "dup_frame", "426", "401", "client_too_old", "server_too_old", "use_stable", "partial"],
});

function expectedStatus(m: Model) {
  const v = m.version[m.server];
  if (!m.up[m.server]) return "offline";
  if (v === "401") return "unauthorized";
  if (v === "426" || v === "client_too_old") return "client_too_old";
  if (v === "server_too_old") return "server_too_old";
  if (v === "use_stable") return "use_stable";
  return "connected";
}

async function check(m: Model, r: Real) {
  const s = r.servers[m.server];
  for (const srv of r.servers) {
    for (const q of srv.requests) expect(q.headers["x-axe-protocol"]).toBe(String(DESKTOP_PROTOCOL));
    for (const w of srv.sockets) expect(w.headers["x-axe-protocol"]).toBe(String(DESKTOP_PROTOCOL));
  }
  cov.invariant("protocol_header");
  expect(r.servers.flatMap((x) => x.sockets).filter((w) => !w.closed).length).toBeLessThanOrEqual(1);
  cov.invariant("one_socket");
  const mine = r.events.filter((x) => x.e.type === "message");
  const ids = mine.map((x) => (x.e.type === "message" ? x.e.message.id : 0));
  for (let i = 1; i < ids.length; i++) expect(ids[i]).toBeGreaterThan(ids[i - 1]);
  cov.invariant("ordered_no_dups");
  const fromNow = r.events.slice(r.baseline);
  for (const x of fromNow) expect(x.server).toBe(m.server);
  cov.invariant("no_stale_profile");
  for (const srv of r.servers) {
    const keys = srv.msgs.map((x) => x.key).filter(Boolean);
    expect(new Set(keys).size).toBe(keys.length);
  }
  cov.invariant("idempotent_writes");
  const want = m.status;
  // Reconnecting settles once the backoff has run: let it.
  if (r.bridge.state.status === "reconnecting" || r.bridge.state.status === "connecting") await r.clock.advance(20_000);
  expect(r.bridge.state.status).toBe(want);
  cov.state(want);
  cov.invariant("state");
  if (want === "connected") {
    const delivered = new Set(fromNow.map((x) => (x.e.type === "message" ? x.e.message.id : 0)));
    // Every server message after the first hello of this profile arrived.
    const first = s.firstHello ?? Infinity;
    for (const x of s.msgs) if (x.id > first) expect(delivered.has(x.id)).toBe(true);
    cov.invariant("no_gaps");
    const threads = r.bridge.state.capabilities.includes(CAP.threads);
    cov.guard("capabilities:threads", threads);
    expect(threads).toBe(m.version[m.server] !== "partial");
  }
}


abstract class Cmd implements fc.AsyncCommand<Model, Real> {
  abstract name: string;
  check(m: Readonly<Model>) {
    return !!m;
  }
  abstract apply(m: Model, r: Real): Promise<void>;
  async run(m: Model, r: Real) {
    const from = r.bridge.state.status;
    await this.apply(m, r);
    await r.clock.advance(1);
    cov.transition(from, this.name, r.bridge.state.status);
    await check(m, r);
  }
  toString() {
    return this.name;
  }
}

class Post extends Cmd {
  name = "post";
  constructor(readonly n: number) {
    super();
  }
  async apply(m: Model, r: Real) {
    for (let i = 0; i < this.n; i++) r.servers[m.server].post(1 + (i % 3));
  }
  toString = () => `post(${this.n})`;
}

class Stale extends Cmd {
  name = "stale";
  async apply(m: Model, r: Real) {
    const s = r.servers[m.server];
    const old = s.msgs.at(-1);
    const live = s.sockets.find((w) => !w.closed);
    if (old && live) {
      live.send(frame(old));
      cov.fault("dup_frame", true);
    }
    // The previous profile's socket, if any, speaks up after the switch.
    const other = r.servers[1 - m.server];
    const ghost = other.sockets.at(-1);
    if (ghost) ghost.fire("message", JSON.stringify(frame(other.post(9))));
  }
}

class Drop extends Cmd {
  name = "drop";
  constructor(readonly code: 1006 | 4000 | 4004) {
    super();
  }
  check = (m: Readonly<Model>) => m.status === "connected";
  async apply(m: Model, r: Real) {
    const live = r.servers[m.server].sockets.find((w) => !w.closed);
    if (!live) return;
    live.serverClose(this.code);
    if (this.code === 4004) {
      // A revoked credential: the server now answers 401.
      m.version[m.server] = "401";
      r.servers[m.server].version = "401";
      m.status = "unauthorized";
      await r.clock.advance(1);
      expect(r.bridge.state.status).toBe("unauthorized");
      cov.fault("revoked_4004", true);
      return;
    }
    if (this.code === 1006) {
      // Until the backoff timer fires, the content stays and the state says so.
      expect(r.bridge.state.status).toBe("reconnecting");
      cov.state("reconnecting");
    }
    await r.clock.advance(this.code === 4000 ? 1 : 20_000);
    cov.fault(this.code === 4000 ? "resync_4000" : "drop_1006", r.bridge.state.status === "connected");
    if (this.code === 4000) expect(r.events.some((x) => x.e.type === "resync")).toBe(true);
  }
  toString = () => `drop(${this.code})`;
}

class HalfOpen extends Cmd {
  name = "half_open";
  constructor(readonly wake: boolean) {
    super();
  }
  check = (m: Readonly<Model>) => m.status === "connected";
  async apply(m: Model, r: Real) {
    const s = r.servers[m.server];
    const live = s.sockets.find((w) => !w.closed);
    if (!live) return;
    live.dead = true;
    s.post(1);
    if (this.wake) {
      // A wake finds it well before the heartbeat would.
      r.bridge.wake();
      await r.clock.advance(WAKE_MS + 2_000);
    } else {
      // Pings go unanswered: still "connected" until the deadline.
      await r.clock.advance(DEAD_MS - 1_000);
      expect(r.bridge.state.status).toBe("connected");
      await r.clock.advance(3_000);
    }
    expect(live.closed).toBe(true);
    cov.fault(this.wake ? "half_open_wake" : "half_open_heartbeat", r.bridge.state.status === "connected");
  }
  toString = () => `half_open(${this.wake ? "wake" : "heartbeat"})`;
}

class Wake extends Cmd {
  name = "wake";
  async apply(m: Model, r: Real) {
    const before = r.servers[m.server].sockets.length;
    r.bridge.wake();
    await r.clock.advance(WAKE_MS + 2_000);
    // A live socket answers the probe: no reconnect.
    if (m.status === "connected") expect(r.servers[m.server].sockets.length).toBe(before);
  }
}

class Down extends Cmd {
  name = "down";
  check = (m: Readonly<Model>) => m.up[m.server];
  async apply(m: Model, r: Real) {
    const s = r.servers[m.server];
    s.up = false;
    m.up[m.server] = false;
    for (const w of s.sockets) w.serverClose(1006);
    if (!sticky(m.status)) m.status = "offline";
    await r.clock.advance(20_000);
  }
}

class Up extends Cmd {
  name = "up";
  check = (m: Readonly<Model>) => !m.up[m.server];
  async apply(m: Model, r: Real) {
    r.servers[m.server].up = true;
    m.up[m.server] = true;
    if (m.status === "offline") handshake(m);
    await r.clock.advance(20_000);
    cov.fault("server_down", r.bridge.state.status === m.status);
  }
}

class SetVersion extends Cmd {
  name = "version";
  constructor(readonly v: Version) {
    super();
  }
  async apply(m: Model, r: Real) {
    const s = r.servers[m.server];
    s.version = this.v;
    m.version[m.server] = this.v;
    // Applies at the next handshake: the user's Retry.
    await r.bridge.retry();
    handshake(m);
    await r.clock.advance(1);
    const tag = this.v === "ok" ? null : this.v;
    if (tag) cov.fault(tag, true);
  }
  toString = () => `version(${this.v})`;
}

class Retry extends Cmd {
  name = "retry";
  async apply(m: Model, r: Real) {
    await r.bridge.retry();
    handshake(m);
  }
}

class Send extends Cmd {
  name = "send";
  constructor(readonly faults: ("500" | "net")[]) {
    super();
  }
  check = (m: Readonly<Model>) => m.status === "connected";
  async apply(m: Model, r: Real) {
    const s = r.servers[m.server];
    s.writeFaults = [...this.faults];
    const key = `k${++r.sends}`;
    const p = r.bridge.sendMessage({ chatId: 1, text: "hi", attachments: [], idempotencyKey: key });
    await r.clock.advance(5_000);
    const res = await p;
    const posts = s.requests.filter((q) => q.body?.includes(`"idempotency_key":"${key}"`));
    expect(posts.length).toBe(Math.min(this.faults.length, 2) + 1);
    // Every retry carried the same key.
    for (const q of posts) expect(JSON.parse(q.body!).idempotency_key).toBe(key);
    expect(s.msgs.filter((x) => x.key === key).length).toBe(res.ok || this.faults.includes("net") ? 1 : 0);
    for (const f of this.faults) cov.fault(f === "500" ? "write_500" : "write_lost", res.ok);
  }
  toString = () => `send(${this.faults.join(",")})`;
}

class Switch extends Cmd {
  name = "switch";
  async apply(m: Model, r: Real) {
    m.server = m.server === 0 ? 1 : 0;
    r.baseline = r.events.length;
    // A new profile session: nothing from before it is owed.
    r.servers[m.server].firstHello = undefined;
    await r.bridge.configure({ serverUrl: r.servers[m.server].url, bearerToken: "t" });
    handshake(m);
    await r.clock.advance(1);
  }
}

const commands = [
  fc.integer({ min: 1, max: 4 }).map((n) => new Post(n)),
  fc.constant(new Stale()),
  fc.constantFrom(1006 as const, 4000 as const, 4004 as const).map((c) => new Drop(c)),
  fc.boolean().map((w) => new HalfOpen(w)),
  fc.constant(new Wake()),
  fc.constant(new Down()),
  fc.constant(new Up()),
  fc.constantFrom<Version>("ok", "ok", "partial", "426", "client_too_old", "server_too_old", "use_stable", "401").map((v) => new SetVersion(v)),
  fc.constant(new Retry()),
  fc.array(fc.constantFrom<"500" | "net">("500", "net"), { maxLength: 3 }).map((f) => new Send(f)),
  fc.constant(new Switch()),
];

describe("ClientBridge (MBT)", () => {
  it("matches the model over generated sequences", async () => {
    await runMbt(
      fc.asyncProperty(mbtCommands(config, commands, { maxCommands: 20 }), async (cmds) => {
        cov.sequence();
        const clock = new Clock();
        const ids = { next: 0 };
        const servers = [new FakeServer("http://a.test", ids), new FakeServer("http://b.test", ids)];
        const byOrigin = (u: string) => servers.find((s) => u.startsWith(s.url) || u.startsWith(s.url.replace("http", "ws")))!;
        const real: Real = { servers, clock, events: [], baseline: 0, sends: 0, bridge: null as unknown as ClientBridge };
        real.bridge = new ClientBridge(
          { serverUrl: servers[0].url, bearerToken: "t" },
          {
            fetch: ((input: string, init: RequestInit) => {
              const s = byOrigin(input);
              const path = input.slice(s.url.length);
              return new Promise<Response>((resolve, reject) => {
                init.signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
                s.fetch(path, init).then(resolve, reject);
              });
            }) as unknown as typeof fetch,
            openWs: (url, headers) => byOrigin(url).open(url, headers),
            timers: clock,
            // Axe Edge: a stable server only on its own protocol.
            app: { kind: "edge", version: "0.17.0-edge.1.abc1234" },
          },
        );
        real.bridge.onEvent((e) => {
          real.events.push({ server: servers.indexOf(byOrigin(real.bridge.serverUrl)), e });
        });
        real.bridge.onState((st) => {
          const s = byOrigin(real.bridge.serverUrl);
          if (st.status === "connected" && s.firstHello === undefined) s.firstHello = s.msgs.at(-1)?.id ?? 0;
        });
        await real.bridge.start();
        await clock.advance(1);
        const model: Model = { server: 0, version: ["ok", "ok"], up: [true, true], status: "connected" };
        await fc.asyncModelRun(() => ({ model, real }), cmds);
        real.bridge.stop();
      }),
      config,
      COMMAND,
    );
    cov.write(config, COMMAND);
    console.log(cov.markdown(config, COMMAND));
    const missing = cov.missing();
    expect(missing.invariants).toEqual([]);
    expect(missing.states).toEqual([]);
    expect(missing.transitions).toEqual([]);
    expect(missing.faults).toEqual([]);
    expect(missing.guards).toEqual([]);
  }, 120_000);
});
