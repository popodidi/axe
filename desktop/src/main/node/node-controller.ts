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
 * Run folders go to `runRoots/<profile id>` (`AXE_RUN_ROOT`,
 * app-identity.ts `runRootsDir`), for new and existing profiles; a
 * `[worktrees] run_root` in the profile's `config.toml` wins. The node moves
 * the bot folders it still has in `worktrees/.runs` there by itself
 * (crates/axe-node/src/run_move.rs).
 *
 * Without a supervisor or a bundled `axe` an enabled node is `unmanaged`.
 *
 * With `host` (the app's own executable) launchd runs that executable as
 * plain Node (`ELECTRON_RUN_AS_NODE`) with [`LAUNCHER`], which runs
 * `axe node` as its child: macOS (15+) Local Network privacy, which does
 * not exempt launchd agents, then attributes the node to the app and
 * applies the app's permission. Run directly, the node on a LAN server
 * gets "No route to host" and no prompt (Apple TN3179; task 4199).
 *
 * A node that exits while starting fails the start with its exit status
 * and the error it gave ([`lastError`]): its own log's last `ERROR` line,
 * else what it printed (`log/launchd.log`).
 *
 * The bundled `axe` never replaces itself (`auto_upgrade = "off"`, and the
 * node refuses a swap inside the app bundle): when the server's
 * `min_node_protocol` passes the node's level ([`nodeSkew`]) the node pauses
 * and Desktop's update banner asks for a Desktop update.
 */
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, statSync, writeFileSync } from "node:fs";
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
import { withLocalNetworkHint } from "../local-network";

