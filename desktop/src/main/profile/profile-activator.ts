/**
 * ProfileActivator: strictly one active profile at a time
 * (axe-desktop-app.md §3.6). Every activation runs the same serialized
 * sequence:
 *
 *   disconnect client → stop node → stop server → swap pointers →
 *   start server → start node → connect client
 *
 * The stop steps stop what is actually running (tracked here), so an
 * inactive profile never keeps a daemon or a socket. Requests queue: a
 * switch never overlaps another. A newer request supersedes one still
 * waiting, and interrupts a running one at the swap (it stops the old
 * profile, then hands over without starting what it no longer needs).
 * A server that fails to start fails the switch (nothing of the target is
 * left running and the client stays disconnected); a node that fails to
 * start is reported and the profile stays usable without it.
 *
 * Drain-aware (§3.6 step 1): before anything stops a local node that has
 * active runs, the user chooses Drain (its runs finish first), Force or
 * Cancel (nothing changes). A drain that does not end in time cancels the
 * switch like any node that will not stop.
 *
 * Besides switching: `reload` restarts the active profile's daemons,
 * `stopDaemons` stops them and keeps the profile active (the client then
 * shows its server offline), and `quitAndStop` stops them and quits.
 * `refresh` reads how the parts stand (a crashed daemon, the node's
 * active runs) without changing anything, and finds daemons running an
 * older `axe` than the bundled one after a Desktop upgrade: idle, they are
 * restarted at once; with runs, the restart waits (`core.runs`) until they
 * finish, or until the user restarts now.
 *
 * A status that cannot be read (`StatusUnknown`) is not "stopped": the
 * look changes nothing and the next one tries again, and a start that
 * fails on it stops no daemon.
 *
 * A remote profile's local node enrolls with its own key before its first
 * start (`enroll.prepare`, node-enroller.ts); a failed enrollment is a
 * node that failed to start.
 *
 * Keys are decrypted here, in Main, only to hand to the client's
 * `Authorization` header and the node's start; states and errors carry no
 * key.
 */
import type { Activation, PartStatus, SwitchStep } from "../../shared/profiles";
import type { ClientPart, NodePart, Pointers, ServerPart, StopHow } from "./parts";
import { StatusUnknown } from "../supervisor/daemon-supervisor";
import { serverUrlOf, type Profile, type ProfileStore } from "./profile-store";

export type ActivatorDeps = {
  store: ProfileStore;
  server: ServerPart;
  node: NodePart;
  client: ClientPart;
  pointers: Pointers;
  /** Before the client disconnects (flush drafts). */
  beforeSwitch?: () => void;
  /** Each step as it starts, for tests and the trace. */
  onStep?: (step: SwitchStep, profile: string | null) => void;
  /** Enrolls the node and puts its identity in place before it starts. */
  enroll?: { prepare(p: Profile): Promise<Profile> };
  /** Asks what to do with a local node's active runs before it stops
   * (absent: drain). */
  confirmDrain?: (q: DrainQuestion) => Promise<StopHow | "cancel">;
};

/** What stopping the node is for, so the question can name it. */
export type DrainAction = "switch" | "restart" | "stop" | "quit";
export type DrainQuestion = { profile: string; runs: number; action: DrainAction };

type Job = ({ kind: "activate"; id: string } | { kind: "deactivate" } | { kind: "reload"; id: string } | { kind: "stop" }) & {
  /** Already decided (no question): how a node with runs stops. */
  how?: StopHow;
  action?: DrainAction;
};
type Pending = { job: Job; waiters: ((a: Activation) => void)[] };

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

export class ProfileActivator {
  state: Activation;
  /** What this profile's daemons are, as last started. */
  private running: { server: Profile | null; node: Profile | null } = { server: null, node: null };
  private busy = false;
  private draining: Promise<void> = Promise.resolve();
  private pending: Pending | null = null;
  private listeners = new Set<(a: Activation) => void>();
  private closed = false;
  /** Bumped by every job: a `refresh` that overlapped one is dropped. */
  private gen = 0;
  /** The last look could not read a daemon's status (logged once). */
  private unread = false;

