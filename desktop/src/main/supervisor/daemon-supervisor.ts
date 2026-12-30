/**
 * DaemonSupervisor (axe-desktop-app.md §3.5): how Desktop runs its two
 * local daemons, `axe server` and `axe node`, so they outlive the app.
 * v1 is `LaunchctlSupervisor` (per-user LaunchAgents); a later
 * `SMAppService` one drops in behind the same four calls.
 *
 * One daemon per name: starting `server` again replaces the one loaded.
 * Each spec records the profile it runs for and the `axe` build it runs,
 * so a Desktop that relaunches recognizes its own daemon (and an old one
 * after an upgrade) from `status` alone.
 */

import type { Clock } from "./daemon-files";

export type DaemonName = "server" | "node";

export type DaemonSpec = {
  name: DaemonName;
  /** The profile it runs for. */
  profile: string;
  /** The `axe --version` of `program`, for the upgrade check. */
  core: string;
  program: string;
  args: string[];
  /** The whole environment (nothing is inherited from the app). */
  env: Record<string, string>;
  cwd: string;
  /** Where stdout and stderr go (what the daemon prints before its own log starts). */
  log: string;
};

export type DaemonStatus = {
  /** `absent`: nothing loaded; `running`: a live process; `exited`:
   * loaded with no process (a crash waiting out the restart throttle, or
   * a clean exit such as a finished drain). */
  state: "absent" | "running" | "exited";
  pid?: number;
  /** The last exit status, when it exited at least once. */
  lastExit?: number;
  /** From the loaded spec. */
  profile?: string;
  core?: string;
  /** The program the loaded spec runs (its first argument). */
  program?: string;
};

export type StopOptions = {
  /** Drain first: send `signal` (`axe node` drains on SIGUSR1 and exits
   * once its runs end) and wait up to `timeoutMs` for the exit before
   * unloading. Past it, the daemon is left loaded and draining and `stop`
   * throws `DrainTimeout`. */
  drain?: { signal: "SIGUSR1"; timeoutMs: number };
};

export class DrainTimeout extends Error {}

/** `status` could not read how the daemon stands (`launchctl print` failed
 * or timed out). It says nothing about the daemon: never take it for
 * stopped, and never stop or replace a daemon because of it. */
export class StatusUnknown extends Error {}

/** How long an action looks again when it cannot read a status. */
const READ_MS = 5000;

/** A status an action (a start or a stop) depends on: a failed read is
 * tried again until `until`, then throws `StatusUnknown`. */
export async function readStatus(sup: Pick<DaemonSupervisor, "status">, name: DaemonName, clock: Clock, until = clock.now() + READ_MS): Promise<DaemonStatus> {
  for (;;) {
    try {
      return await sup.status(name);
    } catch (e) {
      if (!(e instanceof StatusUnknown) || clock.now() >= until) throw e;
      await clock.wait(500);
    }
  }
}

export interface DaemonSupervisor {
  /** Loads and starts the daemon (replacing one already loaded under the
   * name); it restarts after a crash, not after a clean exit. */
  start(spec: DaemonSpec): Promise<void>;
  /** Stops and unloads it (SIGTERM, then SIGKILL past the exit timeout),
   * so it does not start again at the next login. Nothing loaded: a no-op. */
  stop(name: DaemonName, opts?: StopOptions): Promise<void>;
  /** Kills and starts the loaded daemon again with the same spec. */
  restart(name: DaemonName): Promise<void>;
  /** One read; `StatusUnknown` when it fails. */
  status(name: DaemonName): Promise<DaemonStatus>;
}
