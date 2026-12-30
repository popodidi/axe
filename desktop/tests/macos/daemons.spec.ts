/**
 * Local daemons on a real macOS host (axe-desktop-app.md §6.3, PR 4): the
 * app under launchd with the bundled `axe` (`AXE_DESKTOP_BUNDLED_AXE`, a
 * release build), driven like a user would through `window.axe`, the menu
 * bar item and ⌘Q, checked with `launchctl print`:
 *
 * 1. A first open starts "This Mac". Local Server + Local Node: a task run in flight survives ⌘Q and
 *    finishes; a relaunch adopts both daemons (same pids).
 * 2. Remote Server + Local Node: switching there stops the old profile's
 *    daemons before the new node starts (never both); its run survives ⌘Q.
 * 3. Quit Desktop & Stop Local Daemons asks, drains (the run finishes,
 *    not aborted), then nothing is loaded and no plist is left.
 * 4. An externally started `axe` on a local profile's port is attached and
 *    never stopped, restarted or killed.
 *
 * It uses the real user's `~/Library/LaunchAgents` and the labels
 * `io.axe-os.{server,node}`: run it on a throwaway macOS host or CI runner
 * (`npm -w desktop run test:macos`, with `target/release/axe` built).
 */
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { execFile, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { Activation, ProfilesState } from "../../src/shared/profiles";
import { parsePrint, plistEnv } from "../../src/main/supervisor/launchctl-supervisor";

const AXE = process.env.AXE_BIN ?? resolve(import.meta.dirname, "../../../target/release/axe");
const UID = process.getuid!();
const AGENTS = join(homedir(), "Library", "LaunchAgents");
const LOCAL_PORT = 18790;
const EXT_PORT = 18800;
const EXT = `http://127.0.0.1:${EXT_PORT}`;
const userData = mkdtempSync(join(tmpdir(), "axe-desktop-macos-"));
const extDir = mkdtempSync(join(tmpdir(), "axe-external-"));
const evidence = process.env.AXE_MACOS_EVIDENCE ?? join(userData, "evidence.log");
let external: ChildProcess;
let localId = "";
let remoteId = "";

const note = (line: string) => writeFileSync(evidence, `${new Date().toISOString()} ${line}\n`, { flag: "a" });

/** The stub agent: a run long enough to quit Desktop under it. The release build must not be counted as an install. */
const STUB = `[telemetry]
send = "off"

[agents.stub]
cmd = ["sh", "-c", "sleep 20; axe task set \\"$AXE_TASK\\" --state done"]
session = "none"
`;

type Job = { loaded: boolean; pid?: number; profile?: string };

function job(name: "server" | "node"): Job {
  const r = spawnSync("/bin/launchctl", ["print", `gui/${UID}/io.axe-os.${name}`], { encoding: "utf8" });
  if (r.status !== 0) return { loaded: false };
  const file = join(AGENTS, `io.axe-os.${name}.plist`);
  const p = parsePrint(r.stdout);
  return { loaded: true, pid: p.pid, profile: existsSync(file) ? plistEnv(readFileSync(file, "utf8"), "AXE_DESKTOP_PROFILE") : undefined };
}

function jobAsync(name: "server" | "node"): Promise<Job> {
  return new Promise((res) =>
    execFile("/bin/launchctl", ["print", `gui/${UID}/io.axe-os.${name}`], (err, out) => {
      if (err) return res({ loaded: false });
      const file = join(AGENTS, `io.axe-os.${name}.plist`);
      res({ loaded: true, pid: parsePrint(String(out)).pid, profile: existsSync(file) ? plistEnv(readFileSync(file, "utf8"), "AXE_DESKTOP_PROFILE") : undefined });
    }),
  );
}

function cli(server: string, ...args: string[]) {
  const r = spawnSync(AXE, args, { encoding: "utf8", env: { HOME: join(extDir, "home"), PATH: `${dirname(AXE)}:/usr/bin:/bin`, AXE_SERVER: server } });
  if (r.status !== 0) throw new Error(`axe ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

const taskState = (server: string, id: string) => (JSON.parse(cli(server, "task", "show", id, "--json")) as { state: string }).state;

async function until<T>(what: string, fn: () => T | Promise<T>, ok: (v: T) => boolean, ms = 60_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (ok(v)) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}: ${JSON.stringify(v)}`);
    await new Promise((r) => setTimeout(r, 250));
  }
}

