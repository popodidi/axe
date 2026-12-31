/**
 * Settings → Runtimes and the first run's sign-in, end to end: the built app
 * and a real axe (server and node, sign-in on) in a scratch HOME. The node
 * runs stand-in CLIs and a stand-in npm, so no provider account and no
 * download is needed; everything between the window and those programs is real.
 *
 * Each action is pressed in the window and its effect read back with `axe`.
 * Then what must not work: a key the server refuses (403), a server without
 * a route, and no connection. A proxy in front of the server makes the first
 * two: it gives the server another key, or a path it does not have.
 *
 * What is typed is nowhere but the node's login store. Pictures with
 * AXE_RC_GALLERY_DIR. Needs a display: on headless Linux use `xvfb-run -a`.
 */
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import { connect, createServer as netServer, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { axeBinary } from "./axe-server";
import { gallery, galleryArgs } from "./gallery";

const dir = mkdtempSync(join(tmpdir(), "axe-runtimes-e2e-"));
const home = join(dir, "home");
const runtimes = join(dir, "runtimes");
const flags = join(dir, "flags");
const log = join(dir, "mono.log");
const trace = join(dir, "ipc.jsonl");
const KEY = `sk-e2e-${randomBytes(12).toString("hex")}`;
let port = 0;
let mono: ChildProcess | undefined;
let owner = "";
let weak = "";

/** `codex` as npm installs it: a key or a device code signs it in; the page is "done" once the flag is there. */
const CODEX = (version: string) => `#!/bin/sh
case "$1 $2" in
"--version "*) echo "codex-cli ${version}" ;;
"login --with-api-key") cat > "$CODEX_HOME/auth.json" ;;
"login --device-auth")
  printf '1. Open this link in your browser\\n   https://auth.openai.com/codex/device\\n2. Enter this one-time code\\n   WXYZ-12AB3\\n'
  i=0; while [ ! -e "${flags}/signed-in" ]; do i=$((i+1)); [ $i -gt 600 ] && exit 1; sleep 0.2; done
  rm "${flags}/signed-in"; echo '{}' > "$CODEX_HOME/auth.json" ;;
"login status") [ -f "$CODEX_HOME/auth.json" ] || { echo "Not logged in"; exit 1; } ;;
*) exit 2 ;;
esac
`;
/** npm: installs that codex at the version asked for, and lists one newer patch release. */
const NPM = `#!/bin/sh
if [ "$1" = view ]; then
  v=$(cat "${flags}/codex-version"); echo "[\\"$v\\", \\"\${v%.*}.$((\${v##*.}+1))\\"]"; exit 0
fi
for last; do :; done
v=\${last##*@}; echo "$v" > "${flags}/codex-version"
mkdir -p "$4/bin"; sed "s/@VERSION@/$v/" "${flags}/codex" > "$4/bin/codex"; chmod 755 "$4/bin/codex"
`;
const CLAUDE = `#!/bin/sh
case "$1 $2" in
"--version "*) echo "2.1.400 (Claude Code)" ;;
"auth status") exit 0 ;;
*) sleep 1; exit 0 ;;
esac
`;

const script = (path: string, text: string) => writeFileSync(path, text, { mode: 0o755 });
const now = () => Math.floor(Date.now() / 1000);

function prepare() {
  const bin = join(dir, "bin");
  for (const d of [bin, flags, join(home, ".config/axe"), join(dir, "ws")]) mkdirSync(d, { recursive: true });
  script(join(bin, "npm"), NPM);
  script(join(bin, "claude"), CLAUDE);
  script(join(flags, "codex"), CODEX("@VERSION@"));
  const states = {
    "claude-1": { state: "limited", until: now() + 3 * 86_400, last_failure: { class: "quota", message: "You have hit your weekly limit", at: now() - 600 } },
    "claude-2": { state: "ok" },
  };
  for (const [name, state] of Object.entries(states)) {
    mkdirSync(join(runtimes, name, "home"), { recursive: true });
    writeFileSync(join(runtimes, name, "runtime.toml"), `harness = "claude-code"\nlogin_dir = "${join(runtimes, name, "home")}"\n`);
    writeFileSync(join(runtimes, name, "state.json"), JSON.stringify(state));
  }
  writeFileSync(join(home, ".config/axe/config.toml"), `workspace_root = "${join(dir, "ws")}"\nlog_dir = "${join(dir, "logs")}"\npoll_seconds = 1\n\n[runtimes]\ndir = "${runtimes}"\n`);
}

const env = () => ({ HOME: home, PATH: `${join(dir, "bin")}:/usr/bin:/bin`, TMPDIR: tmpdir(), DO_NOT_TRACK: "1" });

async function startAxe() {
  const fd = openSync(log, "a");
  mono = spawn(axeBinary(), ["mono", "--listen", `127.0.0.1:${port}`, "--auth"], { env: env(), stdio: ["ignore", fd, fd] });
  await expect.poll(async () => (await fetch(`http://127.0.0.1:${port}/healthz`).catch(() => null))?.ok ?? false, { timeout: 30_000 }).toBe(true);
}
const stopAxe = () =>
  new Promise<void>((done) => {
    if (!mono || mono.exitCode !== null) return done();
    mono.once("exit", () => done());
    mono.kill("SIGINT");
  });

function cli(...args: string[]) {
  const r = spawnSync(axeBinary(), args, { env: { ...env(), AXE_SERVER: `http://127.0.0.1:${port}`, AXE_TOKEN: owner }, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`axe ${args.join(" ")}: ${r.stderr}`);
  return r.stdout;
}
type Reported = { name: string; state: string; display_name?: string; pending?: boolean; cli?: { version?: string } };
/** Every runtime as `axe runtimes list` has it. */
function reported(): Reported[] {
  const out: Reported[] = [];
  const walk = (v: unknown) => {
    if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === "object") {
      const o = v as Record<string, unknown>;
      if (typeof o.name === "string" && typeof o.state === "string") out.push(o as unknown as Reported);
      else Object.values(o).forEach(walk);
    }
  };
  walk(JSON.parse(cli("runtimes", "list", "--json")));
  return out;
}
const one = (name: string) => reported().find((r) => r.name === name);
const agentOf = (bot: string) => (JSON.parse(cli("bot", "show", bot, "--json")) as { agent?: string }).agent;

/** In front of the server: gives writes to runtimes another key, or a route a path the server does not have. */
const front = {
  server: undefined as Server | undefined,
  url: "",
  refuse: false,
  missing: null as RegExp | null,
  open: new Set<Socket>(),
  async start() {
    this.server = createServer((req, res) => {
      const write = req.method !== "GET" && req.url!.startsWith("/api/runtimes");
      const headers = { ...req.headers, host: `127.0.0.1:${port}`, ...(write && this.refuse ? { authorization: `Bearer ${weak}` } : {}) };
      const path = this.missing?.test(`${req.method} ${req.url}`) ? "/api/no-such-route" : req.url;
      const up = request({ host: "127.0.0.1", port, method: req.method, path, headers }, (r) => {
        res.writeHead(r.statusCode ?? 502, r.headers);
        r.pipe(res);
      });
      up.on("error", () => res.destroy());
      req.pipe(up);
    });
    this.server.on("upgrade", (req, socket: Socket, head) => {
      const up = connect(port, "127.0.0.1", () => {
        const lines = [`${req.method} ${req.url} HTTP/1.1`];
        for (let i = 0; i < req.rawHeaders.length; i += 2) lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i]!.toLowerCase() === "host" ? `127.0.0.1:${port}` : req.rawHeaders[i + 1]}`);
        up.write(`${lines.join("\r\n")}\r\n\r\n`);
        if (head.length) up.write(head);
        up.pipe(socket).pipe(up);
      });
      this.open.add(socket);
      const done = () => {
        this.open.delete(socket);
        up.destroy();
        socket.destroy();
      };
      socket.on("close", done).on("error", done);
      up.on("close", done).on("error", done);
    });
    await new Promise<void>((r) => this.server!.listen(0, "127.0.0.1", r));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  },
  stop() {
    for (const s of this.open) s.destroy();
    this.server?.close();
  },
};

let app: ElectronApplication;
let page: Page;
const consoleLines: string[] = [];
async function launch(extra: Record<string, string>) {
  app = await electron.launch({
    args: [resolve(import.meta.dirname, "../.."), ...(process.platform === "linux" ? ["--no-sandbox", "--disable-lcd-text"] : []), ...galleryArgs],
    env: {
      PATH: "/usr/bin:/bin",
      HOME: join(dir, "desktop-home"),
      DISPLAY: process.env.DISPLAY ?? "",
      XAUTHORITY: process.env.XAUTHORITY ?? "",
      AXE_DESKTOP_BASIC_KEYSTORE: "1",
      AXE_DESKTOP_IPC_TRACE: trace,
      DO_NOT_TRACK: "1",
      ...extra,
    },
  });
  // The provider's page is not opened: only that it would be.
  await app.evaluate(({ shell }) => {
    const g = globalThis as unknown as { __opened: string[] };
    g.__opened = [];
    shell.openExternal = async (url: string) => void g.__opened.push(url);
  });
  page = await app.firstWindow();
  page.setDefaultTimeout(15_000);
  page.on("console", (m) => consoleLines.push(m.text()));
}
const opened = () => app.evaluate(() => (globalThis as unknown as { __opened: string[] }).__opened);
const size = (width: number, height: number) => app.evaluate(({ BrowserWindow }, s) => BrowserWindow.getAllWindows()[0]!.setContentBounds({ x: 0, y: 0, ...s }), { width, height });
const shot = (name: string) => gallery(app, page, name);

const pane = () => page.getByTestId("runtimes");
const line = (name: string) => pane().locator(`li[data-runtime="${name}"]`);
const press = (name: string | RegExp) => pane().getByRole("button", { name, exact: typeof name === "string" }).click();
async function menu(name: string, item: string) {
  await line(name).getByRole("button", { name: /^Actions for / }).click();
  await page.getByRole("menuitem", { name: item, exact: true }).click();
}
async function openRuntimes() {
  await page.getByRole("button", { name: /^Profile: / }).click();
  await page.getByRole("menuitem", { name: "Settings" }).click();
  await page.getByTestId("settings").getByRole("button", { name: "Runtimes", exact: true }).click();
}

/** Files under `at` that hold the key. */
function holding(at: string): string[] {
  if (!existsSync(at)) return [];
  return readdirSync(at).flatMap((n) => {
    const p = join(at, n);
    const st = statSync(p, { throwIfNoEntry: false });
    if (!st) return [];
    return st.isDirectory() ? holding(p) : st.isFile() && readFileSync(p).includes(KEY) ? [p] : [];
  });
}

test.describe.configure({ mode: "serial" });

test.beforeAll(async () => {
  prepare();
  port = await new Promise<number>((r) => {
    const s = netServer().listen(0, "127.0.0.1", () => {
      const p = (s.address() as AddressInfo).port;
      s.close(() => r(p));
    });
  });
  await startAxe();
  owner = readFileSync(join(home, ".config/axe/token"), "utf8").trim();
  weak = (JSON.parse(cli("token", "create", "--role", "roles/stats.reader", "--json")) as { secret: string }).secret;
  await front.start();
});

test.afterAll(async () => {
  await app?.close().catch(() => {});
  front.stop();
  await stopAxe();
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test("a first run on a clean profile signs in with the shared login and makes a bot", async () => {
  await launch({ AXE_DESKTOP_USER_DATA: join(dir, "clean") });
  await size(1160, 830);
  await expect(page.getByRole("heading", { name: "Connect your AI account" })).toBeVisible({ timeout: 30_000 });
  await page.getByRole("button", { name: "Use Axe Cloud or your own server" }).click();
  await page.getByLabel("Address").fill(front.url);
  await page.getByLabel("API key").fill(owner);
  await page.getByRole("button", { name: "Connect" }).click();
  // One press on the account: it is installed, added, and its page is ready to open.
  await page.locator('[data-account="codex"]').click({ timeout: 30_000 });
  await expect(page.getByTestId("device-code")).toHaveText("WXYZ-12AB3", { timeout: 60_000 });
  await shot("first-run");
  await page.getByRole("button", { name: /^Open sign-in page/ }).click();
  await expect.poll(opened).toEqual(["https://auth.openai.com/codex/device"]);
  writeFileSync(join(flags, "signed-in"), "");
  await page.getByRole("button", { name: "Create bot" }).click({ timeout: 60_000 });
  await expect(page.getByRole("button", { name: "Switch chat (current: scout)" })).toBeVisible({ timeout: 60_000 });
  expect(one("codex-1")?.state).toBe("ok");
  expect(agentOf("scout")).toContain("codex");
  await app.close();
  // The other tests have their own.
  const file = join(dir, "cos.json");
  writeFileSync(file, JSON.stringify({ name: "cos", agent: "claude-1" }));
  cli("bot", "add", "--file", file);
});

test("the list has what is broken on top, with the one button that fixes it", async () => {
  await launch({ AXE_DESKTOP_USER_DATA: join(dir, "user"), AXE_SERVER: front.url, AXE_TOKEN: owner });
  await size(1160, 830);
  await expect(page.locator("[data-form]").first()).toBeVisible({ timeout: 30_000 });
  await openRuntimes();
  await expect(line("claude-1")).toHaveAttribute("data-group", "fix", { timeout: 30_000 });
  await expect(line("claude-2")).toHaveAttribute("data-group", "working");
  await expect(line("claude-1").getByRole("button", { name: "Switch 1 bot…" })).toBeVisible({ timeout: 30_000 });
  await shot("list");
});

test("add, with a key sealed to the node", async () => {
  await press("+ Add runtime");
  await pane().getByRole("combobox", { name: "Tool" }).click();
  await page.getByRole("option", { name: "Codex" }).click();
  await shot("add");
  await press("Add and log in");
  await press("Use an API key instead");
  await expect(pane().getByTestId("sealed-note")).toContainText(/Key \S+/);
  await shot("key");
  await pane().getByLabel("API key", { exact: true }).fill(KEY);
  await press("Connect");
  await expect(line("codex-2")).toHaveAttribute("data-group", "working", { timeout: 30_000 });
  expect(one("codex-2")?.state).toBe("ok");
  // Only the node's login store has it: not the server's data, a log, the app's files, its IPC or its page.
  const kept = holding(dir);
  expect(kept).toHaveLength(1);
  expect(kept[0]).toContain(join(runtimes, "codex-2"));
  expect(consoleLines.join("\n")).not.toContain(KEY);
  expect(await page.content()).not.toContain(KEY);
});

test("check finds a login that is gone; logging in by device code brings it back", async () => {
  rmSync(holding(runtimes)[0]!);
  await menu("codex-2", "Check");
  await expect(line("codex-2")).toHaveAttribute("data-group", "fix", { timeout: 30_000 });
  await expect(line("codex-2")).toContainText("login check failed");
  // The node keeps a working runtime's state on a failed check, and reports why.
  expect(cli("runtimes", "list", "--json")).toContain("Not logged in");
  await press("Log in Codex 2");
  await expect(pane().getByTestId("device-code")).toHaveText("WXYZ-12AB3", { timeout: 30_000 });
  await shot("login");
  await press(/^Open sign-in page/);
  await expect.poll(opened).toEqual(["https://auth.openai.com/codex/device"]);
  writeFileSync(join(flags, "signed-in"), "");
  // The node still counts it as working, so nothing says when the new login is in use: the page says that.
  await expect(pane()).toContainText("The new login is checked by itself.");
  await press("Runtimes");
  await expect(line("codex-2")).toHaveAttribute("data-group", "working", { timeout: 60_000 });
  expect(one("codex-2")?.state).toBe("ok");
});

test("rename", async () => {
  await menu("codex-2", "Rename…");
  const name = pane().getByLabel("Name", { exact: true });
  await expect(name).toBeFocused();
  await name.fill("Work account");
  await press("Save");
  await expect.poll(() => one("codex-2")?.display_name, { timeout: 30_000 }).toBe("Work account");
  await expect(pane().getByRole("heading", { name: "Work account" })).toBeVisible({ timeout: 30_000 });
  await shot("detail");
  await press("Runtimes");
});

test("switch the bot of a used-up runtime, then retry that runtime", async () => {
  expect(agentOf("cos")).toBe("claude-1");
  await press("Switch 1 bot…");
  await expect(pane()).toContainText("cos starts over with a fresh session, which cannot be undone");
  await shot("switch");
  await press(/^Switch 1 bot to Claude 2$/);
  await expect.poll(() => agentOf("cos"), { timeout: 30_000 }).toBe("claude-2");
  // No bot is left on it: its button is Retry now.
  await press("Retry Claude 1");
  await expect(line("claude-1")).toHaveAttribute("data-group", "working", { timeout: 30_000 });
  expect(one("claude-1")?.state).toBe("ok");
});

test("upgrade", async () => {
  const before = readFileSync(join(flags, "codex-version"), "utf8").trim();
  await menu("codex-2", "Upgrade");
  // Unknown for a moment while it is installed.
  await expect.poll(() => one("codex-2")?.cli?.version ?? before, { timeout: 60_000 }).not.toBe(before);
  await line("codex-2").getByRole("button").first().click();
  await expect(pane()).toContainText(readFileSync(join(flags, "codex-version"), "utf8").trim(), { timeout: 30_000 });
  await press("Runtimes");
});

test("an add can be cancelled while it waits for its login", async () => {
  await press("+ Add runtime");
  await pane().getByRole("combobox", { name: "Tool" }).click();
  await page.getByRole("option", { name: "Codex" }).click();
  await press("Add and log in");
  await expect(pane().getByTestId("device-code")).toBeVisible({ timeout: 30_000 });
  expect(one("codex-3")?.pending).toBe(true);
  await press("Cancel add");
  await expect.poll(() => one("codex-3"), { timeout: 30_000 }).toBeUndefined();
  await expect(line("codex-3")).toHaveCount(0);
});

test("remove asks first and says what stops", async () => {
  await menu("codex-2", "Remove…");
  const ask = page.getByRole("alertdialog", { name: "Remove Work account?" });
  await expect(ask).toBeVisible();
  await shot("remove");
  await ask.getByRole("button", { name: "Cancel" }).click();
  expect(one("codex-2")?.state).toBe("ok");
  await menu("codex-2", "Remove…");
  await ask.getByRole("button", { name: "Remove", exact: true }).click();
  await expect.poll(() => one("codex-2"), { timeout: 30_000 }).toBeUndefined();
  await expect(line("codex-2")).toHaveCount(0);
  expect(existsSync(join(runtimes, "codex-2", "runtime.toml"))).toBe(false);
});

test("a server without the route: the action is gone, the others stay", async () => {
  front.missing = /^POST \/api\/runtimes\/[^/]+\/check/;
  await menu("claude-2", "Check");
  await expect(page.getByRole("region", { name: "Notifications" })).toContainText("This server is too old for that");
  await line("claude-2").getByRole("button", { name: /^Actions for / }).click();
  await expect(page.getByRole("menuitem", { name: "Log in again…" })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "Check", exact: true })).toHaveCount(0);
  await shot("no-route");
  await page.keyboard.press("Escape");
  front.missing = null;
});

test("without a connection the last list stays with its age and nothing can be pressed", async () => {
  await stopAxe();
  await expect(pane().getByTestId("runtimes-offline")).toContainText("last updated", { timeout: 30_000 });
  await expect(line("claude-2")).toBeVisible();
  await expect(pane().getByRole("button", { name: "+ Add runtime" })).toBeDisabled();
  await line("claude-2").getByRole("button", { name: /^Actions for / }).click();
  await expect(page.getByRole("menuitem", { name: "Remove…" })).toHaveAttribute("aria-disabled", "true");
  await page.keyboard.press("Escape");
  await shot("offline");
  await startAxe();
  await expect(pane().getByTestId("runtimes-offline")).toHaveCount(0, { timeout: 60_000 });
  await expect(pane().getByRole("button", { name: "+ Add runtime" })).toBeEnabled();
});

test("a key that is not allowed: nothing changes, and the actions go off with the reason", async () => {
  front.refuse = true;
  await menu("claude-2", "Rename…");
  await pane().getByLabel("Name", { exact: true }).fill("Not mine");
  await press("Save");
  await expect(pane().getByTestId("runtimes-denied")).toBeVisible({ timeout: 30_000 });
  await press("Runtimes");
  await expect(pane().getByRole("button", { name: "+ Add runtime" })).toBeDisabled();
  await shot("denied");
  expect(one("claude-2")?.display_name).toBeUndefined();
});

test("the smallest window", async () => {
  await size(560, 480);
  await expect.poll(() => page.evaluate(() => innerWidth)).toBeLessThanOrEqual(560);
  await expect(line("claude-2").getByRole("button", { name: /^Actions for / })).toBeInViewport();
  await shot("smallest");
});
