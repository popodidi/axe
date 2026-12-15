/**
 * ServerController and NodeController on the fake supervisor, case by
 * case (the MBT, profile-activator.mbt.test.ts, drives them in random
 * sequences): the files they write in a profile's directories, external
 * servers left alone, adopting their own daemons, crash loops, the node's
 * journal, drain versus force, and attach-only without a supervisor.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FakeSupervisor, autoClock } from "../test/fake-supervisor";
import { NodeController, journalRuns } from "./node/node-controller";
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

  it("a crash loop fails the start with where its log is", async () => {
    const t = setup();
    t.sup.crashLoop = () => true;
    const p = t.local("this-mac");
    await expect(t.server.start(p)).rejects.toThrow(`axe server did not answer on 127.0.0.1:8790 (exit status 1); see ${join(t.dir, "this-mac", "server", "log")}`);
    // Still Desktop's to stop (the activator does).
    await t.server.stop(p);
    expect(t.sup.loaded("server")).toBeUndefined();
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