async function healthy(url: string) {
  try {
    return (await fetch(`${url}/healthz`)).ok;
  } catch {
    return false;
  }
}

/** A task on `server` owned by a paused bot, running the stub agent. */
function addTask(server: string, title: string) {
  try {
    cli(server, "bot", "add", "owner");
    cli(server, "bot", "pause", "owner");
  } catch {
    // Already there.
  }
  return cli(server, "task", "add", "--title", title, "--agent", "stub", "--owner", "bot:owner");
}

async function launch(): Promise<{ app: ElectronApplication; page: Page }> {
  const app = await electron.launch({
    args: [resolve(import.meta.dirname, "../..")],
    env: { ...(process.env as Record<string, string>), AXE_DESKTOP_USER_DATA: userData, AXE_DESKTOP_BUNDLED_AXE: AXE, AXE_DESKTOP_TEST_HOOKS: "1" },
  });
  const page = await app.firstWindow();
  return { app, page };
}

const state = (page: Page) => page.evaluate(() => (window as unknown as { axe: { getProfiles(): Promise<ProfilesState> } }).axe.getProfiles());
const activation = async (page: Page) => (await state(page)).activation;
const ready = (page: Page, server: Activation["server"], node: Activation["node"]) =>
  until(`ready (${server}, ${node})`, () => activation(page), (a) => a.phase === "ready" && a.server === server && a.node === node);

/** ⌘Q: Quit Desktop. */
async function quit(app: ElectronApplication) {
  await Promise.all([app.waitForEvent("close", { timeout: 120_000 }), app.evaluate(({ app }) => void setTimeout(() => app.quit(), 0))]);
}

const trayItems = (app: ElectronApplication) =>
  app.evaluate(() => (globalThis as unknown as { __axeDesktop: { tray: { items(): { id: string; label: string; enabled: boolean }[] } } }).__axeDesktop.tray.items());

/** Desktop's configs, before it writes its own: the stub agent and runtime. */
function seed(p: { server: { mode: string; dir?: string }; node: { enabled: boolean; dir?: string } }) {
  if (p.server.mode === "local" && p.server.dir) {
    const log = join(p.server.dir, "log");
    writeFileSync(join(p.server.dir, "config.toml"), `log_dir = ${JSON.stringify(log)}\n\n[log]\noutput = "file"\ndir = ${JSON.stringify(log)}\n\n${STUB}`);
  }
  if (p.node.enabled && p.node.dir) {
    const d = p.node.dir;
    mkdirSync(join(d, "runtimes", "stub"), { recursive: true });
    writeFileSync(join(d, "runtimes", "stub", "runtime.toml"), 'agent = "stub"\n');
    writeFileSync(
      join(d, "config.toml"),
      `workspace_root = ${JSON.stringify(join(d, "worktrees"))}\nlog_dir = ${JSON.stringify(join(d, "log"))}\ncli_dir = ${JSON.stringify(join(d, "cli"))}\npoll_seconds = 2\n\n[log]\noutput = "file"\ndir = ${JSON.stringify(join(d, "log"))}\n\n[node]\nauto_upgrade = "off"\n\n${STUB}`,
    );
  }
}

type View = { id: string; server: { mode: string; dir?: string }; node: { enabled: boolean; dir?: string } };
async function createProfile(page: Page, input: unknown): Promise<View> {
  const r = await page.evaluate((i) => (window as unknown as { axe: { createProfile(p: unknown, a: boolean): Promise<{ ok: boolean; value: View }> } }).axe.createProfile(i, false), input);
  expect(r.ok).toBe(true);
  return r.value;
}
const switchTo = (page: Page, id: string) => page.evaluate((x) => (window as unknown as { axe: { switchProfile(id: string): Promise<unknown> } }).axe.switchProfile(x), id);

function bootoutAll() {
  for (const n of ["server", "node"]) spawnSync("/bin/launchctl", ["bootout", `gui/${UID}/io.axe-os.${n}`]);
}

