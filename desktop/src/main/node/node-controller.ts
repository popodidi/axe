/**
 * NodeController (axe-desktop-app.md §3.2, §3.5): a profile's local
 * `axe node`, run by the `DaemonSupervisor` from the profile's own
 * directory (`profiles/<id>/node/`: `config.toml`, `token`, `runtimes/`,
 * `cli/`, `worktrees/`, `log/node.log`) against the profile's server,
 * local or remote (`AXE_SERVER`, and `AXE_TOKEN_FILE`: the profile's node
 * key, written here, mode 0600, from the key Main decrypted; no file when
 * it has none).
 *
 * Ownership as for the server: its own daemon for this profile is adopted
 * when Desktop relaunches, one for another profile is stopped.
 *
 * Active runs are read from the node's own journal
 * (`<log_dir>/.dispatcher/journal.json`, crates/axe-node/src/node_link.rs
 * `Store::open_with`): every task or bot run log not yet finished. Stopping
 * with `drain` sends SIGUSR1 (the node admits nothing new, lets its runs
 * end, aborting unprotected task runs after `drain_abort_seconds`, then
 * exits cleanly) and waits; `force` stops it at once (SIGTERM: its runs
 * end as "dispatcher stopped").
 *
 * A node enrolled with its own key (node-enroller.ts) signs its requests
 * with `AXE_NODE_IDENTITY` (`node/node-identity.json`), which wins over the
 * token file; without that file the node uses its key file.
 *
 * Without a supervisor or a bundled `axe` an enabled node is `unmanaged`.
 *
 * The bundled `axe` never replaces itself (`auto_upgrade = "off"`, and the
 * node refuses a swap inside the app bundle): when the server's
 * `min_protocol` passes the node's level ([`nodeSkew`]) the node pauses
 * and Desktop's update banner asks for a Desktop update.
 */
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ConnState } from "../../shared/ipc";
import type { PartStatus } from "../../shared/profiles";
import { NODE_PROTOCOL } from "../../shared/protocol";
import type { NodeSkew } from "../../shared/updates";
import { identityFile } from "./node-enroller";
import type { NodePart, StopHow } from "../profile/parts";
import type { Profile } from "../profile/profile-store";
import { realClock, tomlStr, writeOnce, writeSecret, type BaseEnv, type Clock } from "../supervisor/daemon-files";
import type { DaemonSpec, DaemonSupervisor } from "../supervisor/daemon-supervisor";

export type NodeControllerOptions = {
  supervisor: DaemonSupervisor | null;
  axe: string | null;
  core: () => Promise<string>;
  /** HOME and PATH for the daemon (read when it starts): the PATH its runs
   * see, with the bundled `axe` first. */
  env: () => Promise<BaseEnv>;
  clock?: Clock;
  /** How long a started node must stay up to count as started. */
  settleMs?: number;
  /** How long a drain may take before the stop gives up (the node aborts
   * unprotected task runs after 15 min by itself). */
  drainTimeoutMs?: number;
};

type Enabled = Extract<Profile["node"], { enabled: true }>;

/** The node's config, written once into its directory. Runtimes default to
 * `runtimes/` beside it. */
export function nodeConfig(dir: string) {
  const log = join(dir, "log");
  return `# axe node config for an Axe Desktop profile, written once: edit freely.
# Add runtimes in runtimes/ (the portal's Runtimes view, or axe runtimes add).
workspace_root = ${tomlStr(join(dir, "worktrees"))}
log_dir = ${tomlStr(log)}
cli_dir = ${tomlStr(join(dir, "cli"))}

[log]
output = "file"
dir = ${tomlStr(log)}

# Desktop upgrades this node's axe with the app.
[node]
auto_upgrade = "off"
`;
}

/** Whether the active profile's local node is below its server's
 * `min_protocol` (the server answers its work with HTTP 426 and it
 * pauses): only Desktop's update brings a newer node. */
export function nodeSkew(node: PartStatus, conn: Pick<ConnState, "host" | "minProtocol">, version: string): NodeSkew | null {
  if (node !== "running" && node !== "failed") return null;
  if (conn.minProtocol <= NODE_PROTOCOL) return null;
  return { host: conn.host, need: conn.minProtocol, have: NODE_PROTOCOL, version };
}

/** Unfinished task and bot runs in a node journal. */
export function journalRuns(file: string): number {
  if (!existsSync(file)) return 0;
  try {
    const j = JSON.parse(readFileSync(file, "utf8")) as { logs?: Record<string, { finished?: boolean }>; bot_logs?: Record<string, { finished?: boolean }> };
    return [...Object.values(j.logs ?? {}), ...Object.values(j.bot_logs ?? {})].filter((l) => !l.finished).length;
  } catch {
    // Mid-write or unreadable: the next look decides.
    return 0;
  }
}

