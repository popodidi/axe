/**
 * Model-based test of the active profile and its local daemons, through
 * the real IPC handlers (registerIpc, its validators and sender check)
 * into the real ProfileStore (a temp `profiles.json`), the real
 * ProfileActivator, the real ServerController and NodeController (their
 * directories, configs, key files and node journals on disk) and the real
 * ClientBridge, against fake axe servers at the transport and a
 * fault-injecting fake `DaemonSupervisor` (launchd) on virtual time.
 *
 * Generated: creating local and remote profiles (with and without a
 * node), switching (one at a time, two at once, and a second switch landing
 * at any point inside the first), editing a key (right or wrong), the
 * server's version skew, a server going down and up, an external `axe`
 * appearing on an inactive local profile's port, deleting profiles; the
 * local node's active runs and the user's answer when something must stop
 * it (Drain, Force, Cancel); Stop Local Daemons, Restart, the periodic
 * status refresh, a daemon crashing and launchd bringing it back, Quit
 * (daemons keep running), Quit & Stop, relaunching Desktop (adopting its
 * daemons) after an upgrade of the bundled `axe` (restart when idle, else
 * once the runs end, or Restart now). Faults: a server or node in a crash
 * loop, a node that will not unload, a drain slower than its timeout, an
 * external server on the port, a Keychain that refuses. After every step:
 *
 * - strictly one active profile (store, activator and the renderer's view
 *   agree), and every loaded daemon is the active profile's: no inactive
 *   profile has a running server, a running node or an open socket;
 * - each daemon is loaded, running and on the build the model says (a
 *   relaunch adopts a running daemon instead of restarting it);
 * - an external server is never started, stopped or restarted;
 * - the node's runs are drained, killed or left alone as the user chose,
 *   and the user is asked exactly when an active node has runs;
 * - every switch ran in order: disconnect client, stop node, stop server,
 *   swap pointers, start server, start node, connect client; daemons start
 *   and stop only with the client disconnected;
 * - the state is the model's: the active profile, the phase, each part's
 *   status, the pending core restart, and the client's status;
 * - no key, nor its ciphertext, appears in anything that crosses IPC (every
 *   reply and push, connection states, chat events) or in the console.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Coverage, fc, mbtCommands, mbtConfig, runMbt } from "@axe-os/ui/testing";
import { CH } from "../../shared/ipc";
import { SWITCH_STEPS, type PartStatus, type ProfilesState, type SwitchStep } from "../../shared/profiles";
import { CAP } from "../../shared/protocol";
import { fakeBox } from "../../test/fake-box";
import { FakeSupervisor, autoClock } from "../../test/fake-supervisor";
import { ClientBridge, type Timers, type WsLike } from "../client/client-bridge";
import { probeServer } from "../client/probe";
import { DraftStore } from "../drafts";
import { profilesState, registerIpc } from "../ipc";
import { AppSettingsStore } from "../settings";
import { NodeController } from "../node/node-controller";
import { ServerController } from "../server/server-controller";
import type { DaemonName } from "../supervisor/daemon-supervisor";
import type { NodePart, ServerPart, StopHow } from "./parts";
import { ProfileActivator, type DrainQuestion } from "./profile-activator";
import { ProfileStore, serverUrlOf, type Profile } from "./profile-store";

const config = mbtConfig({ cases: 100, seed: 20261215 });
const COMMAND = "npm -w axe-desktop test";
const ALL = [CAP.chatWs, CAP.threads, CAP.press, CAP.voiceWebm];
type Version = "ok" | "partial" | "426" | "client_too_old" | "server_too_old";
type Answer = StopHow | "cancel";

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
  /** A live server answers the bridge's heartbeat. */
  ping() {
    queueMicrotask(() => {
      if (!this.closed) this.fire("pong");
    });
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
  name: string;
  kind: Kind;
  node: boolean;
  /** The key the profile holds is the one its server accepts. */
  goodKey: boolean;
  version: Version;
  /** Its server answers (a local one: while its daemon runs). */
  up: boolean;
  startFails: boolean;
  nodeFails: boolean;
  nodeStuck: boolean;
  slowDrain: boolean;
  /** Runs its node has in flight. */
  runs: number;
};
/** A daemon as launchd has it: always the active profile's. */
type MD = { loaded: boolean; up: boolean; core: string | null };
type Model = {
  profiles: MP[];
  active: string | null;
  phase: "idle" | "ready" | "failed";
  /** Why the phase is failed: the target's server would not start, or
   * the current node would not stop (the switch was cancelled). */
  failure: "start" | "stop" | null;
  d: Record<DaemonName, MD>;
  /** The activator holds the active profile's server part as started. */
  tracked: boolean;
  server: PartStatus;
  node: PartStatus;
  /** Runs shown (as of the last refresh). */
  runs: number | undefined;
  /** A core restart waiting for this many runs. */
  core: number | undefined;
  /** The bundled axe's build. */
  build: string;
  /** The client's status as of its last handshake (sticky states wait for one). */
  client: string;
  /** Drain questions asked so far. */
  asks: number;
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
  sup: FakeSupervisor;
  servers: Map<string, FakeServer>;
  events: Event[];
  /** Ops on daemons of a profile while its server was external (must stay empty). */
  externalOps: string[];
  wire: string[];
  console: string[];
  keys: string[];
  /** Ordering breaches seen mid-switch. */
  violations: string[];
  ciphers: string[];
  asks: DrainQuestion[];
  /** The answer the next drain question gets. */
  answer: Answer;
  build: string;
  call: (ch: string, ...args: unknown[]) => Promise<unknown>;
  byId: (id: string) => MP;
  /** A new Desktop process over the same disk and launchd. */
  boot: () => void;
};

