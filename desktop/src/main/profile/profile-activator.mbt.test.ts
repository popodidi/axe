/**
 * Model-based test of profile activation, through the real IPC handlers
 * (registerIpc, its validators and sender check) into the real
 * ProfileStore (a temp `profiles.json`), the real ProfileActivator and the
 * real ClientBridge, against fake axe servers at the transport and fake
 * server/node daemons (what PR 4's supervisor will run) on a virtual clock.
 *
 * Generated: creating local and remote profiles (with and without a node),
 * switching (one at a time, two at once, and a second switch landing at
 * any point inside the first), editing a key (right or wrong), the server's
 * version skew (compatible, partial capabilities, 426, client too old,
 * server too old), a server going down and up, deleting profiles, quitting;
 * faults: a server that will not start, a node that will not start or
 * will not stop, an external server already on the port, a Keychain that
 * refuses. After every step:
 *
 * - strictly one active profile (store, activator and the renderer's view
 *   agree), and no inactive profile has a running server, a running node
 *   or an open socket;
 * - an external server is never stopped;
 * - every switch ran in order: disconnect client, stop node, stop server,
 *   swap pointers, start server, start node, connect client;
 * - the state is the model's: the active profile, the switch phase, and
 *   the client's status (connected, degraded without threads, offline,
 *   unauthorized, client or server too old);
 * - no key, nor its ciphertext, appears in anything that crosses IPC (every
 *   reply and push, connection states, chat events) or in the console.
 */
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Coverage, fc, mbtCommands, mbtConfig, runMbt } from "@axe-os/ui/testing";
import { CH } from "../../shared/ipc";
import { SWITCH_STEPS, type ProfilesState, type SwitchStep } from "../../shared/profiles";
import { CAP } from "../../shared/protocol";
import { fakeBox } from "../../test/fake-box";
import { ClientBridge, type Timers, type WsLike } from "../client/client-bridge";
import { probeServer } from "../client/probe";
import { DraftStore } from "../drafts";
import { profilesState, registerIpc } from "../ipc";
import type { NodePart, ServerPart } from "./parts";
import { ProfileActivator } from "./profile-activator";
import { ProfileStore, serverUrlOf, type Profile } from "./profile-store";

const config = mbtConfig({ cases: 100, seed: 20261215 });
const COMMAND = "npm -w axe-desktop test";
const ALL = [CAP.chatWs, CAP.threads, CAP.press, CAP.voiceWebm];
type Version = "ok" | "partial" | "426" | "client_too_old" | "server_too_old";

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

const flush = async (n = 30) => {
  for (let i = 0; i < n; i++) await Promise.resolve();
};