export type NodeControllerOptions = {
  supervisor: DaemonSupervisor | null;
  axe: string | null;
  core: () => Promise<string>;
  /** HOME and PATH for the daemon (read when it starts): the PATH its runs
   * see, with the bundled `axe` first. */
  env: () => Promise<BaseEnv>;
  /** The folder with each profile's run root; without it run folders stay
   * in the node's `worktrees/.runs`. */
  runRoots?: string;
  clock?: Clock;
  /** The app's own executable, which runs the node as its child (see
   * above); without it launchd runs `axe` directly. */
  host?: string | null;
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

/** The node's launcher (`node/launch-node.cjs`), run by the app's
 * executable as plain Node: `axe node` as its child, the signals launchd
 * and Desktop send passed on (SIGTERM stops it, SIGUSR1 drains it), its
 * exit status as its own. Its stdio is the node's. */
export const LAUNCHER = `// Written by Axe Desktop at each node start: edits are lost.
"use strict";
const { spawn } = require("node:child_process");
const { constants } = require("node:os");
const [bin, ...args] = process.argv.slice(2);
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
// Before the spawn: until then SIGUSR1 opens the inspector and SIGTERM
// leaves the child behind. A signal during it waits for the event loop.
for (const sig of ["SIGTERM", "SIGINT", "SIGHUP", "SIGUSR1"]) process.on(sig, () => child.kill(sig));
const child = spawn(bin, args, { stdio: "inherit", env });
child.on("error", (e) => {
  console.error("Error: cannot start " + bin + ": " + e.message);
  process.exit(1);
});
child.on("exit", (code, sig) => process.exit(code ?? 128 + (constants.signals[sig] ?? 0)));
`;

/** Whether the active profile's local node is below its server's
 * `min_node_protocol` (the server answers its work with HTTP 426 and it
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

/** Where the node's two logs end now (bytes), so a failure reads only what
 * this start wrote. */
export type LogMarks = { node: number; launchd: number };

const size = (f: string) => {
  try {
    return statSync(f).size;
  } catch {
    return 0;
  }
};

/** The lines of `file` from byte `from` (at most its last 64 KiB). */
function linesFrom(file: string, from = 0): string[] {
  const end = size(file);
  const start = Math.max(from > end ? 0 : from, end - 64 * 1024);
  if (end <= start) return [];
  const buf = Buffer.alloc(end - start);
  const fd = openSync(file, "r");
  try {
    readSync(fd, buf, 0, buf.length, start);
  } finally {
    closeSync(fd);
  }
  return buf.toString("utf8").split("\n").map((l) => l.trim()).filter(Boolean);
}

export function logMarks(dir: string): LogMarks {
  return { node: size(join(dir, "log", "node.log")), launchd: size(join(dir, "log", "launchd.log")) };
}

/** Why the node in `dir` stopped, from what it wrote since `since`: the
 * last error in its own log (`axe node: stopped: <cause>`, a panic), else
 * the last error it printed before its log opened (`Error: <cause>` in
 * launchd.log, its stderr), else stderr's last line. */
export function lastError(dir: string, since?: LogMarks): string | undefined {
  const logged = linesFrom(join(dir, "log", "node.log"), since?.node)
    .map((l) => / ERROR [^ ]+: (.*)$/.exec(l)?.[1])
    .filter((m): m is string => !!m);
  const own = logged.at(-1);
  if (own) return own.replace(/^axe node: stopped: /, "");
  const printed = linesFrom(join(dir, "log", "launchd.log"), since?.launchd);
  const at = printed.findLastIndex((l) => l.startsWith("Error: ") || l.startsWith("axe: "));
  if (at < 0) return printed.at(-1);
  // anyhow's report: `Error: <context>`, then `Caused by:` and the cause.
  const cause = printed[at + 1] === "Caused by:" ? printed[at + 2] : undefined;
  return `${printed[at].replace(/^Error: /, "")}${cause ? `: ${cause.replace(/^\d+: /, "")}` : ""}`;
}

/** Why a node that runs is not connected: its log's last line says it is
 * still trying to reach its server (`server unreachable, retrying`). */
export function waiting(dir: string, since?: LogMarks): string | undefined {
  const last = linesFrom(join(dir, "log", "node.log"), since?.node).at(-1);
  return last ? / WARN [^ ]+: axe node: server unreachable, retrying in \d+s: (.*)$/.exec(last)?.[1] : undefined;
}

/** `reason` with what to do when it is macOS refusing a local network
 * connection (local-network.ts). */
export const withHint = withLocalNetworkHint;

/** The node exited while starting: its status and the reason it gave. */
export class NodeStartError extends Error {
  constructor(
    readonly status: number | undefined,
    readonly reason: string | undefined,
    logDir: string,
  ) {
    super(`axe node exited${status !== undefined ? ` (status ${status})` : ""}${reason ? `: ${withHint(reason)}` : `; see ${logDir}`}`);
  }
}

export class NodeController implements NodePart {
  private managed: string | null = null;
  /** Where the logs ended when this Desktop last started the node. */
  private marks: LogMarks | undefined;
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
    if (this.o.runRoots) env.AXE_RUN_ROOT = join(this.o.runRoots, p.id);
    const host = this.o.host;
    let program = this.o.axe!;
    let args = ["node"];
    if (host) {
      const launcher = join(n.dir, "launch-node.cjs");
      writeFileSync(launcher, LAUNCHER, { mode: 0o600 });
      env.ELECTRON_RUN_AS_NODE = "1";
      [program, args] = [host, [launcher, this.o.axe!, "node"]];
    }
    return {
      name: "node",
      profile: p.id,
      core: await this.o.core(),
      program,
      args,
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
    this.marks = logMarks(n.dir);
    await sup.start(await this.spec(p, n, server));
    await this.clock.wait(this.o.settleMs ?? 3000);
    const now = await sup.status("node");
    if (now.state === "running") return "running";
    throw new NodeStartError(now.lastExit, lastError(n.dir, this.marks), join(n.dir, "log"));
  }

  /** What is wrong with this profile's node: why it failed (status and
   * last error) while it stands failed, or why it is not connected while it
   * runs and still tries to reach its server. */
  async failure(p: Profile): Promise<string | undefined> {
    if (!p.node.enabled || !this.o.supervisor || this.managed !== p.id) return undefined;
    const st = await this.o.supervisor.status("node");
    if (st.state === "running") {
      const why = waiting(p.node.dir, this.marks);
      return why ? withHint(why) : undefined;
    }
    if (st.state !== "exited" || st.lastExit === 0) return undefined;
    return new NodeStartError(st.lastExit, lastError(p.node.dir, this.marks), join(p.node.dir, "log")).message;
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
    // Another build, or the same one from another app path (Axe Desktop.app
    // renamed Axe.app): run it again from this app.
    const program = this.o.host ?? this.o.axe;
    return st.state !== "absent" && (st.core !== (await this.o.core()) || (st.program !== undefined && st.program !== program));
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