test.describe.configure({ mode: "serial", timeout: 240_000 });

test.beforeAll(async () => {
  expect(process.platform).toBe("darwin");
  expect(existsSync(AXE)).toBe(true);
  bootoutAll();
  note(`axe ${cli(EXT, "--version")}; userData ${userData}`);
  // The external server: an axe the user started by hand (never Desktop's).
  mkdirSync(join(extDir, "home"), { recursive: true });
  writeFileSync(join(extDir, "config.toml"), STUB);
  const out = openSync(join(extDir, "server.log"), "a");
  external = spawn(AXE, ["server", "--listen", `127.0.0.1:${EXT_PORT}`, "--no-auth"], {
    env: { HOME: join(extDir, "home"), PATH: "/usr/bin:/bin", AXE_CONFIG: join(extDir, "config.toml"), AXE_DB: join(extDir, "axe.db") },
    stdio: ["ignore", out, out],
    detached: true,
  });
  await until("external server", () => healthy(EXT), Boolean, 30_000);
  note(`external axe server pid ${external.pid} on ${EXT}`);
});

test.afterAll(() => {
  bootoutAll();
  if (external.pid) process.kill(external.pid);
});

test("Local Server + Local Node: a run survives ⌘Q, a relaunch adopts both daemons", async () => {
  let { app, page } = await launch();
  // A first open starts "This Mac" by itself, behind the first screen.
  await expect(page.getByRole("heading", { name: "Connect your AI account" })).toBeVisible({ timeout: 30_000 });
  await ready(page, "running", "running");
  const [first] = (await state(page)).profiles;
  expect(first).toMatchObject({ name: "This Mac", setup: true });
  expect([job("server").profile, job("node").profile]).toEqual([first!.id, first!.id]);
  await expect(page.getByRole("button", { name: /^Claude/ })).toBeEnabled();
  note("first open: This Mac's server and node are up behind the first screen");
  const p = await createProfile(page, { name: "Local Mac", server: { mode: "local", listen: `127.0.0.1:${LOCAL_PORT}` }, node: { enabled: true } });
  localId = p.id;
  seed(p);
  await switchTo(page, localId);
  await ready(page, "running", "running");
  const server = job("server");
  const node = job("node");
  note(`local profile up: server ${JSON.stringify(server)} node ${JSON.stringify(node)}`);
  expect(server).toMatchObject({ loaded: true, profile: localId });
  expect(node).toMatchObject({ loaded: true, profile: localId });
  expect(server.pid).toBeGreaterThan(0);
  expect(node.pid).toBeGreaterThan(0);

  const LOCAL = `http://127.0.0.1:${LOCAL_PORT}`;
  const id = addTask(LOCAL, "survives quit");
  await until("run started", () => taskState(LOCAL, id), (s) => s === "in_progress");
  const items = await until("tray shows the run", () => trayItems(app), (i) => i.some((x) => x.label === "Local Node: Running · 1 active run"), 20_000);
  note(`tray: ${items.map((i) => `${i.id}=${i.label}${i.enabled ? "" : " (disabled)"}`).join(" | ")}`);
  for (const want of ["Restart Local Daemons", "Stop Local Daemons", "Quit Axe", "Quit Axe & Stop Local Daemons"]) expect(items.map((i) => i.label)).toContain(want);

  await quit(app);
  note("⌘Q: Desktop quit");
  expect(job("server")).toMatchObject({ loaded: true, pid: server.pid });
  expect(job("node")).toMatchObject({ loaded: true, pid: node.pid });
  await until("the run finishes with Desktop gone", () => taskState(LOCAL, id), (s) => s === "done");
  note(`task ${id} done after ⌘Q; daemons still pids ${server.pid}/${node.pid}`);

  ({ app, page } = await launch());
  await ready(page, "running", "running");
  expect(job("server").pid).toBe(server.pid);
  expect(job("node").pid).toBe(node.pid);
  note("relaunch adopted both daemons (same pids)");
  await quit(app);
});

