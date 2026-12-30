/**
 * A fake `DaemonSupervisor` for the Main MBT: launchd's behaviour as the
 * controllers rely on it, on virtual time, with faults to inject per
 * daemon:
 *
 * - `crashLoop(spec)`: the process exits (status 1) as soon as it starts,
 *   every time launchd restarts it;
 * - `stopFails(name, profile)`: `bootout` itself fails;
 * - `drainMs(profile)`: how long a drain takes (past the caller's timeout:
 *   `DrainTimeout`, and the node is left draining);
 * - `unread(name)`: `launchctl print` itself fails, so `status` cannot say
 *   how the daemon stands (`StatusUnknown`);
 * - `crash(name)` / `respawn(name)`: a running daemon dies, and launchd's
 *   `KeepAlive` brings it back after its throttle.
 *
 * `up(spec)` and `down(spec, how)` tell the test when a process starts and
 * ends (a fake server goes up, a node's runs end), and every call is
 * recorded in `ops` for the ordering and non-interference checks.
 */
import { DrainTimeout, StatusUnknown, type DaemonName, type DaemonSpec, type DaemonStatus, type DaemonSupervisor, type StopOptions } from "../main/supervisor/daemon-supervisor";
import type { Clock } from "../main/supervisor/daemon-files";

type Proc = { spec: DaemonSpec; running: boolean; lastExit?: number; draining: boolean };
export type Op = { op: "start" | "stop" | "restart"; name: DaemonName; profile: string; drain?: boolean };

const flush = async (n = 3) => {
  for (let i = 0; i < n; i++) await Promise.resolve();
};

/** Virtual time that moves when something waits. */
export function autoClock(): Clock & { t: number } {
  const c = {
    t: 0,
    now: () => c.t,
    wait: async (ms: number) => {
      c.t += ms;
      await flush(2);
    },
  };
  return c;
}

export class FakeSupervisor implements DaemonSupervisor {
  procs = new Map<DaemonName, Proc>();
  ops: Op[] = [];
  crashLoop: (spec: DaemonSpec) => boolean = () => false;
  stopFails: (name: DaemonName, profile: string) => boolean = () => false;
  drainMs: (profile: string) => number = () => 0;
  unread: (name: DaemonName) => boolean = () => false;
  up: (spec: DaemonSpec) => void = () => {};
  down: (spec: DaemonSpec, how: "stop" | "drain" | "crash") => void = () => {};
  /** Called on every start and stop: the test checks what runs alongside. */
  onChange: (what: string) => void = () => {};

  constructor(private readonly clock: Clock) {}

  private launch(p: Proc) {
    if (this.crashLoop(p.spec)) {
      p.running = false;
      p.lastExit = 1;
    } else {
      p.running = true;
      this.up(p.spec);
    }
  }

  async start(spec: DaemonSpec) {
    await flush();
    this.onChange(`start:${spec.name}`);
    this.ops.push({ op: "start", name: spec.name, profile: spec.profile });
    const old = this.procs.get(spec.name);
    if (old?.running) this.down(old.spec, "stop");
    const p: Proc = { spec, running: false, draining: false };
    this.procs.set(spec.name, p);
    this.launch(p);
  }

  async stop(name: DaemonName, opts: StopOptions = {}) {
    await flush();
    const p = this.procs.get(name);
    if (!p) return;
    this.onChange(`stop:${name}`);
    this.ops.push({ op: "stop", name, profile: p.spec.profile, drain: !!opts.drain });
    if (this.stopFails(name, p.spec.profile)) throw new Error(`launchctl bootout gui/501/io.axe-os.${name}: Operation not permitted`);
    if (opts.drain && p.running) {
      const ms = this.drainMs(p.spec.profile);
      p.draining = true;
      if (ms > opts.drain.timeoutMs) {
        await this.clock.wait(opts.drain.timeoutMs);
        throw new DrainTimeout(`still draining after ${Math.round(opts.drain.timeoutMs / 1000)} s`);
      }
      await this.clock.wait(ms);
      p.running = false;
      p.lastExit = 0;
      this.down(p.spec, "drain");
    }
    if (p.running) this.down(p.spec, "stop");
    this.procs.delete(name);
  }

  async restart(name: DaemonName) {
    await flush();
    const p = this.procs.get(name);
    if (!p) throw new Error(`launchctl kickstart: no ${name}`);
    this.ops.push({ op: "restart", name, profile: p.spec.profile });
    if (p.running) this.down(p.spec, "stop");
    this.launch(p);
  }

  async status(name: DaemonName): Promise<DaemonStatus> {
    await flush(1);
    if (this.unread(name)) throw new StatusUnknown(`launchctl print gui/501/io.axe-os.${name}: exit 1`);
    const p = this.procs.get(name);
    if (!p) return { state: "absent" };
    return { state: p.running ? "running" : "exited", lastExit: p.lastExit, profile: p.spec.profile, core: p.spec.core, program: p.spec.program, pid: p.running ? 4242 : undefined };
  }

  /** The daemon dies unexpectedly. */
  crash(name: DaemonName) {
    const p = this.procs.get(name);
    if (!p?.running) return false;
    p.running = false;
    p.lastExit = 1;
    this.down(p.spec, "crash");
    return true;
  }

  /** launchd's KeepAlive restarts a crashed daemon (a crash loop dies again). */
  respawn(name: DaemonName) {
    const p = this.procs.get(name);
    if (!p || p.running || p.lastExit === 0) return false;
    this.launch(p);
    return p.running;
  }

  loaded(name: DaemonName) {
    return this.procs.get(name);
  }
}