const cov = new Coverage("profile-activator", {
  states: ["ready:connected", "ready:offline", "ready:unauthorized", "ready:client_too_old", "ready:server_too_old", "failed", "idle", "core_pending", "daemons_stopped"],
  transitions: [
    "create", "switch", "concurrent", "interrupted", "edit_key", "version", "down", "up", "delete", "fault", "quit", "external_appears",
    "runs", "runs_end", "stop_daemons", "quit_and_stop", "refresh", "crash", "respawn", "upgrade", "relaunch", "upgrade_relaunch", "restart_now",
  ],
  guards: ["capabilities:threads", "node:enabled", "node:runs", "daemon:adopted"],
  invariants: ["single_active", "inactive_idle", "daemons", "one_socket", "external_untouched", "drain_choice", "switch_order", "state", "no_key_leak"],
  faults: [
    "server_crash_loop", "node_crash_loop", "node_stop_fail", "slow_drain", "external_server", "keychain_fail", "offline", "401", "426",
    "client_too_old", "server_too_old", "partial", "concurrent", "interrupted", "crash", "drain", "force", "cancel", "stale_core",
  ],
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
const curOf = (m: Model) => (m.active ? m.profiles.find((p) => p.id === m.active) : undefined);

/** A handshake ran: the client's status follows the active server. */
function handshake(m: Model) {
  const p = curOf(m);
  m.client = p ? clientStatus(p) : "none";
}

/** Step 1: a loaded node with runs is stopped only as the user answers. */
function guard(m: Model, answer: Answer): Answer {
  const cur = curOf(m);
  if (cur && m.d.node.loaded && m.d.node.up && cur.runs > 0) {
    m.asks++;
    cov.guard("node:runs", true);
    cov.fault(answer, true);
    return answer;
  }
  cov.guard("node:runs", false);
  return "drain";
}

/** Steps 2-3: stop the current daemons, node first. False: the node would
 * not stop (still loaded). */
function stopCurrent(m: Model, how: StopHow): boolean {
  const cur = curOf(m);
  const n = m.d.node;
  if (n.loaded) {
    if (cur?.nodeStuck) {
      cov.fault("node_stop_fail", true);
      return false;
    }
    if (n.up && how === "drain" && cur && cur.runs > 0 && cur.slowDrain) {
      cov.fault("slow_drain", true);
      return false;
    }
    if (cur) cur.runs = 0;
    m.d.node = { loaded: false, up: false, core: null };
  }
  if (m.d.server.loaded) {
    if (cur) cur.up = false;
    m.d.server = { loaded: false, up: false, core: null };
  }
  m.tracked = false;
  return true;
}

/** Start the profile's server and node (steps 5-7), adopting daemons still
 * running for it. */
function bringUp(m: Model, p: MP) {
  const s = m.d.server;
  if (p.kind !== "remote" && s.loaded && s.up) {
    cov.guard("daemon:adopted", true);
    m.server = "running";
  } else if (p.kind !== "remote") {
    // An exited daemon of ours is replaced.
    if (s.loaded) m.d.server = { loaded: false, up: false, core: null };
    if (p.kind === "external" && p.up) {
      m.server = "external";
    } else if (p.startFails) {
      // A crash loop: stopped after the start timeout, with the target's node.
      cov.fault("server_crash_loop", true);
      p.kind = "local";
      p.up = false;
      m.server = "failed";
      if (m.d.node.loaded && !p.nodeStuck) m.d.node = { loaded: false, up: false, core: null };
      if (!m.d.node.loaded) p.runs = 0;
      m.phase = "failed";
      m.failure = "start";
      m.tracked = false;
      m.node = "off";
      m.client = "none";
      return;
    } else {
      // Nothing on the port: Desktop runs its own.
      cov.guard("daemon:adopted", false);
      p.kind = "local";
      p.up = true;
      m.d.server = { loaded: true, up: true, core: m.build };
      m.server = "running";
    }
  } else {
    m.server = "remote";
  }
  m.phase = "ready";
  m.failure = null;
  m.tracked = true;
  if (p.node) {
    const n = m.d.node;
    if (n.loaded && n.up) {
      cov.guard("daemon:adopted", true);
      m.node = "running";
    } else {
      if (n.loaded && p.nodeStuck) {
        // Its leftover would not unload: failed, still loaded.
        m.node = "failed";
      } else if (p.nodeFails) {
        cov.fault("node_crash_loop", true);
        m.d.node = p.nodeStuck ? { loaded: true, up: false, core: m.build } : { loaded: false, up: false, core: null };
        m.node = "failed";
      } else {
        m.d.node = { loaded: true, up: true, core: m.build };
        p.runs = 0;
        m.node = "running";
      }
    }
  } else {
    m.node = "off";
  }
  handshake(m);
}

/** The model's outcome of (re)activating `id` (null: deactivate). */
function activate(m: Model, id: string | null, answer: Answer = "drain") {
  const how = guard(m, answer);
  if (how === "cancel") return;
  m.core = undefined;
  m.runs = undefined;
  if (!stopCurrent(m, how)) {
    // The old node would not stop: the switch is cancelled and the client
    // reconnects to the current profile.
    m.phase = "failed";
    m.failure = "stop";
    handshake(m);
    return;
  }
  m.active = id;
  const p = curOf(m);
  if (!p) {
    m.phase = "idle";
    m.failure = null;
    m.server = "off";
    m.node = "off";
    m.client = "none";
    return;
  }
  bringUp(m, p);
}

/** Stop Local Daemons (and Quit & Stop): true when everything stopped. */
function stopDaemons(m: Model, answer: Answer, quit: boolean): boolean | "cancel" {
  const how = guard(m, answer);
  if (how === "cancel") return "cancel";
  m.core = undefined;
  m.runs = undefined;
  const p = curOf(m);
  const managed = m.server === "running" || m.server === "failed";
  if (!stopCurrent(m, how)) {
    m.phase = "failed";
    m.failure = "stop";
    if (managed && !m.d.server.loaded) m.server = "stopped";
    handshake(m);
    return false;
  }
  if (managed) m.server = "stopped";
  if (p?.node) m.node = "stopped";
  m.phase = p ? "ready" : "idle";
  m.failure = null;
  if (!quit) handshake(m);
  return true;
}

/** What `refresh` reads, and the core restart it starts when idle. */
function refresh(m: Model) {
  const p = curOf(m);
  if (m.quit || !p || m.phase !== "ready") return;
  if (m.d.server.loaded) m.server = m.d.server.up ? "running" : "failed";
  else if (m.tracked && p.kind === "external") m.server = p.up ? "external" : "stopped";
  if (m.d.node.loaded) m.node = m.d.node.up ? "running" : "failed";
  const runs = m.d.node.up ? p.runs : 0;
  m.runs = runs || undefined;
  const stale = (m.d.server.loaded && m.d.server.core !== m.build) || (m.d.node.loaded && m.d.node.core !== m.build);
  m.core = stale && runs > 0 ? runs : undefined;
  if (stale) cov.fault("stale_core", true);
  if (stale && runs === 0) activate(m, p.id, "drain");
}

async function settle(r: Real) {
  for (let i = 0; i < 5; i++) {
    await r.activator.whenIdle();
    await r.clock.advance(20_000);
  }
}

function writeJournal(r: Real, id: string, runs: number) {
  const p = r.store.get(id);
  if (!p?.node.dir) return;
  const dir = join(p.node.dir, "log", ".dispatcher");
  mkdirSync(dir, { recursive: true });
  const logs: Record<string, { path: string; finished: boolean }> = {};
  for (let i = 1; i <= Math.max(runs, 1); i++) logs[i] = { path: `/x/${i}.log`, finished: i > runs };
  writeFileSync(join(dir, "journal.json"), JSON.stringify({ id: "n", generation: "g", pending: null, logs, bot_logs: {} }));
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

  // Every loaded daemon is the active profile's; no socket to another.
  for (const name of ["server", "node"] as const) {
    const proc = r.sup.loaded(name);
    if (proc) expect(proc.spec.profile, `${name} loaded for an inactive profile`).toBe(m.active);
  }
  for (const [id, s] of r.servers) if (id !== m.active) expect(s.open.length, `socket open to inactive ${id}`).toBe(0);
  cov.invariant("inactive_idle");
  expect([...r.servers.values()].reduce((n, s) => n + s.open.length, 0)).toBeLessThanOrEqual(1);
  cov.invariant("one_socket");

  // Each daemon as the model has it: loaded, running, on its build.
  for (const name of ["server", "node"] as const) {
    const proc = r.sup.loaded(name);
    const want = m.d[name];
    expect(!!proc, `${name} loaded`).toBe(want.loaded);
    if (proc) {
      expect(proc.running, `${name} running`).toBe(want.up);
      expect(proc.spec.core, `${name} build`).toBe(want.core);
      if (name === "node") {
        const p = r.store.get(proc.spec.profile)!;
        expect(proc.spec.env.AXE_SERVER).toBe(serverUrlOf(p));
        expect(existsSync(join(p.node.dir!, "config.toml"))).toBe(true);
        // The node key goes to its 0600 file, never into the plist.
        expect(JSON.stringify(proc.spec)).not.toMatch(/SECRET/);
      }
    }
  }
  cov.invariant("daemons");

  expect(r.externalOps).toEqual([]);
  for (const p of m.profiles) if (p.kind === "external") expect(r.servers.get(p.id)!.up).toBe(p.up);
  cov.invariant("external_untouched");

  expect(r.asks.length, "drain questions").toBe(m.asks);
  cov.invariant("drain_choice");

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
        "stop:node": ["stop_node", "start_node", "start_server"],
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

  // The phase, the parts and the client's status follow the model.
  const p = curOf(m);
  if (!m.quit) {
    expect(a.phase).toBe(m.phase);
    expect(a.core?.runs).toBe(m.core);
    expect(a.runs).toBe(m.runs);
    if (m.core !== undefined) cov.state("core_pending");
    if (!p) {
      cov.state("idle");
    } else if (m.failure === "start") {
      expect([...r.servers.values()].every((s) => s.open.length === 0)).toBe(true);
      expect(a.server).toBe("failed");
      cov.state("failed");
    } else {
      if (m.failure === "stop") cov.state("failed");
      expect(r.bridge.state.status).toBe(m.client);
      expect(r.bridge.serverUrl).toBe(r.servers.get(p.id)!.url);
      if (m.phase === "ready") {
        cov.state(`ready:${m.client}`);
        expect(a.server).toBe(m.server);
        if (m.server === "stopped") cov.state("daemons_stopped");
        cov.guard("node:enabled", p.node);
        if (p.node) expect(a.node).toBe(m.node);
      }
      if (m.client === "connected") {
        expect(r.servers.get(p.id)!.open.length).toBe(1);
        const threads = r.bridge.state.capabilities.includes(CAP.threads);
        cov.guard("capabilities:threads", threads);
        expect(threads).toBe(p.version !== "partial");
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
    const from = m.quit ? "quit" : m.active ? `${m.phase}` : "idle";
    await this.apply(m, r);
    await check(m, r);
    cov.transition(from, this.name, m.quit ? "quit" : m.active ? m.phase : "idle");
  }
  toString() {
    return this.name;
  }
}

const keychain = { fail: false };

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
    r.answer = "drain";
    const url = this.kind === "remote" ? `https://r${n}.example` : `http://127.0.0.1:${port}`;
    // The server and the model's profile exist before the activation the
    // create may start (an external server is already up).
    const id = input.name.toLowerCase().replace(" ", "-");
    const mp: MP = { id, name: input.name, kind: this.kind, node: this.node, goodKey: true, version: "ok", up: this.kind !== "local", startFails: false, nodeFails: false, nodeStuck: false, slowDrain: false, runs: 0 };
    r.servers.set(id, new FakeServer(url, this.kind !== "local", this.kind === "remote" ? key : undefined));
    m.profiles.push(mp);
    const res = (await r.call(CH.createProfile, input, this.activate)) as { ok: boolean; status?: number; value?: { id: string } };
    keychain.fail = false;
    if (this.keychainFails && this.kind === "remote") {
      m.profiles.pop();
      r.servers.delete(id);
      expect(res).toMatchObject({ ok: false, status: 503 });
      cov.fault("keychain_fail", true);
      return;
    }
    expect(res).toMatchObject({ ok: true, value: { id } });
    if (this.kind === "external") cov.fault("external_server", true);
    if (this.activate) activate(m, mp.id, "drain");
  }
  toString = () => `create(${this.kind}${this.node ? "+node" : ""}${this.activate ? ",activate" : ""}${this.keychainFails ? ",keychain_fail" : ""})`;
}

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
  constructor(
    i: number,
    readonly answer: Answer,
  ) {
    super(i);
  }
  async apply(m: Model, r: Real) {
    const p = this.pick(m);
    r.answer = this.answer;
    const res = (await r.call(CH.switchProfile, p.id)) as { ok: boolean };
    expect(res.ok).toBe(true);
    activate(m, p.id, this.answer);
  }
  toString = () => `switch(${this.i},${this.answer})`;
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
    // A stuck node or a question makes the outcome depend on timing; keep races clean.
    return !m.quit && m.profiles.length > 1 && !m.profiles.some((p) => p.nodeStuck || p.runs > 0);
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
    // The first may have started its server meanwhile (and the second
    // stopped it again): a port it found free is Desktop's from then on.
    if (a.kind === "external" && !a.up) a.kind = "local";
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
    r.answer = "drain";
    const res = (await r.call(CH.updateProfile, p.id, { apiKey: key })) as { ok: boolean };
    expect(res.ok).toBe(true);
    p.goodKey = this.good;
    if (m.active === p.id) activate(m, p.id, "drain");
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
    return super.check(m) && m.profiles.some((p) => p.kind !== "local" && !p.up);
  }
  async apply(m: Model, r: Real) {
    const c = m.profiles.filter((p) => p.kind !== "local" && !p.up);
    const p = c[this.i % c.length];
    p.up = true;
    r.servers.get(p.id)!.up = true;
    // The bridge's backoff reconnects by itself.
    if (m.active === p.id && m.client === "offline") handshake(m);
  }
}