  constructor(private readonly d: ActivatorDeps) {
    this.state = { activeId: d.store.activeId, phase: "idle", server: "off", node: "off" };
  }

  onChange(cb: (a: Activation) => void) {
    this.listeners.add(cb);
    return () => void this.listeners.delete(cb);
  }

  private set(patch: Partial<Activation>) {
    this.state = { ...this.state, ...patch };
    for (const cb of this.listeners) cb(this.state);
  }

  /** Makes `id` the one active profile. Resolves when it (or a request
   * that superseded it) has settled. */
  switchTo(id: string) {
    return this.enqueue({ kind: "activate", id });
  }

  /** Runs the sequence again for the active profile after its settings
   * changed (a new key, URL or node toggle). */
  reload(how?: StopHow) {
    const id = this.state.activeId;
    return id ? this.enqueue({ kind: "reload", id, how, action: "restart" }) : Promise.resolve(this.state);
  }

  /** Stops the active profile's local daemons; the profile stays active. */
  stopDaemons() {
    return this.enqueue({ kind: "stop", action: "stop" });
  }

  /** Stops the local daemons (draining a node's runs unless the user
   * forces or cancels), then quits. True when it quit: false leaves
   * Desktop running (cancelled, or a daemon would not stop). */
  async quitAndStop() {
    await this.enqueue({ kind: "stop", action: "quit" });
    await this.whenIdle();
    const r = this.runningIds;
    if (this.closed || r.node || r.server) return false;
    this.quit();
    return true;
  }

  /** No active profile: disconnect and stop its daemons (deleting the
   * active profile). */
  deactivate() {
    return this.enqueue({ kind: "deactivate" });
  }

  /** Quit: the client disconnects; the active profile's daemons keep
   * running (§3.5), so nothing inactive runs either. */
  quit() {
    this.closed = true;
    this.pending = null;
    this.d.client.disconnect();
  }

  /** Resolves once no request is running or queued. */
  async whenIdle(): Promise<Activation> {
    while (this.busy) await this.draining;
    return this.state;
  }

  /** Daemons running now, per profile id (tests check the invariant). */
  get runningIds() {
    return { server: this.running.server?.id ?? null, node: this.running.node?.id ?? null };
  }

  private enqueue(job: Job): Promise<Activation> {
    if (this.closed) return Promise.resolve(this.state);
    return new Promise((resolve) => {
      // A newer request replaces one still waiting: its callers get the
      // outcome of the one that ran.
      const waiters = [...(this.pending?.waiters ?? []), resolve];
      this.pending = { job, waiters };
      if (!this.busy) this.draining = this.drain();
    });
  }

  private async drain() {
    this.busy = true;
    try {
      while (this.pending && !this.closed) {
        const { job, waiters } = this.pending;
        this.pending = null;
        try {
          await this.run(job);
        } catch (e) {
          // A step that should not throw did: report it, keep the queue alive.
          this.set({ phase: "failed", step: undefined, target: undefined, error: message(e) });
        }
        // `run` may have queued a newer request meanwhile.
        const next = this.pending as Pending | null;
        if (next) next.waiters.unshift(...waiters);
        else for (const w of waiters) w(this.state);
      }
    } finally {
      this.busy = false;
    }
  }

  private step(step: SwitchStep, id: string | null) {
    this.d.onStep?.(step, id);
    this.set({ step });
  }

