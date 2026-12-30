/**
 * ServerController (axe-desktop-app.md §3.2, §3.5): a local profile's
 * `axe server`, run by the `DaemonSupervisor` from the profile's own
 * directory (`profiles/<id>/server/`: `config.toml`, `axe.db`, `blobs/`,
 * `log/server.log`) on its loopback listen address. A remote server is
 * never touched.
 *
 * Ownership: before starting, it asks the supervisor what is loaded. Its
 * own daemon for this profile (left running when Desktop quit) is adopted;
 * one for another profile is stopped (one active profile). Anything else
 * already answering `GET /healthz` on the address is `external`: an `axe`
 * the user runs, attached read-only and never stopped or restarted.
 *
 * A daemon that exits while starting (in the first run), or does not answer `/healthz` within
 * the start timeout (a port taken by something that is not axe), fails the
 * start with the last error it gave;
 * the activator then stops it, so launchd does not keep restarting it.
 *
 * Without a supervisor or a bundled `axe` (development, Linux) it only
 * attaches: nothing there is `stopped`.
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { PartStatus } from "../../shared/profiles";
import { lastError, logMarks } from "../daemon-log";
import type { ServerPart } from "../profile/parts";
import type { Profile } from "../profile/profile-store";
import { realClock, tomlStr, writeOnce, type BaseEnv, type Clock } from "../supervisor/daemon-files";
import { StatusUnknown, readStatus, type DaemonSpec, type DaemonSupervisor } from "../supervisor/daemon-supervisor";

export async function healthy(fetch: typeof globalThis.fetch, url: string, timeoutMs = 1500): Promise<boolean> {
  try {
    const res = await fetch(`${url}/healthz`, { signal: AbortSignal.timeout(timeoutMs) });
    return res.ok;
  } catch {
    return false;
  }
}

export type ServerControllerOptions = {
  fetch: typeof globalThis.fetch;
  /** null: attach only. */
  supervisor: DaemonSupervisor | null;
  /** The bundled `axe` (null: attach only). */
  axe: string | null;
  /** Its `axe --version`. */
  core: () => Promise<string>;
  /** HOME and PATH for the daemon (read when it starts). */
  env: () => Promise<BaseEnv>;
  clock?: Clock;
  startTimeoutMs?: number;
};

type Local = Extract<Profile["server"], { mode: "local" }>;

/** The server's config, written once into its directory. */
export function serverConfig(dir: string) {
  const log = join(dir, "log");
  return `# axe server config for an Axe Desktop profile, written once: edit freely.
# Its database and blobs sit beside it (AXE_DB=${join(dir, "axe.db")}).
log_dir = ${tomlStr(log)}

[log]
output = "file"
dir = ${tomlStr(log)}
`;
}

export class ServerController implements ServerPart {
  /** The profile whose daemon Desktop runs now, and the one attached to. */
  private managed: string | null = null;
  private external: string | null = null;
  private readonly clock: Clock;

  constructor(private readonly o: ServerControllerOptions) {
    this.clock = o.clock ?? realClock;
  }

  private url(s: Local) {
    return `http://${s.listen}`;
  }

  /** The daemon spec for a local profile. */
  async spec(p: Profile, s: Local): Promise<DaemonSpec> {
    const args = ["server", "--listen", s.listen];
    if (!s.auth) args.push("--no-auth");
    return {
      name: "server",
      profile: p.id,
      core: await this.o.core(),
      program: this.o.axe!,
      args,
      env: { ...(await this.o.env()), AXE_CONFIG: join(s.dir, "config.toml"), AXE_DB: join(s.dir, "axe.db") },
      cwd: s.dir,
      log: join(s.dir, "log", "launchd.log"),
    };
  }

  /** Until it answers; false after `ms`, or as soon as it `gaveUp`. */
  private async waitHealthy(url: string, ms: number, gaveUp?: () => Promise<boolean>) {
    const until = this.clock.now() + ms;
    for (;;) {
      if (await healthy(this.o.fetch, url)) return true;
      if (this.clock.now() >= until || (await gaveUp?.())) return false;
      await this.clock.wait(100);
    }
  }

