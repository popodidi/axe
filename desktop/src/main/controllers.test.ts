/**
 * ServerController and NodeController on the fake supervisor, case by
 * case (the MBT, profile-activator.mbt.test.ts, drives them in random
 * sequences): the files they write in a profile's directories, external
 * servers left alone, adopting their own daemons, crash loops, the node's
 * journal, drain versus force, and attach-only without a supervisor.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { constants, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { FakeSupervisor, autoClock } from "../test/fake-supervisor";
import { lastError } from "./daemon-log";
import { LAUNCHER, NodeController, journalRuns, waiting, withHint } from "./node/node-controller";
import type { Profile } from "./profile/profile-store";
import { ServerController } from "./server/server-controller";

const AXE = "/Applications/Axe Desktop.app/Contents/Resources/bin/axe";

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "axe-controllers-"));
  const clock = autoClock();
  const sup = new FakeSupervisor(clock);
  const up = new Set<string>();
  sup.up = (s) => void (s.name === "server" && up.add(s.args[2]));
  sup.down = (s) => void (s.name === "server" && up.delete(s.args[2]));
  const fetch = (async (url: string) => {
    if (up.has(new URL(url).host)) return new Response("ok");
    throw new TypeError("fetch failed");
  }) as unknown as typeof globalThis.fetch;
  let build = "axe 0.11.0";
  const core = async () => build;
  const env = async () => ({ HOME: dir, PATH: `${AXE.replace(/\/axe$/, "")}:/usr/bin:/bin` });
  const server = new ServerController({ fetch, supervisor: sup, axe: AXE, core, env, clock, startTimeoutMs: 5000 });
  const node = new NodeController({ supervisor: sup, axe: AXE, core, env, clock });
  const local = (id: string, port = 8790): Profile => ({
    id,
    name: id,
    server: { mode: "local", dir: join(dir, id, "server"), listen: `127.0.0.1:${port}`, auth: false },
    node: { enabled: true, dir: join(dir, id, "node") },
    client: {},
  });
  return { dir, sup, up, fetch, server, node, local, setBuild: (b: string) => void (build = b), core, env, clock };
}

describe("ServerController", () => {
  it("runs a local profile's server from its own directory, and writes its config once", async () => {
    const t = setup();
    const p = t.local("this-mac");
    expect(await t.server.start(p)).toBe("running");
    const spec = t.sup.loaded("server")!.spec;
    expect(spec).toMatchObject({ profile: "this-mac", core: "axe 0.11.0", program: AXE, args: ["server", "--listen", "127.0.0.1:8790", "--no-auth"], cwd: join(t.dir, "this-mac", "server") });
    expect(spec.env).toMatchObject({ AXE_CONFIG: join(t.dir, "this-mac", "server", "config.toml"), AXE_DB: join(t.dir, "this-mac", "server", "axe.db") });
    const cfg = join(t.dir, "this-mac", "server", "config.toml");
    expect(readFileSync(cfg, "utf8")).toContain(`dir = ${JSON.stringify(join(t.dir, "this-mac", "server", "log"))}`);
    expect(statSync(cfg).mode & 0o777).toBe(0o600);
    writeFileSync(cfg, "# mine\n");
    await t.server.stop(p);
    expect(t.sup.loaded("server")).toBeUndefined();
    await t.server.start(p);
    expect(readFileSync(cfg, "utf8")).toBe("# mine\n");
  });

  it("attaches to an external axe on the port and never starts, stops or restarts it", async () => {
    const t = setup();
    const p = t.local("this-mac");
    t.up.add("127.0.0.1:8790");
    expect(await t.server.start(p)).toBe("external");
    expect(await t.server.status(p)).toBe("external");
    await t.server.stop(p);
    expect(t.sup.ops).toEqual([]);
    expect(t.up.has("127.0.0.1:8790")).toBe(true);
    expect(await t.server.stale(p)).toBe(false);
    // Gone: stopped, and Desktop runs its own at the next start.
    t.up.delete("127.0.0.1:8790");
    expect(await t.server.status(p)).toBe("stopped");
  });

  it("adopts its own daemon after a relaunch, and stops another profile's", async () => {
    const t = setup();
    const a = t.local("a");
    await t.server.start(a);
    const again = new ServerController({ fetch: t.fetch, supervisor: t.sup, axe: AXE, core: t.core, env: t.env, clock: t.clock });
    const ops = t.sup.ops.length;
    expect(await again.start(a)).toBe("running");
    expect(t.sup.ops.length).toBe(ops);
    // An upgrade later: the adopted daemon runs an older axe.
    t.setBuild("axe 0.12.0");
    expect(await again.stale(a)).toBe(true);
    const b = t.local("b", 8791);
    expect(await again.start(b)).toBe("running");
    expect(t.sup.ops.slice(ops).map((o) => `${o.op}:${o.profile}`)).toEqual(["stop:a", "start:b"]);
    expect(await again.stale(b)).toBe(false);
  });

  // An `Axe Desktop.app` updated in place keeps its path; one installed
  // as `Axe.app` beside it runs its daemons again from the new path.
  it("runs its daemons again from the renamed app (Axe Desktop.app to Axe.app)", async () => {
    const t = setup();
    const p = t.local("this-mac");
    await t.server.start(p);
    await t.node.start(p, { url: "http://127.0.0.1:8790" });
    expect(await t.server.stale(p)).toBe(false);
    expect(await t.node.stale(p)).toBe(false);
    const moved = AXE.replace("Axe Desktop.app", "Axe.app");
    const server = new ServerController({ fetch: t.fetch, supervisor: t.sup, axe: moved, core: t.core, env: t.env, clock: t.clock });
    const node = new NodeController({ supervisor: t.sup, axe: moved, core: t.core, env: t.env, clock: t.clock });
    expect(await server.start(p)).toBe("running");
    expect(await node.start(p, { url: "http://127.0.0.1:8790" })).toBe("running");
    expect(await server.stale(p)).toBe(true);
    expect(await node.stale(p)).toBe(true);
  });

  it("a crash loop fails the start with where its log is", async () => {
    const t = setup();
    t.sup.crashLoop = () => true;
    const p = t.local("this-mac");
    await expect(t.server.start(p)).rejects.toThrow(`axe server did not answer on 127.0.0.1:8790 (exit status 1); see ${join(t.dir, "this-mac", "server", "log")}`);
    // Still Desktop's to stop (the activator does).
    await t.server.stop(p);
    expect(t.sup.loaded("server")).toBeUndefined();
  });

  it("in the first run a server that exits while starting fails at once, with the error it gave", async () => {
    const t = setup();
    const p = t.local("this-mac");
    const log = join(t.dir, "this-mac", "server", "log");
    t.sup.crashLoop = () => (mkdirSync(log, { recursive: true }), writeFileSync(join(log, "launchd.log"), "Error: listen on 127.0.0.1:8790\n\nCaused by:\n    Address already in use (os error 48)\n"), true);
    await expect(t.server.start({ ...p, setup: true })).rejects.toThrow("axe server did not answer on 127.0.0.1:8790 (exit status 1): listen on 127.0.0.1:8790: Address already in use (os error 48)");
    expect(t.clock.now()).toBeLessThan(500);
  });

  it("reports a crash, and launchd's restart", async () => {
    const t = setup();
    const p = t.local("this-mac");
    await t.server.start(p);
    t.sup.crash("server");
    expect(await t.server.status(p)).toBe("failed");
    t.sup.respawn("server");
    expect(await t.server.status(p)).toBe("running");
  });

  it("never touches a remote server; without a supervisor it only attaches", async () => {
    const t = setup();
    const remote: Profile = { id: "r", name: "r", server: { mode: "remote", url: "https://axe.example" }, node: { enabled: false }, client: {} };
    expect(await t.server.start(remote)).toBe("remote");
    expect(t.sup.ops).toEqual([]);
    const attach = new ServerController({ fetch: t.fetch, supervisor: null, axe: null, core: t.core, env: t.env });
    expect(await attach.start(t.local("x"))).toBe("stopped");
  });
});

describe("NodeController", () => {
  it("runs the node against the profile's server, its key in a 0600 file", async () => {
    const t = setup();
    const p = t.local("hlab");
    expect(await t.node.start(p, { url: "https://axe.hlab", nodeKey: "axe_node_SECRET" })).toBe("running");
    const spec = t.sup.loaded("node")!.spec;
    const dir = join(t.dir, "hlab", "node");
    expect(spec.args).toEqual(["node"]);
    expect(spec.env).toMatchObject({ AXE_SERVER: "https://axe.hlab", AXE_TOKEN_FILE: join(dir, "token"), AXE_CONFIG: join(dir, "config.toml"), AXE_ADMISSION_HOLD: join(dir, "admission-hold.json") });
    expect(spec.env.PATH.startsWith(AXE.replace(/\/axe$/, ""))).toBe(true);
    expect(JSON.stringify(spec)).not.toContain("SECRET");
    expect(readFileSync(join(dir, "token"), "utf8")).toBe("axe_node_SECRET\n");
    expect(statSync(join(dir, "token")).mode & 0o777).toBe(0o600);
    const cfg = readFileSync(join(dir, "config.toml"), "utf8");
    expect(cfg).toContain(`workspace_root = ${JSON.stringify(join(dir, "worktrees"))}`);
    expect(cfg).toContain('auto_upgrade = "off"');
    for (const d of ["runtimes", "cli", "worktrees", "log"]) expect(existsSync(join(dir, d))).toBe(true);
    // No key (a loopback server without auth): no token file.
    await t.node.stop(p);
    await t.node.start(p, { url: "http://127.0.0.1:8790" });
    expect(existsSync(join(dir, "token"))).toBe(false);
    // Still its own (missing) file: never the user's ~/.config/axe/token.
    expect(t.sup.loaded("node")!.spec.env.AXE_TOKEN_FILE).toBe(join(dir, "token"));
  });

  it("gives each profile's node a run root of its own, for an existing profile too, and leaves its config alone", async () => {
    const t = setup();
    const runRoots = join(t.dir, ".axe", "runs", "edge");
    const node = new NodeController({ supervisor: t.sup, axe: AXE, core: t.core, env: t.env, clock: t.clock, runRoots });
    const roots: string[] = [];
    for (const id of ["one", "two"]) {
      const p = t.local(id);
      const cfg = join(t.dir, id, "node", "config.toml");
      // One made by an older app, edited by hand.
      const before = '[worktrees]\nrun_root = "/elsewhere"\n';
      if (id === "two") {
        mkdirSync(join(t.dir, id, "node"), { recursive: true });
        writeFileSync(cfg, before);
      }
      await node.start(p, { url: "http://axe.test" });
      roots.push(t.sup.loaded("node")!.spec.env.AXE_RUN_ROOT);
      const after = readFileSync(cfg, "utf8");
      if (id === "two") expect(after).toBe(before);
      else expect(after).not.toContain("run_root");
      await node.stop(p);
    }
    expect(roots).toEqual([join(runRoots, "one"), join(runRoots, "two")]);
  });

  it("runs the node under the app's executable as its child, so macOS attributes it to the app (task 4199)", async () => {
    const t = setup();
    const host = "/Applications/Axe Desktop.app/Contents/MacOS/Axe Desktop";
    const node = new NodeController({ supervisor: t.sup, axe: AXE, core: t.core, env: t.env, clock: t.clock, host });
    const p = t.local("hlab");
    expect(await node.start(p, { url: "http://axe.hlab" })).toBe("running");
    const spec = t.sup.loaded("node")!.spec;
    const dir = join(t.dir, "hlab", "node");
    expect(spec.program).toBe(host);
    expect(spec.args).toEqual([join(dir, "launch-node.cjs"), AXE, "node"]);
    expect(spec.env.ELECTRON_RUN_AS_NODE).toBe("1");
    expect(readFileSync(join(dir, "launch-node.cjs"), "utf8")).toBe(LAUNCHER);
  });

  it("the launcher runs its command as a child: its env without ELECTRON_RUN_AS_NODE, its stdio, its exit status, signals passed on", () => {
    const dir = mkdtempSync(join(tmpdir(), "axe-launcher-"));
    const launcher = join(dir, "launch-node.cjs");
    writeFileSync(launcher, LAUNCHER);
    const run = (script: string) =>
      spawnSync(process.execPath, [launcher, "/bin/sh", "-c", script], { env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" }, encoding: "utf8", timeout: 20_000 });
    const r = run('echo "run-as-node=${ELECTRON_RUN_AS_NODE:-unset}"; echo oops >&2; exit 3');
    expect(r.status).toBe(3);
    expect(r.stdout).toBe("run-as-node=unset\n");
    expect(r.stderr).toBe("oops\n");
    const missing = spawnSync(process.execPath, [launcher, join(dir, "no-such-axe"), "node"], { encoding: "utf8" });
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain(`Error: cannot start ${join(dir, "no-such-axe")}`);
  }, 30_000);

  /** The launcher running `cmd`, whose stdin is a pipe from this test:
   * `cmd` must exit when it closes, so neither process outlives the test,
   * even one that times out or whose vitest worker is killed. */
  function launch(cmd: string[], nodeArgs: string[] = []) {
    const dir = mkdtempSync(join(tmpdir(), "axe-launcher-"));
    const launcher = join(dir, "launch-node.cjs");
    writeFileSync(launcher, LAUNCHER);
    const child = spawn(process.execPath, [...nodeArgs, launcher, ...cmd], { stdio: ["pipe", "pipe", "inherit"] });
    onTestFinished(() => void child.stdin.destroy());
    return { child, exited: new Promise<number | null>((res) => child.on("exit", (code) => res(code))) };
  }

  it("the launcher passes SIGUSR1 (a drain) to the node, which exits 0 once drained", async () => {
    const node = 'process.on("SIGUSR1", () => { console.log("drained"); process.exit(0); }); process.stdin.on("end", () => process.exit(9)).resume(); console.log("ready");';
    const { child, exited } = launch([process.execPath, "-e", node]);
    let out = "";
    await new Promise<void>((res) => child.stdout.on("data", (b: Buffer) => ((out += String(b)), out.includes("ready") && res())));
    child.kill("SIGUSR1");
    expect(await exited).toBe(0);
    expect(out).toBe("ready\ndrained\n");
  }, 30_000);

  it("the launcher passes on a signal that arrives while it starts the node (task 4404)", async () => {
    // Signals the launcher the moment its spawn returns.
    const preload = join(mkdtempSync(join(tmpdir(), "axe-launcher-")), "signal-at-spawn.cjs");
    writeFileSync(preload, 'const cp = require("node:child_process"); const { spawn } = cp; cp.spawn = (...a) => { const c = spawn(...a); process.kill(process.pid, "SIGUSR1"); return c; };');
    // cat has no handler, so the signal ends it.
    const { exited } = launch(["/bin/cat"], ["--require", preload]);
    expect(await exited).toBe(128 + constants.signals.SIGUSR1);
  }, 30_000);

  it("a running node still trying to reach its server says why, with what to do on macOS", async () => {
    const t = setup();
    const p = t.local("hlab");
    expect(await t.node.start(p, { url: "http://axe.hlab" })).toBe("running");
    expect(await t.node.failure(p)).toBeUndefined();
    const log = join(t.dir, "hlab", "node", "log", "node.log");
    const why = "cannot reach axe server at http://axe.hlab: http://axe.hlab/api/dispatcher/recovery: Connection Failed: Connect error: No route to host (os error 65)";
    writeFileSync(log, `2026-12-21T00:46:53.100Z INFO axe::cli: axe node: node mac by its own key (x), reconnect epoch 1\n2026-12-21T00:46:53.200Z WARN axe_node::node_link: axe node: server unreachable, retrying in 2s: ${why}\n`);
    expect(waiting(join(t.dir, "hlab", "node"))).toBe(why);
    expect(await t.node.failure(p)).toBe(`${why}. macOS refused a local network connection: allow Axe in System Settings → Privacy & Security → Local Network`);
    // Connected since: nothing to say.
    writeFileSync(log, `${readFileSync(log, "utf8")}2026-12-21T00:46:55.000Z INFO axe_node::node_link: axe node: sealed form key SHA256:x (y)\n`);
    expect(await t.node.failure(p)).toBeUndefined();
    expect(withHint("unauthorized")).toBe("unauthorized");
  });

  it("is started as soon as it says it runs; one that says nothing gets its whole time", async () => {
    const t = setup();
    const p = t.local("this-mac");
    const log = join(t.dir, "this-mac", "node", "log");
    mkdirSync(log, { recursive: true });
    // An earlier run's word does not count.
    const said = "2026-12-26T00:00:00.000Z INFO axe_node::dispatch: axe node: pool total=4\n";
    writeFileSync(join(log, "node.log"), said);
    await t.node.start(p, { url: "http://127.0.0.1:8790" });
    expect(t.clock.now()).toBeGreaterThanOrEqual(3000);
    await t.node.stop(p);
    const at = t.clock.now();
    t.sup.up = (s) => void (s.name === "node" && writeFileSync(join(log, "node.log"), said + said));
    expect(await t.node.start(p, { url: "http://127.0.0.1:8790" })).toBe("running");
    expect(t.clock.now() - at).toBeLessThan(300);
  });

  it("counts the journal's unfinished task and bot runs while it runs, and drains or forces", async () => {
    const t = setup();
    const p = t.local("this-mac");
    await t.node.start(p, { url: "http://127.0.0.1:8790" });
    const j = join(t.dir, "this-mac", "node", "log", ".dispatcher");
    mkdirSync(j, { recursive: true });
    writeFileSync(join(j, "journal.json"), JSON.stringify({ id: "n", logs: { 1: { path: "a", finished: false }, 2: { path: "b", finished: true } }, bot_logs: { 7: { path: "c", finished: false } } }));
    expect(await t.node.activeRuns(p)).toBe(2);
    await t.node.stop(p, "drain");
    expect(t.sup.ops.at(-1)).toMatchObject({ op: "stop", name: "node", drain: true });
    await t.node.start(p, { url: "http://127.0.0.1:8790" });
    await t.node.stop(p, "force");
    expect(t.sup.ops.at(-1)).toMatchObject({ op: "stop", name: "node", drain: false });
    // Not running: no runs, whatever the journal says.
    expect(await t.node.activeRuns(p)).toBe(0);
    expect(journalRuns(join(j, "journal.json"))).toBe(2);
    writeFileSync(join(j, "journal.json"), "{ half");
    expect(journalRuns(join(j, "journal.json"))).toBe(0);
    expect(journalRuns(join(j, "missing.json"))).toBe(0);
  });

  it("a node that exits at once fails its start with where its log is", async () => {
    const t = setup();
    t.sup.crashLoop = () => true;
    const p = t.local("this-mac");
    await expect(t.node.start(p, { url: "http://127.0.0.1:8790" })).rejects.toThrow(`axe node exited (status 1); see ${join(t.dir, "this-mac", "node", "log")}`);
    expect(await t.node.status(p)).toBe("failed");
  });

  it("a node that exits at once fails its start with its status and the error it gave (task 4199)", async () => {
    const t = setup();
    const p = t.local("this-mac");
    const log = join(t.dir, "this-mac", "node", "log");
    mkdirSync(log, { recursive: true });
    // An earlier start's error is not this one's.
    writeFileSync(join(log, "node.log"), "2026-12-21T00:40:00.000Z ERROR axe::cli: axe node: stopped: an old reason\n");
    const write = (f: string, line: string) => writeFileSync(join(log, f), `${readFileSync(join(log, f), "utf8")}${line}\n`);
    writeFileSync(join(log, "launchd.log"), "");
    // It logs its start, then why it stops, and exits 1.
    t.sup.crashLoop = () => {
      write("node.log", "2026-12-21T00:46:53.100Z INFO axe::cli: axe node: node mac by its own key (x), reconnect epoch 1");
      write("node.log", "2026-12-21T00:46:53.200Z ERROR axe::cli: axe node: stopped: unauthorized: set AXE_TOKEN or AXE_TOKEN_FILE to an API key");
      write("launchd.log", "Error: unauthorized: set AXE_TOKEN or AXE_TOKEN_FILE to an API key");
      return true;
    };
    await expect(t.node.start(p, { url: "https://axe.example" })).rejects.toThrow("axe node exited (status 1): unauthorized: set AXE_TOKEN or AXE_TOKEN_FILE to an API key");
    expect(await t.node.failure(p)).toBe("axe node exited (status 1): unauthorized: set AXE_TOKEN or AXE_TOKEN_FILE to an API key");
  });

  it("reads why a node stopped from its log, else from what it printed before its log opened", () => {
    const dir = mkdtempSync(join(tmpdir(), "axe-node-error-"));
    const log = join(dir, "log");
    mkdirSync(log);
    expect(lastError(dir)).toBeUndefined();
    writeFileSync(join(log, "launchd.log"), "Error: config /x/config.toml\n\nCaused by:\n    TOML parse error at line 1, column 19\n      |\n    1 | workspace_root = [\n");
    expect(lastError(dir)).toBe("config /x/config.toml: TOML parse error at line 1, column 19");
    writeFileSync(join(log, "launchd.log"), "Error: unauthorized: set AXE_TOKEN\n");
    expect(lastError(dir)).toBe("unauthorized: set AXE_TOKEN");
    writeFileSync(join(log, "launchd.log"), "thread 'main' panicked at src/x.rs:1:1:\nboom\n");
    expect(lastError(dir)).toBe("boom");
    writeFileSync(join(log, "node.log"), "2026-12-21T00:46:53.200Z ERROR axe::cli: axe node: panic: panicked at src/x.rs:1:1:\n");
    expect(lastError(dir)).toBe("axe node: panic: panicked at src/x.rs:1:1:");
    // Only what this start wrote.
    const marks = { node: statSync(join(log, "node.log")).size, launchd: statSync(join(log, "launchd.log")).size };
    expect(lastError(dir, marks)).toBeUndefined();
  });

  it("stops what a previous Desktop loaded for the profile, and adopts it when running", async () => {
    const t = setup();
    const p = t.local("this-mac");
    await t.node.start(p, { url: "http://127.0.0.1:8790" });
    const again = new NodeController({ supervisor: t.sup, axe: AXE, core: t.core, env: t.env, clock: t.clock });
    await again.stop(p);
    expect(t.sup.loaded("node")).toBeUndefined();
    await t.node.start(p, { url: "http://127.0.0.1:8790" });
    const third = new NodeController({ supervisor: t.sup, axe: AXE, core: t.core, env: t.env, clock: t.clock });
    const ops = t.sup.ops.length;
    expect(await third.start(p, { url: "http://127.0.0.1:8790" })).toBe("running");
    expect(t.sup.ops.length).toBe(ops);
  });

  it("without a supervisor or a bundled axe the node is not run by Desktop", async () => {
    const t = setup();
    const n = new NodeController({ supervisor: null, axe: null, core: t.core, env: t.env });
    const p = t.local("x");
    expect(await n.start(p, { url: "http://127.0.0.1:8790" })).toBe("unmanaged");
    expect(await n.status(p)).toBe("unmanaged");
    expect(await n.activeRuns(p)).toBe(0);
  });
});