  private async run(job: Job) {
    this.gen++;
    const id = job.kind === "stop" ? this.state.activeId : job.kind === "deactivate" ? null : job.id;
    const target = id === null ? null : this.d.store.get(id);
    if (id !== null && !target) {
      this.set({ phase: this.state.activeId ? this.state.phase : "idle", error: `no profile ${id}` });
      return;
    }
    // Step 1: a node with active runs stops only as the user says.
    let how: StopHow = job.how ?? "drain";
    const node = this.running.node;
    if (node && !job.how) {
      const runs = await this.d.node.activeRuns(node);
      if (runs > 0 && this.d.confirmDrain) {
        const answer = await this.d.confirmDrain({ profile: node.name, runs, action: job.action ?? "switch" });
        if (answer === "cancel") return;
        how = answer;
      }
    }
    if (job.kind === "stop") return this.stopAll(how, job.action === "quit");
    this.set({ phase: "switching", target: target?.id, error: undefined, core: undefined, runs: undefined });
    this.d.beforeSwitch?.();

    // 1-3: tear down whatever runs now, client first.
    this.step("disconnect_client", target?.id ?? null);
    this.d.client.disconnect();
    this.step("stop_node", target?.id ?? null);
    let stopped = await this.stopNode(how);
    if (stopped) {
      this.step("stop_server", target?.id ?? null);
      stopped = await this.stopServer();
    }
    if (!stopped) {
      // Still running: switching now would leave two profiles' daemons up.
      // Stay on the current profile and reconnect to it.
      const error = this.state.error;
      const cur = this.d.store.activeId ? this.d.store.get(this.d.store.activeId) : undefined;
      if (cur && !this.closed) await this.d.client.connect({ serverUrl: serverUrlOf(cur), bearerToken: this.d.store.secret(cur.server.tokenRef) });
      return this.set({ phase: "failed", step: undefined, target: undefined, error: `${error}; the switch was cancelled` });
    }

    // 4: the pointers, and the store's active id, move to the target.
    this.step("swap_pointers", target?.id ?? null);
    this.d.pointers(target ?? null);
    this.d.store.setActive(target?.id ?? null);
    this.set({ activeId: target?.id ?? null, server: "off", node: "off", nodeError: undefined });
    if (!target) return this.set({ phase: "idle", step: undefined, target: undefined });
    if (this.pending) {
      // Interrupted: a newer request takes over from here.
      return this.set({ phase: "switching", step: undefined });
    }

    // 5-7: bring the target up, server first.
    this.step("start_server", target.id);
    let server: PartStatus;
    try {
      this.running.server = target;
      server = await this.d.server.start(target);
    } catch (e) {
      // Nothing of the target stays up: also a node Desktop left running
      // for it before a relaunch. Unless what runs is not known: a healthy
      // daemon stays, tracked for the next request.
      const unknown = e instanceof StatusUnknown;
      if (!unknown) await this.stopServer();
      if (target.node.enabled) {
        this.running.node = target;
        if (!unknown) await this.stopNode("force");
      }
      return this.set({ phase: "failed", step: undefined, target: undefined, server: "failed", error: `Server: ${message(e)}` });
    }
    this.set({ server });
    let nodeError: string | undefined;
    if (target.node.enabled) {
      this.step("start_node", target.id);
      try {
        this.running.node = target;
        const ready = this.d.enroll ? await this.d.enroll.prepare(target) : target;
        this.running.node = ready;
        const node = await this.d.node.start(ready, { url: serverUrlOf(ready), nodeKey: this.d.store.secret(ready.node.tokenRef) });
        this.set({ node });
      } catch (e) {
        // Not known how it stands: it stays, and the next look says.
        if (!(e instanceof StatusUnknown)) {
          await this.stopNode();
          nodeError = `Local node: ${message(e)}`;
        }
        this.set({ node: "failed", nodeError: message(e) });
      }
    }
    if (this.pending || this.closed) return this.set({ phase: this.closed ? "idle" : "switching", step: undefined });
    this.step("connect_client", target.id);
    const bearerToken = this.d.store.secret(target.server.tokenRef);
    await this.d.client.connect({ serverUrl: serverUrlOf(target), bearerToken });
    this.set({ phase: "ready", step: undefined, target: undefined, error: nodeError });
  }

