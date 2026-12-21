/**
 * Desktop's local node launched exactly as Desktop launches it since task
 * 4199 (NodeController's spec: the app's executable as plain Node with
 * `launch-node.cjs`, `ELECTRON_RUN_AS_NODE`, the profile's env and cwd;
 * here the test's Node stands in for the app's executable, and a small
 * process supervisor for launchd) against a real `axe server` with sign-in
 * on (opt in: `AXE_DESKTOP_TEST_AXE=<path to a built axe>`; CI's desktop
 * job has no Rust build).
 *
 * A joined node authenticates by its own key, with no API key anywhere
 * (task 4237). Removed on the server, it says so (not "set AXE_TOKEN") and
 * Desktop joins again at its next start; with its identity file gone and no
 * API key, Settings says the file is missing.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { fakeBox } from "../../test/fake-box";
import { ProfileStore } from "../profile/profile-store";
import type { DaemonName, DaemonSpec, DaemonStatus, DaemonSupervisor } from "../supervisor/daemon-supervisor";
import { NodeController } from "./node-controller";
import { identityFile, NodeEnroller } from "./node-enroller";

const AXE = process.env.AXE_DESKTOP_TEST_AXE;
const PORT = 19000 + Math.floor(Math.random() * 1000);
const URL_ = `http://127.0.0.1:${PORT}`;

const kids: ChildProcess[] = [];
afterAll(() => {
  for (const k of kids) k.kill("SIGKILL");
});

/** launchd in small: runs the spec as given (program, args, the whole env,
 * cwd, output to its log), no restarts. */
class ProcessSupervisor implements DaemonSupervisor {
  private child: ChildProcess | null = null;
  private spec: DaemonSpec | null = null;
  private lastExit: number | undefined;
  specs: DaemonSpec[] = [];
  async start(spec: DaemonSpec) {
    await this.stop(spec.name);
    this.spec = spec;
    this.specs.push(spec);
    this.lastExit = undefined;
    const out = openSync(spec.log, "a");
    const c = spawn(spec.program, spec.args, { env: spec.env, cwd: spec.cwd, stdio: ["ignore", out, out] });
    kids.push(c);
    c.on("exit", (code) => {
      this.lastExit = code ?? 1;
      if (this.child === c) this.child = null;
    });
    this.child = c;
  }
  async stop(_name: DaemonName) {
    const c = this.child;
    this.child = null;
    this.spec = null;
    if (!c || c.exitCode !== null) return;
    const gone = new Promise((r) => c.once("exit", r));
    c.kill("SIGTERM");
    await gone;
  }
  async restart(name: DaemonName) {
    if (this.spec) await this.start(this.spec);
    void name;
  }
  async status(_name: DaemonName): Promise<DaemonStatus> {
    if (!this.spec) return { state: "absent" };
    if (this.child) return { state: "running", pid: this.child.pid, profile: this.spec.profile, core: this.spec.core };
    return { state: "exited", lastExit: this.lastExit, profile: this.spec.profile, core: this.spec.core };
  }
}

async function until<T>(what: string, f: () => Promise<T | undefined>, ms = 30_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await f().catch(() => undefined);
    if (v !== undefined) return v;
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}

/** The owner's API key on a fresh server: a login link (the ops token
 * beside its database), its session, then `POST /api/tokens`. */
async function ownerKey(dir: string, env: Record<string, string>): Promise<string> {
  const ops = readFileSync(join(dir, "ops.token"), "utf8").trim();
  const link = spawnSync(AXE!, ["web", "login-link"], { env: { ...env, AXE_SERVER: URL_, AXE_TOKEN: ops }, encoding: "utf8" });
  const path = /\/login\?code=\S+/.exec(`${link.stdout}${link.stderr}`)?.[0];
  if (!path) throw new Error(`no login link: ${link.stderr}`);
  const login = await fetch(`${URL_}${path}`, { redirect: "manual" });
  const cookie = login.headers.get("set-cookie")?.split(";")[0];
  if (!cookie) throw new Error(`no session from the login link (HTTP ${login.status})`);
  const r = await fetch(`${URL_}/api/tokens`, { method: "POST", headers: { cookie, origin: URL_, "content-type": "application/json" }, body: "{}" });
  const secret = ((await r.json()) as { secret?: string }).secret;
  if (!secret) throw new Error(`no API key (HTTP ${r.status})`);
  return secret;
}

type NodeRow = { name: string; state: string; connected: boolean };

