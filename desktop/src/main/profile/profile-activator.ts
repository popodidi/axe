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
 * Keys are decrypted here, in Main, only to hand to the client's
 * `Authorization` header and the node's start; states and errors carry no
 * key.
 */
import type { Activation, PartStatus, SwitchStep } from "../../shared/profiles";
import type { ClientPart, NodePart, Pointers, ServerPart } from "./parts";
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
};

type Job = { kind: "activate"; id: string } | { kind: "deactivate" } | { kind: "reload"; id: string };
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
  reload() {
    const id = this.state.activeId;
    return id ? this.enqueue({ kind: "reload", id }) : Promise.resolve(this.state);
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
    const target = job.kind === "deactivate" ? null : this.d.store.get(job.id);
    if (job.kind !== "deactivate" && !target) {
      this.set({ phase: this.state.activeId ? this.state.phase : "idle", error: `no profile ${job.id}` });
      return;
    }
    this.set({ phase: "switching", target: target?.id, error: undefined });
    this.d.beforeSwitch?.();

    // 1-3: tear down whatever runs now, client first.
    this.step("disconnect_client", target?.id ?? null);
    this.d.client.disconnect();
    this.step("stop_node", target?.id ?? null);
    let stopped = await this.stopNode();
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
    this.set({ activeId: target?.id ?? null, server: "off", node: "off" });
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
      await this.stopServer();
      return this.set({ phase: "failed", step: undefined, target: undefined, server: "failed", error: `Server: ${message(e)}` });
    }
    this.set({ server });
    let nodeError: string | undefined;
    if (target.node.enabled) {
      this.step("start_node", target.id);
      try {
        this.running.node = target;
        const node = await this.d.node.start(target, { url: serverUrlOf(target), nodeKey: this.d.store.secret(target.node.tokenRef) });
        this.set({ node });
      } catch (e) {
        await this.stopNode();
        nodeError = `Local node: ${message(e)}`;
        this.set({ node: "failed" });
      }
    }
    if (this.pending || this.closed) return this.set({ phase: this.closed ? "idle" : "switching", step: undefined });
    this.step("connect_client", target.id);
    const bearerToken = this.d.store.secret(target.server.tokenRef);
    await this.d.client.connect({ serverUrl: serverUrlOf(target), bearerToken });
    this.set({ phase: "ready", step: undefined, target: undefined, error: nodeError });
  }

  /** Stops the running node; false (and still tracked) if it would not. */
  private async stopNode() {
    const p = this.running.node;
    if (!p) return true;
    try {
      await this.d.node.stop(p);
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