  /** Stop Local Daemons: the profile stays active, its client reconnects
   * (to a stopped local server it shows offline). */
  private async stopAll(how: StopHow, quit: boolean) {
    const cur = this.state.activeId ? this.d.store.get(this.state.activeId) : undefined;
    this.set({ phase: "switching", target: cur?.id, error: undefined });
    this.step("disconnect_client", cur?.id ?? null);
    this.d.client.disconnect();
    this.step("stop_node", cur?.id ?? null);
    let stopped = await this.stopNode(how);
    if (stopped) {
      this.step("stop_server", cur?.id ?? null);
      stopped = await this.stopServer();
    }
    const error = stopped ? undefined : this.state.error;
    const parts: Partial<Activation> = {};
    // A server Desktop ran is stopped now; a remote or external one is not.
    if (!this.running.server && (this.state.server === "running" || this.state.server === "failed")) parts.server = "stopped";
    if (!this.running.node && cur?.node.enabled) Object.assign(parts, { node: "stopped", nodeError: undefined });
    // Quitting once stopped: no reconnect.
    if (cur && !this.closed && !(quit && stopped)) {
      this.step("connect_client", cur.id);
      await this.d.client.connect({ serverUrl: serverUrlOf(cur), bearerToken: this.d.store.secret(cur.server.tokenRef) });
    }
    this.set({ ...parts, phase: stopped ? (cur ? "ready" : "idle") : "failed", step: undefined, target: undefined, error, core: undefined, runs: undefined });
  }

  /** How the active profile's parts stand now, its node's active runs,
   * and whether a Desktop upgrade left its daemons on an older `axe`
   * (restarted at once when idle; else when the runs finish). Changes
   * nothing unless that restart is due, or when a status cannot be read:
   * the next look tries again. */
  async refresh() {
    try {
      await this.look();
      this.unread = false;
    } catch (e) {
      if (!(e instanceof StatusUnknown)) throw e;
      if (!this.unread) console.warn(`axe-desktop: ${e.message}; trying again`);
      this.unread = true;
    }
  }

  private async look() {
    const id = this.state.activeId;
    if (this.busy || this.closed || !id || this.state.phase !== "ready") return;
    const gen = this.gen;
    const { server: s, node: n } = this.running;
    const server = s?.id === id ? await this.d.server.status(s) : this.state.server;
    const node = n?.id === id ? await this.d.node.status(n) : this.state.node;
    const runs = n?.id === id ? await this.d.node.activeRuns(n) : 0;
    const stale = (s?.id === id && (await this.d.server.stale(s))) || (n?.id === id && (await this.d.node.stale(n)));
    if (gen !== this.gen || this.busy || this.closed) return;
    const core = stale && runs > 0 ? { runs } : undefined;
    const patch: Partial<Activation> = {};
    if (server !== this.state.server) patch.server = server;
    if (node !== this.state.node) patch.node = node;
    // Why a node failed after it started (launchd restarts it), or why one
    // that runs is not connected yet.
    const trouble = n?.id === id && (node === "failed" || node === "running") ? await this.d.node.failure?.(n) : undefined;
    const nodeError = node === "failed" ? (trouble ?? this.state.nodeError) : node === "running" ? trouble : this.state.nodeError;
    if (gen !== this.gen || this.busy || this.closed) return;
    if (nodeError !== this.state.nodeError) patch.nodeError = nodeError;
    if ((runs || undefined) !== this.state.runs) patch.runs = runs || undefined;
    if (core?.runs !== this.state.core?.runs) patch.core = core;
    if (Object.keys(patch).length) this.set(patch);
    if (stale && runs === 0) await this.enqueue({ kind: "reload", id, how: "drain", action: "restart" });
  }

  /** Stops the running node; false (and still tracked) if it would not. */
  private async stopNode(how: StopHow = "drain") {
    const p = this.running.node;
    if (!p) return true;
    try {
      await this.d.node.stop(p, how);
      this.running.node = null;
      return true;
    } catch (e) {
      this.set({ error: `The local node did not stop: ${message(e)}` });
      return false;
    }
  }

  private async stopServer() {
    const p = this.running.server;
    if (!p) return true;
    try {
      await this.d.server.stop(p);
      this.running.server = null;
      return true;
    } catch (e) {
      this.set({ error: `The local server did not stop: ${message(e)}` });
      return false;
    }
  }
}