describe.skipIf(!AXE)("Desktop's local node launched as Desktop launches it, with a real axe", () => {
  it("authenticates by its own key; a removed node or a missing identity file says so", { timeout: 180_000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), "axe-node-launch-"));
    const home = join(dir, "home");
    mkdirSync(home);
    const env = { HOME: home, PATH: "/usr/bin:/bin" };
    const server = spawn(AXE!, ["server", "--listen", `127.0.0.1:${PORT}`], {
      env: { ...env, AXE_CONFIG: join(dir, "server.toml"), AXE_DB: join(dir, "axe.db") },
      stdio: "ignore",
    });
    kids.push(server);
    await until("server", async () => ((await fetch(`${URL_}/healthz`)).ok ? true : undefined));
    // Sign-in is on: nothing without a credential.
    expect((await fetch(`${URL_}/api/nodes`)).status).toBe(401);
    const key = await ownerKey(dir, env);
    const owner = { authorization: `Bearer ${key}` };
    const node = async (name: string) => (await (await fetch(`${URL_}/api/nodes/${name}`, { headers: owner })).json()) as NodeRow;

    const store = new ProfileStore({ file: join(dir, "profiles.json"), root: join(dir, "profiles"), box: fakeBox() });
    const enroller = new NodeEnroller({ store, axe: AXE!, env: async () => env, fetch: (u, i) => fetch(u, i), hostName: () => "mac" });
    const sup = new ProcessSupervisor();
    // `host`: the app's executable (here this Node) runs the launcher.
    const nodes = new NodeController({ supervisor: sup, axe: AXE!, core: async () => "axe test", env: async () => env, host: process.execPath, settleMs: 3000 });
    let p = store.create({ name: "Remote", server: { mode: "remote", url: URL_, apiKey: key }, node: { enabled: true } });
    // As ProfileActivator starts it: enroll, then start (no node key).
    const start = async () => {
      p = await enroller.prepare(store.get(p.id)!);
      return nodes.start(p, { url: URL_ });
    };
    expect(await start()).toBe("running");
    const dirN = p.node.dir!;
    expect(p.node.enrollment!.name).toBe("mac");
    const spec = sup.specs.at(-1)!;
    expect(spec.program).toBe(process.execPath);
    expect(spec.args).toEqual([join(dirN, "launch-node.cjs"), AXE, "node"]);
    expect(spec.env).toMatchObject({ ELECTRON_RUN_AS_NODE: "1", AXE_NODE_IDENTITY: identityFile(dirN), AXE_TOKEN_FILE: join(dirN, "token"), AXE_SERVER: URL_ });
    expect(spec.env.AXE_TOKEN).toBeUndefined();
    expect(existsSync(join(dirN, "token"))).toBe(false);
    await until("mac connected", async () => ((await node("mac")).connected ? true : undefined));
    const log = () => readFileSync(join(dirN, "log", "node.log"), "utf8");
    expect(log()).toContain(`axe node: node mac by its own key (${identityFile(dirN)})`);
    // It stays connected.
    await new Promise((r) => setTimeout(r, 5000));
    expect((await node("mac")).connected).toBe(true);
    expect(await nodes.failure(p)).toBeUndefined();
    expect(log()).not.toContain(" ERROR ");
    await nodes.stop(p, "force");
    await until("mac offline", async () => ((await node("mac")).connected ? undefined : true));

    // Removed on the server (`axe node rm`, Portal → Nodes): the node says
    // its key is not taken, never "set AXE_TOKEN".
    const kept = readFileSync(identityFile(dirN), "utf8");
    expect((await fetch(`${URL_}/api/nodes/mac`, { method: "DELETE", headers: owner })).status).toBe(200);
    await expect(nodes.start(p, { url: URL_ })).rejects.toThrow(/axe node exited \(status 1\): unauthorized: the server does not take node mac's own key/);
    const removed = (await nodes.failure(p))!;
    expect(removed).toContain("join this host again");
    expect(removed).not.toContain("to an API key");
    expect(readFileSync(identityFile(dirN), "utf8")).toContain(JSON.parse(kept).key);
    // Desktop's next start (Settings → Local Node → Retry) joins again.
    expect(await start()).toBe("running");
    expect(p.node.enrollment!.name).toBe("mac-2");
    await until("mac-2 connected", async () => ((await node("mac-2")).connected ? true : undefined));
    await nodes.stop(p, "force");

    // Its identity file gone and no API key (launchd restarting it without
    // Desktop putting the file back): Settings says the file is missing.
    rmSync(identityFile(dirN));
    await expect(nodes.start(p, { url: URL_ })).rejects.toThrow(`this node has no identity file (${identityFile(dirN)}) and no API key`);
    expect(await nodes.failure(p)).not.toContain("to an API key");
    // Desktop puts it back from the Keychain at its next start.
    expect(await start()).toBe("running");
    await until("mac-2 connected again", async () => ((await node("mac-2")).connected ? true : undefined));
    await nodes.stop(p, "force");
    server.kill("SIGTERM");
  });
});