class FakeWs implements WsLike {
  handlers: Record<string, ((...a: unknown[]) => void)[]> = {};
  closed = false;
  on(ev: string, cb: (...a: never[]) => void) {
    (this.handlers[ev] ??= []).push(cb as (...a: unknown[]) => void);
  }
  fire(ev: string, ...a: unknown[]) {
    for (const h of this.handlers[ev] ?? []) h(...a);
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

/** One axe server: a remote one, or a local one a daemon brings up. */
class FakeServer {
  up: boolean;
  version: Version = "ok";
  /** The key it accepts (none: it asks for none). */
  key: string | undefined;
  sockets: FakeWs[] = [];
  /** Every Authorization header it saw, for the leak check's positive control. */
  seen = new Set<string>();
  constructor(
    readonly url: string,
    up: boolean,
    key?: string,
  ) {
    this.up = up;
    this.key = key;
  }
  get open() {
    return this.sockets.filter((w) => !w.closed);
  }
  down() {
    this.up = false;
    for (const w of this.sockets) w.serverClose(1006);
  }
  private authed(h: Record<string, string>) {
    if (h.authorization) this.seen.add(h.authorization);
    return this.key === undefined || h.authorization === `Bearer ${this.key}`;
  }
  openWs(headers: Record<string, string>) {
    const ws = new FakeWs();
    this.sockets.push(ws);
    queueMicrotask(() => {
      if (!this.up) return ws.serverClose(1006);
      if (!this.authed(headers)) return ws.serverClose(4004);
      ws.fire("message", JSON.stringify({ type: "hello", protocol: 2, min_protocol: 0, capabilities: this.caps(), server_version: "t", principal: "owner", last: 0 }));
    });
    return ws;
  }
  private caps() {
    return this.version === "partial" ? [CAP.chatWs, CAP.press] : ALL;
  }
  async fetch(path: string, init: RequestInit): Promise<Response> {
    const h = (init.headers ?? {}) as Record<string, string>;
    if (!this.up) throw new TypeError("fetch failed");
    if (path === "/healthz") return new Response("ok");
    if (!this.authed(h)) return Response.json({ error: "unauthorized" }, { status: 401 });
    if (path === "/api/version") {
      const v = (protocol: number, min: number) => Response.json({ version: "t", commit: null, protocol, min_protocol: min, capabilities: this.caps() });
      switch (this.version) {
        case "426":
          return Response.json({ code: "upgrade_required", error: "upgrade required", min_protocol: 3 }, { status: 426 });
        case "client_too_old":
          return v(4, 3);
        case "server_too_old":
          return v(1, 0);
        default:
          return v(2, 0);
      }
    }
    if (path === "/api/chats") return Response.json({ chats: [] });
    return Response.json({ error: "not found" }, { status: 404 });
  }
}

type Kind = "local" | "external" | "remote";
type MP = {
  id: string;
  kind: Kind;
  node: boolean;
  /** The key the profile holds is the one its server accepts. */
  goodKey: boolean;
  version: Version;
  up: boolean;
  startFails: boolean;
  nodeFails: boolean;
  nodeStuck: boolean;
};
type Model = {
  profiles: MP[];
  active: string | null;
  phase: "idle" | "ready" | "failed";
  /** Why the phase is failed: the target's server would not start, or
   * the current node would not stop (the switch was cancelled). */
  failure: "start" | "stop" | null;
  /** The activator still tracks the active profile's node as running. */
  nodeTracked: boolean;
  /** The active node as it started. */
  node: "running" | "failed" | "off";
  /** The client's status as of its last handshake (sticky states wait for one). */
  client: string;
  quit: boolean;
  n: number;
};

type Event = { step?: SwitchStep; call?: string; profile: string | null };

type Real = {
  dir: string;
  store: ProfileStore;
  activator: ProfileActivator;
  bridge: ClientBridge;
  clock: Clock;
  servers: Map<string, FakeServer>;
  /** Managed daemons running now. */
  running: { server: Set<string>; node: Set<string> };
  /** External servers stopped (must stay empty). */
  externalStops: string[];
  events: Event[];
  /** Everything that crossed IPC: replies, pushes, states, events. */
  wire: string[];
  console: string[];
  keys: string[];
  /** Ordering breaches seen mid-switch. */
  violations: string[];
  /** Every ciphertext the store ever wrote. */
  ciphers: string[];
  call: (ch: string, ...args: unknown[]) => Promise<unknown>;
  byId: (id: string) => MP;
};

const cov = new Coverage("profile-activator", {
  states: ["ready:connected", "ready:offline", "ready:unauthorized", "ready:client_too_old", "ready:server_too_old", "failed", "idle"],
  transitions: ["create", "switch", "concurrent", "interrupted", "edit_key", "version", "down", "up", "delete", "fault", "quit"],
  guards: ["capabilities:threads", "node:enabled"],
  invariants: ["single_active", "inactive_idle", "one_socket", "external_untouched", "switch_order", "state", "no_key_leak"],
  faults: ["server_start_fail", "node_start_fail", "node_stop_fail", "external_server", "keychain_fail", "offline", "401", "426", "client_too_old", "server_too_old", "partial", "concurrent", "interrupted"],
});

const APP = { url: "file:///app/out/renderer/index.html" };

function clientStatus(p: MP) {
  if (!p.up) return "offline";
  if (!p.goodKey) return "unauthorized";
  if (p.version === "426" || p.version === "client_too_old") return "client_too_old";
  if (p.version === "server_too_old") return "server_too_old";
  return "connected";
}

const sticky = (s: string) => s === "unauthorized" || s === "client_too_old" || s === "server_too_old";

/** A handshake ran: the client's status follows the active server. */
function handshake(m: Model) {
  const p = m.profiles.find((x) => x.id === m.active);
  m.client = p ? clientStatus(p) : "none";
}

/** The model's outcome of (re)activating `id` from the current state. */
function activate(m: Model, id: string | null) {
  const cur = m.active ? m.profiles.find((p) => p.id === m.active) : undefined;
  if (cur && m.nodeTracked && cur.nodeStuck) {
    // The old node would not stop: the switch is cancelled and the client
    // reconnects to the current profile.
    m.phase = "failed";
    m.failure = "stop";
    handshake(m);
    return;
  }
  m.active = id;
  const p = id ? m.profiles.find((x) => x.id === id) : undefined;
  if (!p) {
    m.phase = "idle";
    m.failure = null;
    m.nodeTracked = false;
    m.node = "off";
    m.client = "none";
  } else if (p.kind === "local" && p.startFails) {
    m.phase = "failed";
    m.failure = "start";
    m.nodeTracked = false;
    m.node = "off";
    m.client = "none";
  } else {
    m.phase = "ready";
    m.failure = null;
    m.nodeTracked = p.node && (!p.nodeFails || p.nodeStuck);
    m.node = !p.node ? "off" : p.nodeFails ? "failed" : "running";
    handshake(m);
  }
}

async function settle(r: Real) {
  for (let i = 0; i < 5; i++) {
    await r.activator.whenIdle();
    await r.clock.advance(20_000);
  }
}

async function check(m: Model, r: Real) {
  await settle(r);
  const a = r.activator.state;
  const view = (await r.call(CH.getProfiles)) as ProfilesState;

  // Strictly one active profile, and everyone agrees which.
  expect(a.activeId).toBe(m.active);
  expect(r.store.activeId).toBe(m.active);
  expect(view.activation.activeId).toBe(m.active);
  expect(view.profiles.map((p) => p.id).sort()).toEqual(m.profiles.map((p) => p.id).sort());
  cov.invariant("single_active");

  // Nothing of an inactive profile runs.
  for (const id of r.running.server) expect(id).toBe(m.active);
  for (const id of r.running.node) expect(id).toBe(m.active);
  for (const [id, s] of r.servers) if (id !== m.active) expect(s.open.length, `socket open to inactive ${id}`).toBe(0);
  cov.invariant("inactive_idle");
  expect([...r.servers.values()].reduce((n, s) => n + s.open.length, 0)).toBeLessThanOrEqual(1);
  cov.invariant("one_socket");

  expect(r.externalStops).toEqual([]);
  for (const p of m.profiles) if (p.kind === "external") expect(r.servers.get(p.id)!.up).toBe(p.up);
  cov.invariant("external_untouched");

  // Every switch ran its steps in order (an interrupted one stops early).
  let last = -1;
  for (const e of r.events) {
    const at = e.step ? SWITCH_STEPS.indexOf(e.step) : -1;
    if (e.step === "disconnect_client") last = 0;
    else if (e.step) {
      expect(at, `step ${e.step} after ${SWITCH_STEPS[last]}`).toBeGreaterThan(last);
      last = at;
    } else if (e.call) {
      // A part that failed to start is cleaned up within its start step.
      const want: Record<string, string[]> = {
        "stop:node": ["stop_node", "start_node"],
        "stop:server": ["stop_server", "start_server"],
        "start:server": ["start_server"],
        "start:node": ["start_node"],
        // A cancelled switch reconnects to the current profile.
        connect: ["connect_client", "stop_node", "stop_server"],
      };
      if (want[e.call]) expect(want[e.call], `${e.call} during ${SWITCH_STEPS[last]}`).toContain(SWITCH_STEPS[last]);
    }
  }
  expect(r.violations).toEqual([]);
  cov.invariant("switch_order");

  // The phase and the client's status follow the model.
  const p = m.active ? r.byId(m.active) : undefined;
  if (!m.quit) {
    expect(a.phase).toBe(m.phase);
    if (!p) {
      cov.state("idle");
    } else if (m.failure === "start") {
      expect([...r.servers.values()].every((s) => s.open.length === 0)).toBe(true);
      expect(r.running.server.size + r.running.node.size).toBe(0);
      cov.state("failed");
    } else {
      if (m.failure === "stop") {
        cov.state("failed");
        expect(r.running.node.has(p.id)).toBe(m.node === "running");
      }
      expect(r.bridge.state.status).toBe(m.client);
      expect(r.bridge.serverUrl).toBe(r.servers.get(p.id)!.url);
      if (m.phase === "ready") cov.state(`ready:${m.client}`);
      if (m.client === "connected") {
        expect(r.servers.get(p.id)!.open.length).toBe(1);
        const threads = r.bridge.state.capabilities.includes(CAP.threads);
        cov.guard("capabilities:threads", threads);
        expect(threads).toBe(p.version !== "partial");
      }
      if (m.phase === "ready") cov.guard("node:enabled", p.node);
      if (p.node && m.phase === "ready") {
        expect(a.node).toBe(m.node);
        expect(r.running.node.has(p.id)).toBe(m.node === "running");
      }
    }
    cov.invariant("state");
  }

  // No key, nor its ciphertext, ever crosses IPC or reaches the console.
  r.wire.push(JSON.stringify(view), JSON.stringify(r.bridge.state), JSON.stringify(a));
  const file = join(r.dir, "profiles.json");
  const secrets = existsSync(file) ? Object.values(JSON.parse(readFileSync(file, "utf8")).secrets as Record<string, string>) : [];
  r.ciphers.push(...secrets);
  const all = r.wire.join("\n") + r.console.join("\n");
  for (const k of [...r.keys, ...r.ciphers]) expect(all.includes(k), `leaked ${k.slice(0, 6)}…`).toBe(false);
  cov.invariant("no_key_leak");
}

abstract class Cmd implements fc.AsyncCommand<Model, Real> {
  abstract name: string;
  check(m: Readonly<Model>) {
    return !m.quit;
  }
  abstract apply(m: Model, r: Real): Promise<void>;
  async run(m: Model, r: Real) {
    const from = m.active ? `${m.phase}` : "idle";
    await this.apply(m, r);
    await check(m, r);
    cov.transition(from, this.name, m.active ? m.phase : "idle");
  }
  toString() {
    return this.name;
  }
}

class Create extends Cmd {
  name = "create";
  constructor(
    readonly kind: Kind,
    readonly node: boolean,
    readonly activate: boolean,
    readonly keychainFails: boolean,
  ) {
    super();
  }
  async apply(m: Model, r: Real) {
    const n = ++m.n;
    const key = `axe_live_SECRET_${n}_${"k".repeat(8)}`;
    const nodeKey = `axe_node_SECRET_${n}`;
    const port = 9000 + n;
    const input =
      this.kind === "remote"
        ? { name: `Remote ${n}`, server: { mode: "remote", url: `https://r${n}.example`, apiKey: key }, node: { enabled: this.node, nodeKey: this.node ? nodeKey : undefined } }
        : { name: `Local ${n}`, server: { mode: "local", listen: `127.0.0.1:${port}` }, node: { enabled: this.node } };
    if (this.kind === "remote") r.keys.push(key, ...(this.node ? [nodeKey] : []));
    keychain.fail = this.keychainFails && this.kind === "remote";
    const res = (await r.call(CH.createProfile, input, this.activate)) as { ok: boolean; status?: number; value?: { id: string } };
    keychain.fail = false;
    if (this.keychainFails && this.kind === "remote") {
      expect(res).toMatchObject({ ok: false, status: 503 });
      cov.fault("keychain_fail", true);
      return;
    }
    expect(res.ok).toBe(true);
    const id = res.value!.id;
    const url = this.kind === "remote" ? `https://r${n}.example` : `http://127.0.0.1:${port}`;
    r.servers.set(id, new FakeServer(url, this.kind !== "local", this.kind === "remote" ? key : undefined));
    m.profiles.push({ id, kind: this.kind, node: this.node, goodKey: true, version: "ok", up: true, startFails: false, nodeFails: false, nodeStuck: false });
    if (this.kind === "external") cov.fault("external_server", true);
    if (this.activate) activate(m, id);
  }
  toString = () => `create(${this.kind}${this.node ? "+node" : ""}${this.activate ? ",activate" : ""}${this.keychainFails ? ",keychain_fail" : ""})`;
}

const keychain = { fail: false };

abstract class OnProfile extends Cmd {
  constructor(readonly i: number) {
    super();
  }
  check(m: Readonly<Model>) {
    return !m.quit && m.profiles.length > 0;
  }
  pick(m: Model) {
    return m.profiles[this.i % m.profiles.length];
  }
}

class Switch extends OnProfile {
  name = "switch";
  async apply(m: Model, r: Real) {
    const p = this.pick(m);
    const res = (await r.call(CH.switchProfile, p.id)) as { ok: boolean };
    expect(res.ok).toBe(true);
    activate(m, p.id);
  }
  toString = () => `switch(${this.i})`;
}

/** Two switches at once, or the second landing `delay` microtasks into the first. */
class Race extends Cmd {
  name: string;
  constructor(
    readonly i: number,
    readonly j: number,
    readonly delay: number | null,
  ) {
    super();
    this.name = delay === null ? "concurrent" : "interrupted";
  }
  check(m: Readonly<Model>) {
    // A stuck node makes the outcome depend on timing; keep races clean.
    return !m.quit && m.profiles.length > 1 && !m.profiles.some((p) => p.nodeStuck);
  }
  async apply(m: Model, r: Real) {
    const a = m.profiles[this.i % m.profiles.length];
    const b = m.profiles[this.j % m.profiles.length];
    const first = r.call(CH.switchProfile, a.id);
    if (this.delay !== null) await flush(this.delay);
    const second = r.call(CH.switchProfile, b.id);
    const [ra, rb] = (await Promise.all([first, second])) as { ok: boolean; value: { activeId: string } }[];
    // Both callers see the settled outcome: the last request wins.
    expect(rb.value.activeId).toBe(b.id);
    expect(ra.ok && rb.ok).toBe(true);
    activate(m, b.id);
    cov.fault(this.name as "concurrent" | "interrupted", true);
  }
  toString = () => `${this.name}(${this.i},${this.j}${this.delay === null ? "" : `,+${this.delay}`})`;
}

class EditKey extends OnProfile {
  name = "edit_key";
  constructor(
    i: number,
    readonly good: boolean,
  ) {
    super(i);
  }
  check(m: Readonly<Model>) {
    return super.check(m) && m.profiles.some((p) => p.kind === "remote");
  }
  async apply(m: Model, r: Real) {
    const remotes = m.profiles.filter((p) => p.kind === "remote");
    const p = remotes[this.i % remotes.length];
    const s = r.servers.get(p.id)!;
    const key = this.good ? s.key! : `axe_live_SECRET_wrong_${++m.n}`;
    r.keys.push(key);
    const res = (await r.call(CH.updateProfile, p.id, { apiKey: key })) as { ok: boolean };
    expect(res.ok).toBe(true);
    p.goodKey = this.good;
    if (m.active === p.id) activate(m, p.id);
    if (!this.good) cov.fault("401", true);
  }
  toString = () => `edit_key(${this.i},${this.good ? "good" : "wrong"})`;
}

class SetVersion extends OnProfile {
  name = "version";
  constructor(
    i: number,
    readonly v: Version,
  ) {
    super(i);
  }
  async apply(m: Model, r: Real) {
    const p = this.pick(m);
    p.version = this.v;
    r.servers.get(p.id)!.version = this.v;
    // Applies at the next handshake: the user's Retry.
    if (m.active === p.id && m.failure !== "start") {
      await r.call(CH.retry);
      handshake(m);
    }
    if (this.v !== "ok") cov.fault(this.v, true);
  }
  toString = () => `version(${this.i},${this.v})`;
}

class Down extends OnProfile {
  name = "down";
  check(m: Readonly<Model>) {
    return super.check(m) && m.profiles.some((p) => p.kind !== "local" && p.up);
  }
  async apply(m: Model, r: Real) {
    const c = m.profiles.filter((p) => p.kind !== "local" && p.up);
    const p = c[this.i % c.length];
    p.up = false;
    r.servers.get(p.id)!.down();
    if (m.active === p.id && m.failure !== "start" && !sticky(m.client)) m.client = "offline";
    cov.fault("offline", true);
  }
}

class Up extends OnProfile {
  name = "up";
  check(m: Readonly<Model>) {
    return super.check(m) && m.profiles.some((p) => !p.up);
  }
  async apply(m: Model, r: Real) {
    const c = m.profiles.filter((p) => !p.up);
    const p = c[this.i % c.length];
    p.up = true;
    r.servers.get(p.id)!.up = true;
    // The bridge's backoff reconnects by itself.
    if (m.active === p.id && m.client === "offline") handshake(m);
  }
}

class Fault extends OnProfile {
  name = "fault";
  constructor(
    i: number,
    readonly f: "startFails" | "nodeFails" | "nodeStuck",
  ) {
    super(i);
  }
  async apply(m: Model) {
    const p = this.pick(m);
    p[this.f] = !p[this.f];
  }
  toString = () => `fault(${this.i},${this.f})`;
}

class Delete extends OnProfile {
  name = "delete";
  async apply(m: Model, r: Real) {
    const p = this.pick(m);
    const res = (await r.call(CH.deleteProfile, p.id)) as { ok: boolean; status?: number };
    if (m.active === p.id) {
      activate(m, null);
      if (m.active === p.id) {
        // Its node would not stop: the profile stays.
        expect(res).toMatchObject({ ok: false, status: 409 });
        return;
      }
    }
    expect(res.ok).toBe(true);
    m.profiles = m.profiles.filter((x) => x !== p);
    r.servers.get(p.id)!.down();
    r.servers.delete(p.id);
  }
}

class Quit extends Cmd {
  name = "quit";
  // Quitting ends the sequence: only once there is something to quit.
  check = (m: Readonly<Model>) => !m.quit && m.profiles.length > 1 && m.active !== null;
  async apply(m: Model, r: Real) {
    r.activator.quit();
    m.quit = true;
    await settle(r);
    for (const s of r.servers.values()) expect(s.open.length).toBe(0);
    // The active profile's daemons outlive the window (§3.5); nothing else runs.
    for (const id of [...r.running.server, ...r.running.node]) expect(id).toBe(m.active);
  }
}

const idx = fc.nat({ max: 7 });
const commands = [
  fc.tuple(fc.constantFrom<Kind>("local", "external", "remote", "remote"), fc.boolean(), fc.boolean(), fc.constantFrom(false, false, false, true)).map(([k, n, a, f]) => new Create(k, n, a, f)),
  idx.map((i) => new Switch(i)),
  idx.map((i) => new Switch(i)),
  fc.tuple(idx, idx).map(([i, j]) => new Race(i, j, null)),
  fc.tuple(idx, idx, fc.nat({ max: 40 })).map(([i, j, d]) => new Race(i, j, d)),
  fc.tuple(idx, fc.boolean()).map(([i, g]) => new EditKey(i, g)),
  fc.tuple(idx, fc.constantFrom<Version>("ok", "ok", "partial", "426", "client_too_old", "server_too_old")).map(([i, v]) => new SetVersion(i, v)),
  idx.map((i) => new Down(i)),
  idx.map((i) => new Up(i)),
  idx.map((i) => new Up(i)),
  fc.tuple(idx, fc.constantFrom("startFails" as const, "nodeFails" as const, "nodeStuck" as const)).map(([i, f]) => new Fault(i, f)),
  idx.map((i) => new Delete(i)),
  fc.constant(new Quit()),
];

function build(): Real {
  const dir = mkdtempSync(join(tmpdir(), "axe-activator-"));
  const clock = new Clock();
  const servers = new Map<string, FakeServer>();
  const running = { server: new Set<string>(), node: new Set<string>() };
  const events: Event[] = [];
  const externalStops: string[] = [];
  const wire: string[] = [];
  const byUrl = (u: string) => [...servers.values()].find((s) => u.startsWith(s.url) || u.startsWith(s.url.replace(/^http/, "ws")));
  const store = new ProfileStore({
    file: join(dir, "profiles.json"),
    root: join(dir, "profiles"),
    box: fakeBox({ fail: () => keychain.fail }),
  });
  const real = { dir, store, clock, servers, running, events, externalStops, wire, console: [] as string[], keys: [] as string[], ciphers: [] as string[], violations: [] as string[] } as unknown as Real;
  const model = () => real.byId;
  // Daemons stop and start only with the client disconnected.
  const quiet = (what: string) => {
    const open = [...servers.values()].reduce((n, s) => n + s.open.length, 0);
    if (open) real.violations.push(`${what} with ${open} socket(s) open`);
  };
  // The daemons PR 4 supervises: starting a local server brings its fake
  // server up; an external one is already up and never stopped.
  const server: ServerPart = {
    async start(p: Profile) {
      events.push({ call: "start:server", profile: p.id });
      quiet("start:server");
      await flush(3);
      const mp = model()(p.id);
      if (p.server.mode === "remote") return "remote";
      if (mp.kind === "external") return "external";
      if (mp.startFails) throw new Error("the daemon exited at once");
      running.server.add(p.id);
      servers.get(p.id)!.up = true;
      return "running";
    },
    async stop(p: Profile) {
      events.push({ call: "stop:server", profile: p.id });
      quiet("stop:server");
      await flush(3);
      const mp = model()(p.id);
      if (mp?.kind === "external") return;
      if (running.server.delete(p.id)) servers.get(p.id)?.down();
    },
  };
  const node: NodePart = {
    async start(p: Profile, s) {
      events.push({ call: "start:node", profile: p.id });
      quiet("start:node");
      expect(s.url).toBe(serverUrlOf(p));
      await flush(3);
      if (model()(p.id).nodeFails) throw new Error("the node could not register");
      running.node.add(p.id);
      return "running";
    },
    async stop(p: Profile) {
      events.push({ call: "stop:node", profile: p.id });
      quiet("stop:node");
      await flush(3);
      if (model()(p.id)?.nodeStuck) throw new Error("drain timed out");
      running.node.delete(p.id);
    },
  };
  const bridge = new ClientBridge(
    { serverUrl: "" },
    {
      fetch: ((input: string, init: RequestInit) => {
        const s = byUrl(input);
        if (!s) return Promise.reject(new TypeError("fetch failed"));
        return s.fetch(input.slice(s.url.length).replace(/\?.*$/, ""), init);
      }) as unknown as typeof fetch,
      openWs: (url, headers) => {
        const s = byUrl(url);
        if (!s) throw new Error("no server");
        return s.openWs(headers);
      },
      timers: clock,
    },
  );
  const activator = new ProfileActivator({
    store,
    server,
    node,
    client: {
      disconnect: () => {
        events.push({ call: "disconnect", profile: null });
        bridge.stop();
      },
      connect: (cfg) => {
        events.push({ call: "connect", profile: null });
        return bridge.configure(cfg);
      },
    },
    pointers: () => {},
    onStep: (step, profile) => events.push({ step, profile }),
  });
  const handlers = new Map<string, (e: never, ...a: unknown[]) => unknown>();
  const drafts = new DraftStore(join(dir, "drafts.json"));
  const notify = () => wire.push(JSON.stringify(profilesState(store, activator)));
  activator.onChange((a) => wire.push(JSON.stringify(a)));
  bridge.onState((s) => wire.push(JSON.stringify(s)));
  bridge.onEvent((e) => wire.push(JSON.stringify(e)));
  registerIpc(
    { handle: (c, fn) => void handlers.set(c, fn), on: () => {} },
    {
      bridge,
      drafts,
      profiles: {
        store,
        activator,
        probe: (cfg) =>
          probeServer(cfg, ((input: string, init: RequestInit) => {
            const s = byUrl(input);
            return s ? s.fetch(input.slice(s.url.length), init) : Promise.reject(new TypeError("fetch failed"));
          }) as unknown as typeof fetch),
        detectLocal: async () => false,
        reveal: () => {},
        notify,
      },
      cli: { installer: undefined as never, copy: () => {} },
      app: { rendererFile: "/app/out/renderer/index.html" },
      openExternal: async () => {},
      trace: (channel, reply) => wire.push(`${channel} ${JSON.stringify(reply)}`),
    },
  );
  real.activator = activator;
  real.bridge = bridge;
  real.call = async (ch, ...args) => handlers.get(ch)!({ senderFrame: APP } as never, ...args);
  return real;
}

describe("ProfileActivator (MBT)", () => {
  const logged: string[] = [];
  beforeAll(() => {
    for (const k of ["log", "warn", "error", "info", "debug"] as const)
      vi.spyOn(console, k).mockImplementation((...a: unknown[]) => void logged.push(a.map(String).join(" ")));
  });
  afterAll(() => vi.restoreAllMocks());

  it("keeps one active profile, switches in order, and never leaks a key", async () => {
    await runMbt(
      fc.asyncProperty(mbtCommands(config, commands, { maxCommands: 24, size: "+2" }), async (cmds) => {
        cov.sequence();
        const real = build();
        const model: Model = { profiles: [], active: null, phase: "idle", failure: null, nodeTracked: false, node: "off", client: "none", quit: false, n: 0 };
        real.byId = (id: string) => model.profiles.find((p) => p.id === id)!;
        real.console = logged;
        // Two saved profiles to start from (the first active), so every
        // generated step has something to act on; faults are toggled on the
        // model and the fakes read them from there.
        await new Create("local", true, true, false).run(model, real);
        await new Create("remote", false, false, false).run(model, real);
        await fc.asyncModelRun(() => ({ model, real }), cmds);
        // The servers did receive the keys (the leak check is not vacuous).
        for (const p of model.profiles)
          if (p.kind === "remote" && model.active === p.id && p.goodKey && p.up && real.bridge.state.status === "connected")
            expect([...real.servers.get(p.id)!.seen].some((h) => h.startsWith("Bearer axe_live_SECRET_"))).toBe(true);
        if (!model.quit) real.activator.quit();
        for (const p of model.profiles) {
          if (p.startFails && p.kind === "local") cov.fault("server_start_fail", true);
          if (p.nodeFails && p.node) cov.fault("node_start_fail", true);
          if (p.nodeStuck && p.node) cov.fault("node_stop_fail", true);
        }
      }),
      config,
      COMMAND,
    );
    cov.write(config, COMMAND);
    const missing = cov.missing();
    expect(missing.invariants).toEqual([]);
    expect(missing.transitions).toEqual([]);
    expect(missing.faults).toEqual([]);
    expect(missing.guards).toEqual([]);
    expect(missing.states).toEqual([]);
  }, 240_000);
});