test("Remote Server + Local Node: the switch stops the old daemons before the new node starts; a run survives ⌘Q", async () => {
  let { app, page } = await launch();
  await ready(page, "running", "running");
  const old = { server: job("server"), node: job("node") };
  const p = await createProfile(page, { name: "Remote + Mac", server: { mode: "remote", url: EXT }, node: { enabled: true } });
  remoteId = p.id;
  seed(p);
  // launchd as seen during the switch, every few ms.
  const seen: { server: Job; node: Job }[] = [];
  let watching = true;
  const watcher = (async () => {
    while (watching) seen.push({ server: await jobAsync("server"), node: await jobAsync("node") });
  })();
  await switchTo(page, remoteId);
  await ready(page, "remote", "running");
  watching = false;
  await watcher;
  note(`switch: ${seen.length} launchctl snapshots`);
  for (const s of seen) expect(s.node.profile === remoteId && s.server.loaded, "the new node ran beside the old server").toBe(false);
  const firstNew = seen.findIndex((s) => s.node.profile === remoteId);
  const lastOld = seen.map((s) => s.node.profile === localId || s.server.loaded).lastIndexOf(true);
  if (firstNew >= 0) expect(lastOld).toBeLessThan(firstNew);
  expect(job("server").loaded).toBe(false);
  const node = job("node");
  expect(node).toMatchObject({ loaded: true, profile: remoteId });
  expect(node.pid).not.toBe(old.node.pid);
  // The old server process is gone.
  expect(spawnSync("/bin/kill", ["-0", String(old.server.pid)]).status).not.toBe(0);
  note(`switched: old server ${old.server.pid} gone, new node ${node.pid} for ${remoteId}`);

  const id = addTask(EXT, "remote run survives quit");
  await until("run started on the remote server", () => taskState(EXT, id), (s) => s === "in_progress");
  await quit(app);
  expect(job("node")).toMatchObject({ loaded: true, pid: node.pid });
  await until("the remote run finishes with Desktop gone", () => taskState(EXT, id), (s) => s === "done");
  note(`remote task ${id} done after ⌘Q; node ${node.pid} still running`);
  ({ app, page } = await launch());
  await ready(page, "remote", "running");
  expect(job("node").pid).toBe(node.pid);
  await quit(app);
});

test("Quit Desktop & Stop Local Daemons asks, drains the run, then nothing is left loaded", async () => {
  const { app, page } = await launch();
  await ready(page, "remote", "running");
  const id = addTask(EXT, "drained on quit");
  await until("run started", () => taskState(EXT, id), (s) => s === "in_progress");
  await until("Desktop sees the run", () => activation(page), (a) => a.runs === 1, 20_000);
  await app.evaluate(() => {
    (globalThis as unknown as { __axeDesktop: { drainAnswer: string } }).__axeDesktop.drainAnswer = "drain";
  });
  const closed = app.waitForEvent("close", { timeout: 180_000 });
  const t0 = Date.now();
  expect(await app.evaluate(() => (globalThis as unknown as { __axeDesktop: { tray: { click(id: string): boolean } } }).__axeDesktop.tray.click("quit-stop"))).toBe(true);
  // It asked first (Drain & Quit / Force Quit / Cancel), while the run went on.
  const asked = await until("the question", () => app.evaluate(() => (globalThis as unknown as { __axeDesktop: { asked: unknown[] } }).__axeDesktop.asked), (q) => q.length > 0, 15_000);
  expect(asked).toEqual([{ profile: "Remote + Mac", runs: 1, action: "quit" }]);
  note(`asked ${JSON.stringify(asked)}`);
  await closed;
  note(`Quit & Stop: Desktop quit after ${Math.round((Date.now() - t0) / 1000)} s`);
  // Drained, not aborted: the run reached done by itself.
  expect(taskState(EXT, id)).toBe("done");
  expect(job("node").loaded).toBe(false);
  expect(job("server").loaded).toBe(false);
  expect(existsSync(join(AGENTS, "io.axe-os.node.plist"))).toBe(false);
  expect(existsSync(join(AGENTS, "io.axe-os.server.plist"))).toBe(false);
  expect(await healthy(EXT)).toBe(true);
  note(`task ${id} done (drained); no io.axe-os.* loaded, no plists`);
});