export class NodeController implements NodePart {
  private managed: string | null = null;
  private readonly clock: Clock;

  constructor(private readonly o: NodeControllerOptions) {
    this.clock = o.clock ?? realClock;
  }

  async spec(p: Profile, n: Enabled, server: { url: string; nodeKey?: string }): Promise<DaemonSpec> {
    const env: Record<string, string> = {
      ...(await this.o.env()),
      AXE_CONFIG: join(n.dir, "config.toml"),
      AXE_SERVER: server.url,
      // The admission hold file, apart from a node the user runs.
      AXE_ADMISSION_HOLD: join(n.dir, "admission-hold.json"),
      // Always the profile's own key file: absent (no key) means no key,
      // never the user's ~/.config/axe/token.
      AXE_TOKEN_FILE: join(n.dir, "token"),
      // Its own key, once enrolled (the file exists only then).
      AXE_NODE_IDENTITY: identityFile(n.dir),
    };
    return {
      name: "node",
      profile: p.id,
      core: await this.o.core(),
      program: this.o.axe!,
      args: ["node"],
      env,
      cwd: n.dir,
      log: join(n.dir, "log", "launchd.log"),
    };
  }

  async start(p: Profile, server: { url: string; nodeKey?: string }): Promise<PartStatus> {
    const sup = this.o.supervisor;
    if (!p.node.enabled) return "off";
    if (!sup || !this.o.axe) return "unmanaged";
    const n = p.node;
    // The key file follows the profile's key, also for an adopted node.
    writeSecret(join(n.dir, "token"), server.nodeKey ?? null);
    const st = await sup.status("node");
    if (st.state !== "absent") {
      // Whatever Desktop loaded is its to stop, also if this fails.
      this.managed = p.id;
      // Ours, left running when Desktop quit: adopt it.
      if (st.state === "running" && st.profile === p.id) return "running";
      await sup.stop("node");
      this.managed = null;
    }
    for (const d of ["log", "runtimes", "cli", "worktrees"]) mkdirSync(join(n.dir, d), { recursive: true, mode: 0o700 });
    writeOnce(join(n.dir, "config.toml"), nodeConfig(n.dir));
    this.managed = p.id;
    await sup.start(await this.spec(p, n, server));
    await this.clock.wait(this.o.settleMs ?? 3000);
    const now = await sup.status("node");
    if (now.state === "running") return "running";
    throw new Error(`axe node exited${now.lastExit !== undefined ? ` (status ${now.lastExit})` : ""}; see ${join(n.dir, "log")}`);
  }

  /** Stops the node Desktop runs for this profile (started, adopted, or
   * loaded for it before a relaunch). */
  async stop(p: Profile, how: StopHow = "drain") {
    const sup = this.o.supervisor;
    if (!sup) return;
    if (this.managed !== p.id && (await sup.status("node")).profile !== p.id) return;
    this.managed = p.id;
    const runs = await this.activeRuns(p);
    await sup.stop("node", runs > 0 && how === "drain" ? { drain: { signal: "SIGUSR1", timeoutMs: this.o.drainTimeoutMs ?? 20 * 60_000 } } : {});
    this.managed = null;
  }

  async status(p: Profile): Promise<PartStatus> {
    if (!p.node.enabled) return "off";
    if (!this.o.supervisor || !this.o.axe) return "unmanaged";
    if (this.managed !== p.id) return "stopped";
    const st = await this.o.supervisor.status("node");
    if (st.state === "running") return "running";
    return st.state === "exited" && st.lastExit !== 0 ? "failed" : "stopped";
  }

  async stale(p: Profile) {
    if (this.managed !== p.id || !this.o.supervisor) return false;
    const st = await this.o.supervisor.status("node");
    return st.state !== "absent" && st.core !== (await this.o.core());
  }

  /** Runs in the journal of this profile's running node (none when it is
   * not running: a crashed node's journal is stale until it restarts). */
  async activeRuns(p: Profile) {
    if (!this.o.supervisor || !p.node.dir) return 0;
    const st = await this.o.supervisor.status("node");
    if (st.state !== "running" || st.profile !== p.id) return 0;
    return journalRuns(join(p.node.dir, "log", ".dispatcher", "journal.json"));
  }

  manages(id: string) {
    return this.managed === id;
  }
}
