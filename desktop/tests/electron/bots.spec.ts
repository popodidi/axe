/**
 * Settings → Bots and the side panel's menu, end to end: the built app and a
 * real axe (server, its node and a second node, sign-in on) in a scratch
 * HOME. The nodes run a stand-in CLI and the server talks to a stand-in for
 * Telegram, so no account is needed; everything between is real.
 *
 * Each action is pressed in the window and its effect read back with `axe`.
 * Then what must not work: no connection, a key the server refuses (403) and
 * a server without a route. A proxy in front of the server makes the last
 * two. A Telegram token is nowhere but at its route.
 *
 * Pictures with AXE_RC_GALLERY_DIR. Needs a display: `xvfb-run -a`.
 */
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import { connect, createServer as netServer, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { axeBinary } from "./axe-server";
import { gallery, galleryArgs } from "./gallery";

const dir = mkdtempSync(join(tmpdir(), "axe-bots-e2e-"));
const home = join(dir, "home");
const second = join(dir, "second");
const hold = join(dir, "hold");
const trace = join(dir, "ipc.jsonl");
const secret = () => randomBytes(18).toString("hex");
const TOKEN = `123456789:AA${secret()}`;
const NEXT = `123456789:AB${secret()}`;
const OTHER = `987654321:AC${secret()}`;
const LONG = "team-research-assistant-for-planning";
let port = 0;
let mono: ChildProcess | undefined;
let node: ChildProcess | undefined;
let owner = "";
let weak = "";

/** A run lasts while the `hold` file is there. */
const CLAUDE = `#!/bin/sh
case "$1 $2" in
"--version "*) echo "2.1.400 (Claude Code)" ;;
"auth status") exit 0 ;;
*) while [ -e "${hold}" ]; do sleep 0.2; done; exit 0 ;;
esac
`;
const script = (path: string, text: string) => writeFileSync(path, text, { mode: 0o755 });
function prepare(at: string) {
  const runtimes = join(at, "runtimes");
  mkdirSync(join(at, ".config/axe"), { recursive: true });
  for (const name of ["claude-1", "claude-2"]) {
    mkdirSync(join(runtimes, name, "home"), { recursive: true });
    writeFileSync(join(runtimes, name, "runtime.toml"), `harness = "claude-code"\nlogin_dir = "${join(runtimes, name, "home")}"\n`);
    writeFileSync(join(runtimes, name, "state.json"), JSON.stringify({ state: "ok" }));
  }
  writeFileSync(join(at, ".config/axe/config.toml"), `workspace_root = "${join(at, "ws")}"\nlog_dir = "${join(at, "logs")}"\npoll_seconds = 1\n\n[runtimes]\ndir = "${runtimes}"\n`);
  mkdirSync(join(at, "ws"), { recursive: true });
}

/** Telegram's Bot API as far as a connect, a pairing and a poll need it. */
const telegram = {
  server: undefined as Server | undefined,
  url: "",
  webhook: "",
  updates: [] as { update_id: number }[],
  calls: [] as { token: string; method: string }[],
  async start() {
    const names: Record<string, [number, string]> = { [TOKEN]: [999, "shop_demo_bot"], [NEXT]: [999, "shop_demo_bot"], [OTHER]: [998, "other_demo_bot"] };
    this.server = createServer((req, res) => {
      let body = "";
      req.on("data", (d) => (body += d));
      req.on("end", async () => {
        const [, token = "", method = ""] = /^\/bot(.+)\/(\w+)/.exec(req.url ?? "") ?? [];
        const p = (body ? JSON.parse(body) : {}) as { offset?: number; chat_id?: number };
        const say = (status: number, v: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(v));
        this.calls.push({ token, method });
        const me = names[token];
        if (!me) return say(401, { ok: false, error_code: 401, description: "Unauthorized" });
        if (method === "getUpdates") {
          this.updates = this.updates.filter((u) => p.offset === undefined || u.update_id >= p.offset);
          if (this.updates.length === 0) await new Promise((r) => setTimeout(r, 200));
          return say(200, { ok: true, result: token === OTHER ? [] : this.updates });
        }
        if (method === "deleteWebhook") this.webhook = "";
        const result = {
          getMe: { id: me[0], is_bot: true, first_name: "Demo", username: me[1], can_join_groups: false },
          getWebhookInfo: { url: this.webhook, pending_update_count: 0 },
          sendMessage: { message_id: this.calls.length, date: 0, chat: { id: p.chat_id, type: "private" }, text: "" },
        }[method];
        say(200, { ok: true, result: result ?? true });
      });
    });
    await new Promise<void>((r) => this.server!.listen(0, "127.0.0.1", r));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  },
  /** The owner opens a pairing link on the phone. */
  starts(link: string) {
    const code = new URL(link).searchParams.get("start");
    const from = { id: 111, is_bot: false, first_name: "Alex", username: "alex" };
    const id = this.calls.length;
    this.updates.push({ update_id: id, message: { message_id: id, date: Math.floor(Date.now() / 1000), from, chat: { id: 111, type: "private" }, text: `/start ${code}` } } as { update_id: number });
  },
};

const env = (at = home) => ({ HOME: at, PATH: `${join(dir, "bin")}:/usr/bin:/bin`, TMPDIR: tmpdir(), DO_NOT_TRACK: "1", AXE_TELEGRAM_API_BASE: telegram.url });
const server = () => `http://127.0.0.1:${port}`;
async function startAxe() {
  const fd = openSync(join(dir, "mono.log"), "a");
  mono = spawn(axeBinary(), ["mono", "--listen", `127.0.0.1:${port}`, "--auth"], { env: env(), stdio: ["ignore", fd, fd] });
  await expect.poll(async () => (await fetch(`${server()}/healthz`).catch(() => null))?.ok ?? false, { timeout: 30_000 }).toBe(true);
}
const stop = (p: ChildProcess | undefined) =>
  new Promise<void>((done) => {
    if (!p || p.exitCode !== null) return done();
    p.once("exit", () => done());
    p.kill("SIGINT");
  });

function cli(...args: string[]) {
  const r = spawnSync(axeBinary(), args, { env: { ...env(), AXE_SERVER: server(), AXE_TOKEN: owner }, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`axe ${args.join(" ")}: ${r.stderr}`);
  return r.stdout;
}
type Shown = { state: string; agent: string; backup?: string; identity: string; conduct: string; labels?: string[]; repos?: string[]; allowed_nodes?: string[]; nudge_after_seconds?: number; live_run: number | null; archived?: boolean };
const show = (bot: string) => JSON.parse(cli("bot", "show", bot, "--json")) as Shown;
const names = () => (JSON.parse(cli("bot", "list", "--json")) as { name: string }[]).map((b) => b.name);
const channel = () => cli("bot", "channel", "telegram", "status", "harbor");
const soon = <T,>(read: () => T) => expect.poll(read, { timeout: 30_000 });
/** Gives `bot` something to do that lasts, `when` (`--now`, or `--in` a while). */
async function work(bot: string, ...when: string[]) {
  writeFileSync(hold, "");
  cli("bot", "wake", bot, ...(when.length ? when : ["--now"]), "--note", "count the stock");
  await expect.poll(() => show(bot).live_run, { timeout: 30_000, message: cli("bot", "log", bot).slice(-1500) }).not.toBeNull();
}
const rest = () => rmSync(hold, { force: true });

/** In front of the server: gives writes to bots another key, or a route a path the server does not have. */
const front = {
  server: undefined as Server | undefined,
  url: "",
  refuse: false,
  missing: null as RegExp | null,
  open: new Set<Socket>(),
  async start() {
    this.server = createServer((req, res) => {
      const write = req.method !== "GET" && req.url!.startsWith("/api/bots");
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
const size = (width: number, height: number) => app.evaluate(({ BrowserWindow }, s) => BrowserWindow.getAllWindows()[0]!.setContentBounds({ x: 0, y: 0, ...s }), { width, height });
const shot = (name: string) => gallery(app, page, `bots-${name}`);
const pane = () => page.getByTestId("bots");
const line = (name: string) => pane().locator(`li[data-bot="${name}"]`);
const press = (name: string | RegExp) => pane().getByRole("button", { name, exact: typeof name === "string" }).click();
const part = (name: string) => pane().locator(`[data-part="${name}"]`).click();
const heading = (name: string) => expect(pane().getByRole("heading", { level: 2 })).toHaveText(name, { timeout: 30_000 });
const ask = () => page.getByRole("alertdialog");
const confirm = async (name: string) => {
  await expect(ask().getByRole("button", { name, exact: true })).toBeEnabled({ timeout: 30_000 });
  await ask().getByRole("button", { name, exact: true }).click();
  await expect(ask()).toHaveCount(0, { timeout: 30_000 });
};
async function more(name: string, item: string) {
  await press(new RegExp(`^(More a|A)ctions for ${name}$`));
  await page.getByRole("menuitem", { name: item, exact: true }).click();
}
async function openBots() {
  await page.getByRole("button", { name: /^Profile: / }).click();
  await page.getByRole("menuitem", { name: "Settings" }).click();
  await page.getByTestId("settings").getByRole("button", { name: "Bots", exact: true }).click();
}
const openBot = async (name: string) => {
  await line(name).locator('[data-control="bot-open"]').click();
  await heading(name);
};

/** Files under `at` that hold `text`. */
function holding(at: string, text: string): string[] {
  if (!existsSync(at)) return [];
  return readdirSync(at).flatMap((n) => {
    const p = join(at, n);
    const st = statSync(p, { throwIfNoEntry: false });
    if (!st) return [];
    return st.isDirectory() ? holding(p, text) : st.isFile() && readFileSync(p).includes(text) ? [p] : [];
  });
}

test.describe.configure({ mode: "serial" });

test.beforeAll(async () => {
  mkdirSync(join(dir, "bin"));
  script(join(dir, "bin/claude"), CLAUDE);
  prepare(home);
  prepare(second);
  port = await new Promise<number>((r) => {
    const s = netServer().listen(0, "127.0.0.1", () => {
      const p = (s.address() as AddressInfo).port;
      s.close(() => r(p));
    });
  });
  await telegram.start();
  await startAxe();
  owner = readFileSync(join(home, ".config/axe/token"), "utf8").trim();
  weak = (JSON.parse(cli("token", "create", "--role", "roles/stats.reader", "--json")) as { secret: string }).secret;
  await soon(() => cli("runtimes", "list", "--json")).toContain('"claude-2"');
  for (const name of ["harbor", "scout", "mason", LONG]) {
    const file = join(dir, "bot.json");
    writeFileSync(file, JSON.stringify({ name, agent: "claude-1", identity: name === "harbor" ? "Runs the web shop." : "" }));
    cli("bot", "add", "--file", file);
  }
  const { code } = JSON.parse(cli("node", "code", "--name", "studio", "--json")) as { code: string };
  execFileSync(axeBinary(), ["node", "join", server(), code, "--name", "studio"], { env: env(second) });
  node = spawn(axeBinary(), ["node"], { env: { ...env(second), AXE_SERVER: server() }, stdio: "ignore" });
  await soon(() => (JSON.parse(cli("node", "list", "--json")) as { name: string; connected: boolean }[]).filter((n) => n.connected).length).toBe(2);
  await front.start();
  app = await electron.launch({
    args: [resolve(import.meta.dirname, "../.."), ...(process.platform === "linux" ? ["--no-sandbox", "--disable-lcd-text"] : []), ...galleryArgs],
    env: {
      PATH: "/usr/bin:/bin",
      HOME: join(dir, "desktop-home"),
      DISPLAY: process.env.DISPLAY ?? "",
      XAUTHORITY: process.env.XAUTHORITY ?? "",
      AXE_DESKTOP_BASIC_KEYSTORE: "1",
      AXE_DESKTOP_IPC_TRACE: trace,
      AXE_DESKTOP_USER_DATA: join(dir, "user"),
      AXE_SERVER: front.url,
      AXE_TOKEN: owner,
      DO_NOT_TRACK: "1",
    },
  });
  page = await app.firstWindow();
  page.setDefaultTimeout(15_000);
  page.on("console", (m) => consoleLines.push(m.text()));
  await size(1160, 830);
  await expect(page.locator("[data-form]").first()).toBeVisible({ timeout: 30_000 });
});

test.afterAll(async () => {
  await app?.close().catch(() => {});
  front.stop();
  rest();
  await Promise.all([stop(node), stop(mono)]);
  telegram.server?.close();
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test("the list says what each does now, and stop, pause and resume work from a bot's page", async () => {
  await work("harbor");
  await openBots();
  await expect(line("harbor")).toContainText("Working in the background", { timeout: 30_000 });
  await expect(line("scout")).toContainText("Idle");
  await shot("list");
  await openBot("harbor");
  await shot("page");
  await press("Stop run");
  await expect(ask()).toContainText("Ends its background run");
  await shot("stop");
  await confirm("Stop run");
  rest();
  await soon(() => show("harbor").live_run).toBeNull();
  expect(show("harbor").state).toBe("active");

  // Long after its wake was made: the run's start alone has to reach the window.
  await work("harbor", "--in", "3s");
  await expect(pane().getByRole("button", { name: "Stop run" })).toBeVisible({ timeout: 30_000 });
  await press("Pause");
  await expect(ask()).toContainText("Ends its background run");
  await confirm("Pause harbor");
  await soon(() => show("harbor").state).toBe("paused");
  await soon(() => show("harbor").live_run).toBeNull();
  rest();
  await press("Resume");
  await soon(() => show("harbor").state).toBe("active");
});

test("runtime, backup, labels, repos and the reminder", async () => {
  await part("runtime");
  await pane().getByRole("radio", { name: /Claude 2/ }).check();
  await shot("runtime");
  await press("Change runtime");
  await soon(() => show("harbor").agent).toBe("claude-2");
  await heading("harbor");
  await part("backup");
  await pane().getByRole("radio", { name: /Claude 1/ }).check();
  await press("Change backup");
  await soon(() => show("harbor").backup).toBe("claude-1");
  await heading("harbor");
  await part("labels");
  await pane().getByLabel("New label").fill("shop");
  await pane().getByLabel("New label").press("Enter");
  await soon(() => show("harbor").labels).toEqual(["shop"]);
  await press("Remove shop");
  await soon(() => show("harbor").labels ?? []).toEqual([]);
  await press("harbor");
  await part("repos");
  await pane().getByLabel("New repo").fill("web-shop");
  await pane().getByLabel("New repo").press("Enter");
  await soon(() => show("harbor").repos).toEqual(["web-shop"]);
  // No node has it, so its runs would fail.
  await press("Remove web-shop");
  await soon(() => show("harbor").repos ?? []).toEqual([]);
  await press("harbor");
  await pane().getByRole("combobox", { name: "Remind it in a long run" }).click();
  await page.getByRole("option", { name: "Reminder after 20 min" }).click();
  await soon(() => show("harbor").nudge_after_seconds).toBe(1200);
});

test("identity is saved, and a text the bot changed meanwhile is never overwritten", async () => {
  await part("identity");
  const text = pane().getByRole("textbox", { name: "Identity" });
  await text.fill("Runs the web shop and the stall.");
  await press("Save");
  await soon(() => show("harbor").identity.trim()).toBe("Runs the web shop and the stall.");
  await heading("harbor");
  await part("identity");
  await expect(text).toHaveValue(/^Runs the web shop and the stall\.\s*$/);
  await text.fill("Mine.");
  writeFileSync(join(dir, "identity.md"), "Written by the bot.");
  cli("bot", "set", "harbor", "--identity-file", join(dir, "identity.md"), "--why", "test");
  await expect(pane().getByTestId("bot-text-changed")).toContainText("Written by the bot.", { timeout: 30_000 });
  await expect(pane().getByRole("button", { name: "Save" })).toBeDisabled();
  await shot("changed");
  expect(show("harbor").identity.trim()).toBe("Written by the bot.");
  await press("Keep mine");
  await press("Save");
  await soon(() => show("harbor").identity.trim()).toBe("Mine.");
  await heading("harbor");
  await part("conduct");
  await pane().getByRole("textbox", { name: "Conduct" }).fill("Asks before a refund.");
  await press("Save");
  await soon(() => show("harbor").conduct.trim()).toBe("Asks before a refund.");
  await heading("harbor");
});

test("nodes: another one at once, a move after saying what ends", async () => {
  await part("nodes");
  const before = show("harbor").allowed_nodes!;
  await pane().getByRole("checkbox", { name: "May also work on studio" }).check();
  await press("Save");
  await soon(() => show("harbor").allowed_nodes).toEqual([...before, "node:studio"]);
  await heading("harbor");
  await part("nodes");
  await expect(pane().getByRole("checkbox", { name: "May also work on studio" })).toBeChecked({ timeout: 30_000 });
  await pane().getByRole("checkbox", { name: "May also work on studio" }).uncheck();
  await press("Move…");
  await confirm("Take it off");
  await soon(() => show("harbor").allowed_nodes).toEqual(before);
  await heading("harbor");
  await work("harbor");
  await part("nodes");
  await expect(pane().getByRole("checkbox", { name: "May also work on studio" })).not.toBeChecked({ timeout: 30_000 });
  await pane().getByRole("radio", { name: "Lives on studio" }).check();
  await press("Move…");
  await expect(ask()).toContainText("harbor starts over on studio with a fresh session, which cannot be undone");
  await expect(ask()).toContainText("Ends its background run");
  await shot("move");
  await confirm("Move");
  rest();
  await soon(() => show("harbor").allowed_nodes).toEqual(["node:studio"]);
  await heading("harbor");
});

test("Telegram: connect, pair, options, replace, turn off and disconnect against a stand-in", async () => {
  await part("telegram");
  telegram.webhook = "https://example.com/hook";
  await pane().getByLabel("Bot token", { exact: true }).fill(TOKEN);
  await shot("token");
  await press("Connect");
  await expect(pane()).toContainText("Something else receives this Telegram bot's messages now.", { timeout: 30_000 });
  await press("Take over");
  await expect(pane().getByText("Pair your phone")).toBeVisible({ timeout: 30_000 });
  expect(telegram.webhook).toBe("");
  await shot("pairing");
  expect(channel()).toMatch(/pairing/);
  await press("Copy link");
  const link = await app.evaluate(({ clipboard }) => clipboard.readText());
  expect(link).toMatch(/^https:\/\/t\.me\/shop_demo_bot\?start=/);
  telegram.starts(link);
  await expect(pane().getByRole("switch", { name: /Activity line/ })).toBeVisible({ timeout: 30_000 });
  expect(channel()).toMatch(/active/);
  await shot("telegram");
  await pane().getByRole("switch", { name: /Alerts/ }).click();
  await soon(() => channel()).toMatch(/ops/i);
  await pane().getByRole("switch", { name: /Activity line/ }).click();

  await press("Replace…");
  await pane().getByLabel("New bot token", { exact: true }).fill(NEXT);
  await press("Replace token");
  await soon(() => telegram.calls.some((c) => c.token === NEXT && c.method === "getUpdates")).toBe(true);
  await press("Replace…");
  await pane().getByLabel("New bot token", { exact: true }).fill(OTHER);
  await press("Replace token");
  await press("Switch to it");
  await expect(pane()).toContainText("@other_demo_bot", { timeout: 30_000 });
  expect(channel()).toContain("other_demo_bot");
  await press("Turn off…");
  await confirm("Turn off");
  await soon(() => channel()).toMatch(/disabled/);
  await press("Turn on");
  await soon(() => channel()).not.toMatch(/disabled/);
  await press("Disconnect…");
  await confirm("Disconnect");
  await expect(pane().getByLabel("Bot token", { exact: true })).toBeVisible({ timeout: 30_000 });
  expect(channel()).not.toContain("other_demo_bot");
  // Nowhere: the server seals it, and the app has no copy in its files, its IPC trace, its console or its page.
  for (const t of [TOKEN, NEXT, OTHER]) {
    expect(holding(dir, t)).toEqual([]);
    expect(consoleLines.join("\n")).not.toContain(t);
    expect(await page.content()).not.toContain(t);
  }
  await page.getByTestId("settings").getByRole("button", { name: "Connection", exact: true }).click();
  await page.getByTestId("settings").getByRole("button", { name: "Reset…" }).click();
  await confirm("Reset owner");
  await page.getByTestId("settings").getByRole("button", { name: "Bots", exact: true }).click();
});

test("reset, rename, archive with its open work handed over, and back", async () => {
  await heading("Bots");
  await openBot("harbor");
  await more("harbor", "Reset session…");
  await expect(ask()).toContainText("This cannot be undone.");
  await confirm("Reset session");
  await soon(() => cli("bot", "log", "harbor")).toMatch(/reset/);
  await more("harbor", "Rename…");
  await page.getByRole("dialog", { name: /Rename/ }).getByRole("textbox").fill("front-desk");
  await page.getByRole("dialog", { name: /Rename/ }).getByRole("button", { name: /^Rename/ }).click();
  await heading("front-desk");
  expect(names()).toContain("front-desk");
  const id = /\d+/.exec(cli("task", "add", "--title", "Count the stock", "--owner", "bot:front-desk", "--state", "blocked"))![0];
  await more("front-desk", "Archive…");
  await expect(ask()).toContainText(`It owns 1 open task (#${id})`, { timeout: 30_000 });
  await ask().getByRole("combobox", { name: "Give its open work to" }).click();
  await page.getByRole("option", { name: "mason", exact: true }).click();
  await shot("archive");
  await confirm("Give to mason and archive");
  await heading("Bots");
  expect(names()).not.toContain("front-desk");
  expect(cli("task", "show", id)).toContain("bot:mason");
  await expect(line("front-desk")).toHaveCount(0);
  await press(/^Archived/);
  await shot("archived");
  await press("Bring back front-desk");
  await soon(names).toContain("front-desk");
  await press("Bots");
});

test("New bot is made on its page and its chat opens; the side panel's menu leads back", async () => {
  await press("+ New bot");
  await pane().getByRole("textbox", { name: "Name" }).fill("mason");
  await pane().getByRole("textbox", { name: "What is it for?" }).fill("Answers school emails.");
  await press("Create bot");
  await expect(pane().getByRole("alert")).toContainText("taken", { timeout: 30_000 });
  await pane().getByRole("textbox", { name: "Name" }).fill("juno");
  await shot("new");
  await press("Create bot");
  await expect(page.getByRole("button", { name: "Switch chat (current: juno)" })).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId("settings")).toHaveCount(0);
  expect(show("juno").identity).toContain("Answers school emails.");

  await page.keyboard.press("Control+Shift+B");
  const rail = page.getByTestId("chat-rail");
  await expect(rail.getByText("Bots", { exact: true })).toBeVisible();
  await rail.getByTitle("scout", { exact: true }).hover();
  await shot("panel");
  await rail.getByRole("button", { name: "Actions for scout" }).click();
  await shot("panel-menu");
  await page.getByRole("menuitem", { name: "Pause…" }).click();
  await confirm("Pause scout");
  await soon(() => show("scout").state).toBe("paused");
  await expect(rail.locator("[data-has-menu]", { has: page.getByTitle("scout", { exact: true }) })).toContainText("Paused", { timeout: 30_000 });
  await rail.getByTitle("scout", { exact: true }).hover();
  await rail.getByRole("button", { name: "Actions for scout" }).click();
  await page.getByRole("menuitem", { name: "Resume" }).click();
  await soon(() => show("scout").state).toBe("active");
  await rail.getByTitle("scout", { exact: true }).hover();
  await rail.getByRole("button", { name: "Actions for scout" }).click();
  await page.getByRole("menuitem", { name: "Settings" }).click();
  await heading("scout");
});

test("a server without the route: the action is gone, the others stay", async () => {
  front.missing = /^POST \/api\/bots\/[^/]+\/reset/;
  await more("scout", "Reset session…");
  await ask().getByRole("button", { name: "Reset session" }).click();
  await expect(ask()).toContainText("This server is too old for that", { timeout: 30_000 });
  await ask().getByRole("button", { name: "Cancel" }).click();
  await press("More actions for scout");
  await expect(page.getByRole("menuitem", { name: "Rename…" })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "Reset session…" })).toHaveCount(0);
  await page.keyboard.press("Escape");
  front.missing = null;
});

test("without a connection the last data stays with its age, and nothing is sent later", async () => {
  await stop(mono);
  await expect(pane().getByTestId("bots-offline")).toContainText("last updated", { timeout: 30_000 });
  await expect(pane().getByRole("button", { name: "Pause", exact: true })).toBeDisabled();
  await shot("offline");
  await press("Bots");
  await expect(line("mason")).toBeVisible();
  // The profile's card does not claim a server that is away.
  await expect(page.getByTestId("settings")).toContainText("Offline");
  await startAxe();
  await expect(pane().getByTestId("bots-offline")).toHaveCount(0, { timeout: 60_000 });
  await openBot("scout");
  await expect(pane().getByRole("button", { name: "Pause", exact: true })).toBeEnabled({ timeout: 30_000 });
  expect(show("scout").state).toBe("active");
});

test("a key that is not allowed: nothing changes, and that action goes off with the reason", async () => {
  front.refuse = true;
  await press("Pause");
  await expect(ask().getByRole("button", { name: "Pause scout" })).toBeEnabled({ timeout: 30_000 });
  await ask().getByRole("button", { name: "Pause scout" }).click();
  await expect(ask()).toContainText("The key this app signed in with may not pause bots.", { timeout: 30_000 });
  await ask().getByRole("button", { name: "Cancel" }).click();
  await expect(pane().getByTestId("bots-denied")).toContainText("may not pause bots");
  await expect(pane().getByRole("button", { name: "Pause", exact: true })).toBeDisabled();
  await shot("denied");
  expect(show("scout").state).toBe("active");
  front.refuse = false;
});

test("the smallest window, with a long name", async () => {
  await size(560, 480);
  await expect.poll(() => page.evaluate(() => innerWidth)).toBeLessThanOrEqual(560);
  await press("Bots");
  await shot("smallest-list");
  await openBot(LONG);
  await expect(pane().getByRole("button", { name: `More actions for ${LONG}` })).toBeInViewport();
  await shot("smallest-page");
});