test("an external axe on a local profile's port is attached and never stopped", async () => {
  const { app, page } = await launch();
  await ready(page, "remote", "running");
  const p = await createProfile(page, { name: "Hand Started", server: { mode: "local", listen: `127.0.0.1:${EXT_PORT}` }, node: { enabled: false } });
  await switchTo(page, p.id);
  await ready(page, "external", "off");
  expect(job("server").loaded).toBe(false);
  expect(job("node").loaded).toBe(false);
  const items = await trayItems(app);
  expect(items.find((i) => i.id === "server")?.label).toMatch(/^Server: External 127\.0\.0\.1:18800/);
  expect(items.some((i) => i.id === "quit-stop" || i.id === "restart")).toBe(false);
  // Stop and Restart leave it alone too.
  await app.evaluate(async () => {
    const a = (globalThis as unknown as { __axeDesktop: { activator: { stopDaemons(): Promise<unknown>; reload(): Promise<unknown> } } }).__axeDesktop.activator;
    await a.stopDaemons();
    await a.reload();
  });
  await ready(page, "external", "off");
  await quit(app);
  expect(await healthy(EXT)).toBe(true);
  expect(spawnSync("/bin/kill", ["-0", String(external.pid)]).status).toBe(0);
  note(`external axe ${external.pid} attached, still running after Stop, Restart and ⌘Q`);
});

test("a node that cannot start, or cannot reach its server, says why in Settings → Nodes (task 4199)", async () => {
  const { app, page } = await launch();
  await ready(page, "external", "off");
  const shots = process.env.AXE_MACOS_EVIDENCE ? dirname(process.env.AXE_MACOS_EVIDENCE) : userData;
  const settings = async (name: string) => {
    await page.getByRole("button", { name: /^Profile: / }).click();
    await page.getByRole("menuitem", { name: "Settings" }).click();
    const dialog = page.getByRole("dialog", { name: "Settings" });
    await dialog.getByRole("navigation", { name: "Settings sections" }).getByRole("button", { name: "Nodes" }).click();
    await dialog.locator("[data-control=node-open]").first().click();
    const node = dialog.getByTestId("local-node");
    await node.screenshot({ path: join(shots, `${name}.png`) });
    const text = (await node.textContent()) ?? "";
    await page.keyboard.press("Escape");
    return text;
  };

  // A config it cannot read: it exits before its log opens.
  const broken = await createProfile(page, { name: "Broken Node", server: { mode: "remote", url: EXT }, node: { enabled: true } });
  seed(broken);
  writeFileSync(join(broken.node.dir!, "config.toml"), "workspace_root = [\n");
  await switchTo(page, broken.id);
  const failed = await ready(page, "remote", "failed");
  note(`broken node: ${failed.nodeError}`);
  expect(failed.nodeError).toMatch(/^axe node exited \(status 1\): config .*TOML parse error/);
  const shown = await settings("node-failed");
  expect(shown).toContain("Failed to start");
  expect(shown).toContain(failed.nodeError!);
  expect(job("node").loaded).toBe(false);

  // A server it cannot reach: it keeps trying, under the app's executable.
  const away = await createProfile(page, { name: "Away", server: { mode: "remote", url: "http://127.0.0.1:1" }, node: { enabled: true } });
  seed(away);
  await switchTo(page, away.id);
  await ready(page, "remote", "running");
  const node = job("node");
  const plist = readFileSync(join(AGENTS, "io.axe-os.node.plist"), "utf8");
  expect(plist).toContain("<key>AssociatedBundleIdentifiers</key>");
  expect(plist).toContain("launch-node.cjs");
  const waiting = await until("the reason it is not connected", () => activation(page), (a) => a.node === "running" && !!a.nodeError, 60_000);
  note(`away node ${node.pid}: ${waiting.nodeError}`);
  expect(waiting.nodeError).toContain("cannot reach axe server at http://127.0.0.1:1");
  const away2 = await settings("node-not-connected");
  expect(away2).toContain("Not connected");
  await app.evaluate(async () => {
    await (globalThis as unknown as { __axeDesktop: { activator: { stopDaemons(): Promise<unknown> } } }).__axeDesktop.activator.stopDaemons();
  });
  expect(job("node").loaded).toBe(false);
  await quit(app);
});