/** Someone starts their own `axe` on an inactive local profile's port. */
class ExternalAppears extends OnProfile {
  name = "external_appears";
  check(m: Readonly<Model>) {
    return super.check(m) && m.profiles.some((p) => p.kind === "local" && p.id !== m.active);
  }
  async apply(m: Model, r: Real) {
    const c = m.profiles.filter((p) => p.kind === "local" && p.id !== m.active);
    const p = c[this.i % c.length];
    p.kind = "external";
    p.up = true;
    r.servers.get(p.id)!.up = true;
    cov.fault("external_server", true);
  }
}

class Fault extends OnProfile {
  name = "fault";
  constructor(
    i: number,
    readonly f: "startFails" | "nodeFails" | "nodeStuck" | "slowDrain",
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
    r.answer = "drain";
    const res = (await r.call(CH.deleteProfile, p.id)) as { ok: boolean; status?: number };
    if (m.active === p.id) {
      activate(m, null, "drain");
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

/** The active node takes on runs (or they end). */
class Runs extends Cmd {
  name: string;
  constructor(readonly n: number) {
    super();
    this.name = n === 0 ? "runs_end" : "runs";
  }
  check(m: Readonly<Model>) {
    return !m.quit && m.phase === "ready" && m.d.node.up;
  }
  async apply(m: Model, r: Real) {
    const p = curOf(m)!;
    p.runs = this.n;
    writeJournal(r, p.id, this.n);
  }
  toString = () => `runs(${this.n})`;
}

/** The menu bar's Stop Local Daemons, or Quit Desktop & Stop Local Daemons. */
class StopDaemons extends Cmd {
  name: string;
  constructor(
    readonly quit: boolean,
    readonly answer: Answer,
  ) {
    super();
    this.name = quit ? "quit_and_stop" : "stop_daemons";
  }
  check(m: Readonly<Model>) {
    return !m.quit && m.active !== null;
  }
  async apply(m: Model, r: Real) {
    r.answer = this.answer;
    if (this.quit) {
      const quit = await r.activator.quitAndStop();
      const done = stopDaemons(m, this.answer, true);
      expect(quit).toBe(done === true);
      if (done === true) {
        m.quit = true;
        await settle(r);
        for (const s of r.servers.values()) expect(s.open.length).toBe(0);
        expect(r.sup.procs.size, "nothing runs after Quit & Stop").toBe(0);
      }
    } else {
      await r.activator.stopDaemons();
      stopDaemons(m, this.answer, false);
    }
  }
  toString = () => `${this.name}(${this.answer})`;
}

/** The periodic status read (the menu bar and Settings). */
class Refresh extends Cmd {
  name = "refresh";
  async apply(m: Model, r: Real) {
    const ops = r.sup.ops.length;
    const stale = (m.d.server.loaded && m.d.server.core !== m.build) || (m.d.node.loaded && m.d.node.core !== m.build);
    await r.activator.refresh();
    await r.activator.whenIdle();
    const willRestart = stale && !m.quit && m.phase === "ready" && (m.d.node.up ? (curOf(m)?.runs ?? 0) : 0) === 0;
    // Reading changes nothing, unless an idle core restart was due.
    if (!willRestart) expect(r.sup.ops.slice(ops)).toEqual([]);
    refresh(m);
  }
}

class Crash extends Cmd {
  name = "crash";
  constructor(readonly which: DaemonName) {
    super();
  }
  check(m: Readonly<Model>) {
    return !m.quit && m.d[this.which].up;
  }
  async apply(m: Model, r: Real) {
    expect(r.sup.crash(this.which)).toBe(true);
    const p = curOf(m)!;
    m.d[this.which].up = false;
    if (this.which === "server") {
      p.up = false;
      if (!sticky(m.client)) m.client = "offline";
    } else p.runs = 0;
    cov.fault("crash", true);
  }
  toString = () => `crash(${this.which})`;
}

/** launchd's KeepAlive brings a crashed daemon back (a crash loop dies again). */
class Respawn extends Cmd {
  name = "respawn";
  constructor(readonly which: DaemonName) {
    super();
  }
  check(m: Readonly<Model>) {
    return !m.quit && m.d[this.which].loaded && !m.d[this.which].up;
  }
  async apply(m: Model, r: Real) {
    const up = r.sup.respawn(this.which);
    const p = curOf(m)!;
    const loops = this.which === "server" ? p.startFails : p.nodeFails;
    expect(up).toBe(!loops);
    if (loops) cov.fault(this.which === "server" ? "server_crash_loop" : "node_crash_loop", true);
    if (!up) return;
    m.d[this.which].up = true;
    if (this.which === "server") {
      p.up = true;
      if (m.client === "offline") handshake(m);
    }
  }
  toString = () => `respawn(${this.which})`;
}

class Quit extends Cmd {
  name = "quit";
  check = (m: Readonly<Model>) => !m.quit && m.active !== null;
  async apply(m: Model, r: Real) {
    r.activator.quit();
    m.quit = true;
    await settle(r);
    for (const s of r.servers.values()) expect(s.open.length).toBe(0);
  }
}

/** Desktop was upgraded while it was not running: a newer bundled axe. */
class Upgrade extends Cmd {
  name = "upgrade";
  check = (m: Readonly<Model>) => m.quit;
  async apply(m: Model, r: Real) {
    m.build = r.build = `axe 0.${++m.n}.0`;
  }
}

/** Desktop starts again over the same disk and launchd: it adopts the
 * daemons still running for the active profile, then reads their state. */
class Relaunch extends Cmd {
  name = "relaunch";
  check = (m: Readonly<Model>) => m.quit;
  async apply(m: Model, r: Real) {
    const up = { server: m.d.server.up, node: m.d.node.up };
    const ops = r.sup.ops.length;
    r.boot();
    m.quit = false;
    m.core = undefined;
    m.runs = undefined;
    m.tracked = false;
    m.phase = "idle";
    m.server = "off";
    m.node = "off";
    m.client = "none";
    const p = curOf(m);
    if (p) {
      await r.activator.switchTo(p.id);
      bringUp(m, p);
      // A running daemon is adopted, never restarted (a node stops with its
      // profile when the server cannot start).
      const kept = { server: up.server, node: up.node && m.failure !== "start" };
      for (const name of ["server", "node"] as const) if (kept[name]) expect(r.sup.ops.slice(ops).filter((o) => o.name === name)).toEqual([]);
      await check(m, r);
      await new Refresh().apply(m, r);
    }
  }
}

/** Desktop updates itself and relaunches (⌘Q, a newer bundled axe, open
 * again): its daemons kept running meanwhile. */
class UpgradeRelaunch extends Cmd {
  name = "upgrade_relaunch";
  check = (m: Readonly<Model>) => !m.quit && m.active !== null;
  async apply(m: Model, r: Real) {
    await new Quit().apply(m, r);
    await new Upgrade().apply(m, r);
    await new Relaunch().apply(m, r);
  }
}

/** The active profile's node drains slower than Desktop waits. */
class SlowDrain extends Cmd {
  name = "fault";
  check = (m: Readonly<Model>) => !m.quit && m.active !== null;
  async apply(m: Model) {
    const p = curOf(m)!;
    p.slowDrain = !p.slowDrain;
  }
  toString = () => "slow_drain";
}

/** The core-update banner's Restart now. */
class RestartNow extends Cmd {
  name = "restart_now";
  constructor(readonly answer: Answer) {
    super();
  }
  check(m: Readonly<Model>) {
    return !m.quit && m.active !== null;
  }
  async apply(m: Model, r: Real) {
    r.answer = this.answer;
    const res = (await r.call(CH.restartDaemons)) as { ok: boolean };
    expect(res.ok).toBe(true);
    activate(m, m.active, this.answer);
  }
  toString = () => `restart_now(${this.answer})`;
}

const idx = fc.nat({ max: 7 });
const answer = fc.constantFrom<Answer>("drain", "drain", "force", "cancel");
const commands = [
  fc.tuple(fc.constantFrom<Kind>("local", "local", "external", "remote", "remote"), fc.boolean(), fc.boolean(), fc.constantFrom(false, false, false, true)).map(([k, n, a, f]) => new Create(k, n, a, f)),
  fc.tuple(idx, answer).map(([i, a]) => new Switch(i, a)),
  fc.tuple(idx, answer).map(([i, a]) => new Switch(i, a)),
  fc.tuple(idx, idx).map(([i, j]) => new Race(i, j, null)),
  fc.tuple(idx, idx, fc.nat({ max: 40 })).map(([i, j, d]) => new Race(i, j, d)),
  fc.tuple(idx, fc.boolean()).map(([i, g]) => new EditKey(i, g)),
  fc.tuple(idx, fc.constantFrom<Version>("ok", "ok", "partial", "426", "client_too_old", "server_too_old")).map(([i, v]) => new SetVersion(i, v)),
  fc.tuple(idx, fc.constantFrom<Version>("ok", "ok", "partial", "426", "client_too_old", "server_too_old")).map(([i, v]) => new SetVersion(i, v)),
  idx.map((i) => new Down(i)),
  idx.map((i) => new Up(i)),
  idx.map((i) => new ExternalAppears(i)),
  fc.tuple(idx, fc.constantFrom("startFails" as const, "nodeFails" as const, "nodeStuck" as const, "slowDrain" as const)).map(([i, f]) => new Fault(i, f)),
  idx.map((i) => new Delete(i)),
  fc.integer({ min: 1, max: 3 }).map((n) => new Runs(n)),
  fc.integer({ min: 1, max: 3 }).map((n) => new Runs(n)),
  fc.constant(new Runs(0)),
  fc.tuple(fc.boolean(), answer).map(([q, a]) => new StopDaemons(q, a)),
  fc.constant(new Refresh()),
  fc.constant(new Refresh()),
  fc.constantFrom<DaemonName>("server", "node").map((w) => new Crash(w)),
  fc.constantFrom<DaemonName>("server", "node").map((w) => new Respawn(w)),
  fc.constantFrom<DaemonName>("server", "node").map((w) => new Respawn(w)),
  fc.constant(new Quit()),
  fc.constant(new Upgrade()),
  fc.constant(new UpgradeRelaunch()),
  fc.constant(new SlowDrain()),
  fc.constant(new Relaunch()),
  fc.constant(new Relaunch()),
  answer.map((a) => new RestartNow(a)),
];

function build(): Real {
  const dir = mkdtempSync(join(tmpdir(), "axe-activator-"));
  const clock = new Clock();
  const daemonClock = autoClock();
  const servers = new Map<string, FakeServer>();
  const events: Event[] = [];
  const wire: string[] = [];
  const byUrl = (u: string) => [...servers.values()].find((s) => u.startsWith(s.url) || u.startsWith(s.url.replace(/^http/, "ws")));
  const fetch = ((input: string, init: RequestInit) => {
    const s = byUrl(input);
    if (!s) return Promise.reject(new TypeError("fetch failed"));
    return s.fetch(input.slice(s.url.length).replace(/\?.*$/, ""), init ?? {});
  }) as unknown as typeof globalThis.fetch;
  const store = new ProfileStore({
    file: join(dir, "profiles.json"),
    root: join(dir, "profiles"),
    box: fakeBox({ fail: () => keychain.fail }),
  });
  const sup = new FakeSupervisor(daemonClock);
  const real = {
    dir, store, clock, sup, servers, events, wire,
    externalOps: [] as string[], console: [] as string[], keys: [] as string[], ciphers: [] as string[], violations: [] as string[],
    asks: [] as DrainQuestion[], answer: "drain" as Answer, build: "axe 0.0.0",
  } as unknown as Real;
  const mp = (id: string) => real.byId(id) as MP | undefined;
  // launchd: faults come from the model; a server's process is its fake
  // server, a node's end finishes its runs.
  sup.crashLoop = (spec) => !!(spec.name === "server" ? mp(spec.profile)?.startFails : mp(spec.profile)?.nodeFails);
  sup.stopFails = (name, id) => name === "node" && !!mp(id)?.nodeStuck;
  sup.drainMs = (id) => (mp(id)?.slowDrain ? 25 * 60_000 : 1000);
  const external = (spec: { name: DaemonName; profile: string }, what: string) => {
    const p = mp(spec.profile);
    if (spec.name === "server" && p?.kind === "external" && p.up) real.externalOps.push(`${what} ${spec.profile}`);
  };
  sup.up = (spec) => {
    external(spec, "start");
    if (spec.name === "server") servers.get(spec.profile)!.up = true;
  };
  sup.down = (spec) => {
    external(spec, "stop");
    if (spec.name === "server") servers.get(spec.profile)?.down();
    else writeJournal(real, spec.profile, 0);
  };
  // Daemons start and stop only with the client disconnected.
  sup.onChange = (what) => {
    const open = [...servers.values()].reduce((n, s) => n + s.open.length, 0);
    if (open) real.violations.push(`${what} with ${open} socket(s) open`);
  };
  const handlers = new Map<string, (e: never, ...a: unknown[]) => unknown>();
  const drafts = new DraftStore(join(dir, "drafts.json"));
  real.call = async (ch, ...args) => handlers.get(ch)!({ senderFrame: APP } as never, ...args);

  // One Desktop process: its controllers, activator, bridge and IPC.
  real.boot = () => {
    const env = async () => ({ HOME: dir, PATH: "/usr/bin:/bin" });
    const core = async () => real.build;
    const sc = new ServerController({ fetch, supervisor: sup, axe: "/Applications/Axe Desktop.app/Contents/Resources/bin/axe", core, env, clock: daemonClock });
    const nc = new NodeController({ supervisor: sup, axe: "/Applications/Axe Desktop.app/Contents/Resources/bin/axe", core, env, clock: daemonClock });
    const server: ServerPart = {
      start: (p: Profile) => (events.push({ call: "start:server", profile: p.id }), sc.start(p)),
      stop: (p: Profile) => (events.push({ call: "stop:server", profile: p.id }), sc.stop(p)),
      status: (p) => sc.status(p),
      stale: (p) => sc.stale(p),
    };
    const node: NodePart = {
      start: (p: Profile, s) => {
        events.push({ call: "start:node", profile: p.id });
        expect(s.url).toBe(serverUrlOf(p));
        return nc.start(p, s);
      },
      stop: (p: Profile, how) => (events.push({ call: "stop:node", profile: p.id }), nc.stop(p, how)),
      status: (p) => nc.status(p),
      stale: (p) => nc.stale(p),
      activeRuns: (p) => nc.activeRuns(p),
    };
    const bridge = new ClientBridge({ serverUrl: "" }, {
      fetch,
      openWs: (url, headers) => {
        const s = byUrl(url);
        if (!s) throw new Error("no server");
        return s.openWs(headers);
      },
      timers: clock,
    });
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
      confirmDrain: async (q) => {
        real.asks.push(q);
        return real.answer;
      },
    });
    const settings = new AppSettingsStore(null);
    const notify = () => wire.push(JSON.stringify(profilesState(store, activator, settings)));
    activator.onChange((a) => wire.push(JSON.stringify(a)));
    bridge.onState((s) => wire.push(JSON.stringify(s)));
    bridge.onEvent((e) => wire.push(JSON.stringify(e)));
    registerIpc(
      { handle: (c, fn) => void handlers.set(c, fn), on: () => {} },
      {
        bridge,
        drafts,
        profiles: { store, activator, settings, probe: (cfg) => probeServer(cfg, fetch), detectLocal: async () => false, reveal: () => {}, notify },
        app: { rendererFile: "/app/out/renderer/index.html" },
        openExternal: async () => {},
        trace: (channel, reply) => wire.push(`${channel} ${JSON.stringify(reply)}`),
      },
    );
    real.activator = activator;
    real.bridge = bridge;
  };
  real.boot();
  return real;
}

describe("ProfileActivator + ServerController + NodeController (MBT)", () => {
  const logged: string[] = [];
  beforeAll(() => {
    for (const k of ["log", "warn", "error", "info", "debug"] as const)
      vi.spyOn(console, k).mockImplementation((...a: unknown[]) => void logged.push(a.map(String).join(" ")));
  });
  afterAll(() => vi.restoreAllMocks());

  it("keeps one active profile and its daemons, drains as asked, never touches an external server, never leaks a key", async () => {
    await runMbt(
      fc.asyncProperty(mbtCommands(config, commands, { maxCommands: 32, size: "+2" }), async (cmds) => {
        cov.sequence();
        const real = build();
        const model: Model = {
          profiles: [], active: null, phase: "idle", failure: null,
          d: { server: { loaded: false, up: false, core: null }, node: { loaded: false, up: false, core: null } },
          tracked: false, server: "off", node: "off", runs: undefined, core: undefined, build: real.build,
          client: "none", asks: 0, quit: false, n: 0,
        };
        real.byId = (id: string) => model.profiles.find((p) => p.id === id)!;
        real.console = logged;
        // Two saved profiles to start from (a local one with a node, active,
        // and a remote one), so every generated step has something to act on;
        // faults are toggled on the model and the fakes read them from there.
        await new Create("local", true, true, false).run(model, real);
        await new Create("remote", true, false, false).run(model, real);
        await fc.asyncModelRun(() => ({ model, real }), cmds);
        // The servers did receive the keys (the leak check is not vacuous).
        for (const p of model.profiles)
          if (p.kind === "remote" && model.active === p.id && p.goodKey && p.up && real.bridge.state.status === "connected")
            expect([...real.servers.get(p.id)!.seen].some((h) => h.startsWith("Bearer axe_live_SECRET_"))).toBe(true);
        if (!model.quit) real.activator.quit();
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
  }, 300_000);
});