  async start(p: Profile): Promise<PartStatus> {
    this.external = null;
    if (p.server.mode === "remote") return "remote";
    const s = p.server;
    const sup = this.o.supervisor;
    if (sup && this.o.axe) {
      const st = await readStatus(sup, "server", this.clock);
      if (st.state !== "absent") {
        // Whatever Desktop loaded is its to stop, also if this fails.
        this.managed = p.id;
        if (st.profile === p.id && st.state === "running") {
          // Ours, left running when Desktop quit: adopt it.
          if (await this.waitHealthy(this.url(s), this.o.startTimeoutMs ?? 20_000)) return "running";
          throw new Error(`the local server is running but does not answer on ${s.listen}; see ${join(s.dir, "log")}`);
        }
        // Another profile's daemon (one active profile), or ours, exited.
        await sup.stop("server");
        this.managed = null;
      }
    }
    if (await healthy(this.o.fetch, this.url(s))) {
      this.external = p.id;
      return "external";
    }
    if (!sup || !this.o.axe) return "stopped";
    mkdirSync(join(s.dir, "log"), { recursive: true, mode: 0o700 });
    writeOnce(join(s.dir, "config.toml"), serverConfig(s.dir));
    this.managed = p.id;
    const marks = logMarks(s.dir, "server");
    await sup.start(await this.spec(p, s));
    // In the first run why it exited shows at once. Later, launchd's restart
    // gets its chance: a port or a database may only just be let go.
    const look = () =>
      sup.status("server").catch((e: unknown) => {
        if (e instanceof StatusUnknown) return null;
        throw e;
      });
    const exited = async () => {
      const st = await look();
      return st?.state === "exited" && !!st.lastExit;
    };
    if (await this.waitHealthy(this.url(s), this.o.startTimeoutMs ?? 20_000, p.setup ? exited : undefined)) return "running";
    const st = await look();
    const said = st?.state === "running" ? undefined : lastError(s.dir, marks, "server");
    const why = !st || st.state === "running" ? "still not answering" : st.lastExit !== undefined ? `exit status ${st.lastExit}` : "not running";
    throw new Error(`axe server did not answer on ${s.listen} (${why})${said ? `: ${said}` : `; see ${join(s.dir, "log")}`}`);
  }

  /** Stops the daemon Desktop runs for this profile: the one it started or
   * adopted, or one the supervisor has loaded for it (a Desktop that
   * relaunched and has not adopted it yet). An external server is never
   * touched. */
  async stop(p: Profile) {
    if (this.external === p.id) this.external = null;
    const sup = this.o.supervisor;
    if (!sup) return;
    if (this.managed !== p.id && (await readStatus(sup, "server", this.clock)).profile !== p.id) return;
    this.managed = p.id;
    await sup.stop("server");
    this.managed = null;
  }

  async status(p: Profile): Promise<PartStatus> {
    if (p.server.mode === "remote") return "remote";
    if (this.external === p.id) return (await healthy(this.o.fetch, this.url(p.server))) ? "external" : "stopped";
    if (this.managed !== p.id || !this.o.supervisor) return "stopped";
    const st = await this.o.supervisor.status("server");
    if (st.state === "running") return "running";
    return st.state === "exited" && st.lastExit !== 0 ? "failed" : "stopped";
  }

  async stale(p: Profile) {
    if (this.managed !== p.id || !this.o.supervisor) return false;
    const st = await this.o.supervisor.status("server");
    // Another build, or the same one from another app path (Axe Desktop.app
    // renamed Axe.app): run it again from this app.
    return st.state !== "absent" && (st.core !== (await this.o.core()) || (st.program !== undefined && st.program !== this.o.axe));
  }

  /** Whether Desktop runs this profile's server (not external, not remote). */
  manages(id: string) {
    return this.managed === id;
  }
}
