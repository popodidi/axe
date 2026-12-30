/**
 * Settings → Nodes and the Fleet widget, end to end: the built app and a real
 * axe (server, two nodes and one that joins from the window, sign-in on) in a scratch HOME. The nodes run a stand-in CLI, so no account
 * is needed; everything between is real.
 *
 * Each action is pressed in the window and its effect read back with `axe`.
 * Then what must not work: no connection, a key the server refuses (403) and
 * a server without a route. A proxy in front of the server makes the last
 * two. A join code and a new key are nowhere but on their page.
 *
 * Pictures with AXE_RC_GALLERY_DIR. Needs a display: `xvfb-run -a`.
 */
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { execFile, execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import { connect, createServer as netServer, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { axeBinary } from "./axe-server";
import { gallery, galleryArgs } from "./gallery";

const dir = mkdtempSync(join(tmpdir(), "axe-nodes-e2e-"));
const home = join(dir, "home");
const first = join(dir, "first");
const second = join(dir, "second");
const third = join(dir, "third");
const hold = join(dir, "hold");
const trace = join(dir, "ipc.jsonl");
const LONG = "team-research-assistant-for-planning";
let port = 0;
let serving: ChildProcess | undefined;
const nodes: Record<string, ChildProcess | undefined> = {};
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

const env = (at = home) => ({ HOME: at, PATH: `${join(dir, "bin")}:/usr/bin:/bin`, TMPDIR: tmpdir(), DO_NOT_TRACK: "1" });
const server = () => `http://127.0.0.1:${port}`;
async function startAxe(what = ["server"]) {
  const fd = openSync(join(dir, "server.log"), "a");
  serving = spawn(axeBinary(), [...what, "--listen", `127.0.0.1:${port}`], { env: env(), stdio: ["ignore", fd, fd] });
  await expect.poll(async () => (await fetch(`${server()}/healthz`).catch(() => null))?.ok ?? false, { timeout: 30_000 }).toBe(true);
}
function startNode(name: string, at: string, more: Record<string, string> = {}) {
  const fd = openSync(join(dir, `${name}.log`), "a");
  nodes[name] = spawn(axeBinary(), ["node"], { env: { ...env(at), AXE_SERVER: server(), ...more }, stdio: ["ignore", fd, fd] });
}
const stop = (p: ChildProcess | undefined) =>
  new Promise<void>((done) => {
    if (!p || p.exitCode !== null || p.signalCode !== null) return done();
    p.once("exit", () => done());
    p.kill("SIGINT");
  });

function cli(...args: string[]) {
  const r = spawnSync(axeBinary(), args, { env: { ...env(), AXE_SERVER: server(), AXE_TOKEN: owner }, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`axe ${args.join(" ")}: ${r.stderr}`);
  return r.stdout;
}
type Shown = { name: string; state: string; connected: boolean; labels: string[]; bots: string[]; services: string[]; stop_services: boolean; keys: number; live_runs: number; live_bot_runs: number; stt_model: string | null; host?: string };
const all = () => JSON.parse(cli("node", "list", "--json")) as Shown[];
const ids: Record<string, string> = {};
const show = (name: string) => JSON.parse(cli("node", "show", ids[name] ?? name, "--json")) as Shown;
const bot = (name: string) => JSON.parse(cli("bot", "show", name, "--json")) as { allowed_nodes: string[]; live_run: number | null; state: string };
const soon = <T,>(read: () => T) => expect.poll(read, { timeout: 30_000 });
/** Gives `name` something to do that lasts. */
async function work(name: string) {
  writeFileSync(hold, "");
  cli("bot", "wake", name, "--now", "--note", "count the stock");
  await expect.poll(() => bot(name).live_run, { timeout: 30_000, message: cli("bot", "log", name).slice(-1500) }).not.toBeNull();
}
const rest = () => rmSync(hold, { force: true });

/** In front of the server: gives writes to nodes another key, or a route a path the server does not have. */
const front = {
  server: undefined as Server | undefined,
  url: "",
  refuse: false,
  missing: null as RegExp | null,
  open: new Set<Socket>(),
  async start() {
    this.server = createServer((req, res) => {
      const write = req.method !== "GET" && req.url!.startsWith("/api/node");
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
const shot = (name: string) => gallery(app, page, `nodes-${name}`);
const settings = () => page.getByTestId("settings");
const pane = () => page.getByTestId("nodes");
const line = (name: string) => pane().locator("li", { has: page.getByText(name, { exact: true }) });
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
  await press(`More actions for ${name}`);
  await page.getByRole("menuitem", { name: item, exact: true }).click();
}
async function openNodes() {
  await page.getByRole("button", { name: /^Profile: / }).click();
  await page.getByRole("menuitem", { name: "Settings" }).click();
  await settings().getByRole("button", { name: "Nodes", exact: true }).click();
}
const openNode = async (name: string) => {
  await line(name).locator('[data-control="node-open"]').click();
  await heading(name);
};
const copied = () => app.evaluate(({ clipboard }) => clipboard.readText());

/** How many messages to the window held `text`: a secret is in the answer that shows it, and in no other. */
const sentToWindow = (text: string) => readFileSync(trace, "utf8").split("\n").filter((l) => l.includes(text)).length;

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
  writeFileSync(join(dir, "bin/claude"), CLAUDE, { mode: 0o755 });
  for (const at of [home, first, second, third]) prepare(at);
  port = await new Promise<number>((r) => {
    const s = netServer().listen(0, "127.0.0.1", () => {
      const p = (s.address() as AddressInfo).port;
      s.close(() => r(p));
    });
  });
  // Once with a node of its own, which writes the owner's key; from then on every node is one with a name.
  await startAxe(["mono", "--auth"]);
  owner = readFileSync(join(home, ".config/axe/token"), "utf8").trim();
  await soon(() => all().length).toBe(1);
  const itself = all()[0]!.name;
  await stop(serving);
  await startAxe();
  cli("node", "rm", itself);
  weak = (JSON.parse(cli("token", "create", "--role", "roles/stats.reader", "--json")) as { secret: string }).secret;
  for (const [i, [name, at]] of ([["office", first], ["studio", second]] as const).entries()) {
    const { code } = JSON.parse(cli("node", "code", "--name", name, "--json")) as { code: string };
    execFileSync(axeBinary(), ["node", "join", server(), code, "--name", name], { env: env(at) });
    startNode(name, at);
    await soon(() => all().filter((n) => n.connected).length).toBe(i + 1);
    ids[name] = all().find((n) => !Object.values(ids).includes(n.name))!.name;
  }
  for (const [name, at] of [["harbor", "studio"], ["scout", "studio"], ["mason", "office"], [LONG, "office"]] as const) {
    const file = join(dir, "bot.json");
    writeFileSync(file, JSON.stringify({ name, agent: "claude-1", identity: "" }));
    cli("bot", "add", "--file", file, "--node", ids[at]!);
  }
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
  await Promise.all([...Object.values(nodes), serving].map(stop));
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test("the list has every node with its load; a page says what is on it", async () => {
  await openNodes();
  await expect(line("studio")).toContainText("2 bots", { timeout: 30_000 });
  await expect(line("studio").getByRole("meter").first()).toBeVisible({ timeout: 90_000 });
  await shot("list");
  await openNode("studio");
  await expect(pane()).toContainText(/Online · since .*\d{2}:\d{2}/);
  await expect(pane().getByTestId("node-load")).toBeVisible();
  await expect(pane().locator('[data-part="runtimes"]')).toContainText("Claude 2", { timeout: 30_000 });
  await shot("page");
  await part("logs");
  await expect(pane().getByTestId("node-log")).toContainText(/\w/, { timeout: 30_000 });
  await shot("logs");
  await press("studio");
  await part("runtimes");
  await pane().getByRole("button", { name: /Claude 2/ }).click();
  await expect(page.getByTestId("runtimes").getByRole("heading", { level: 2 })).toHaveText("Claude 2", { timeout: 30_000 });
  await settings().getByRole("button", { name: "Nodes", exact: true }).click();
  await openNode("studio");
});

test("labels change at once", async () => {
  await part("labels");
  await pane().getByLabel("New label").fill("gpu");
  await pane().getByLabel("New label").press("Enter");
  await soon(() => show("studio").labels).toEqual(["gpu"]);
  await pane().getByLabel("New label").fill("room=lab");
  await press("Add");
  await soon(() => show("studio").labels).toEqual(["gpu", "room=lab"]);
  await shot("labels");
  await press("Remove gpu");
  await soon(() => show("studio").labels).toEqual(["room=lab"]);
  await press("studio");
});

test("drain says what stops, undrain asks nothing", async () => {
  await work("harbor");
  cli("service", "set", "web-shop", "--owner", "bot:scout", "--command", "sleep 600");
  await soon(() => show("studio").services).toEqual(["web-shop"]);
  await expect(pane().locator('[data-part="services"]')).toContainText("web-shop", { timeout: 30_000 });
  await press("Drain");
  await expect(ask()).toContainText("What runs there now");
  await expect(ask()).toContainText("web-shop stays on");
  await ask().getByRole("checkbox", { name: "Also stop its services" }).check();
  await expect(ask()).toContainText("web-shop stops");
  await shot("drain");
  expect(show("studio").state).toBe("active");
  await confirm("Drain");
  await soon(() => show("studio")).toMatchObject({ state: "draining", stop_services: true });
  await expect(pane().getByRole("note")).toContainText("Draining", { timeout: 30_000 });
  await shot("draining");
  await press("Undrain");
  await soon(() => show("studio")).toMatchObject({ state: "active", stop_services: false });
  await expect(pane().getByRole("button", { name: "Drain", exact: true })).toBeVisible({ timeout: 30_000 });
  await part("services");
  await expect(pane().getByRole("list", { name: "Services" })).toContainText("web-shop");
  await shot("services");
  await press("studio");
});

test("moving its bots checks first, and ends a run only when told to", async () => {
  await soon(() => bot("harbor").live_run).not.toBeNull();
  await more("studio", "Move bots…");
  await pane().getByRole("combobox", { name: "Move to" }).click();
  await page.getByRole("option", { name: "office", exact: true }).click();
  await expect(pane()).toContainText(/bots? cannot move, so none does\./, { timeout: 30_000 });
  await expect(pane().getByRole("button", { name: "Move…" })).toBeDisabled();
  await shot("move");
  await pane().getByRole("checkbox", { name: "End what they are running now" }).check();
  await expect(pane().getByRole("button", { name: "Move…" })).toBeEnabled({ timeout: 30_000 });
  await press("Move…");
  await expect(ask()).toContainText(/^Move 2 bots to office\?Ends what .*harbor/);
  await shot("move-ask");
  expect(bot("harbor").allowed_nodes).toEqual([`node:${ids.studio}`]);
  await confirm("Move 2 bots");
  rest();
  await soon(() => ["harbor", "scout"].map((b) => bot(b).allowed_nodes[0])).toEqual([`node:${ids.office}`, `node:${ids.office}`]);
  await heading("studio");
});

test("speech-to-text: a download with its progress, cancelled; the model of its own is chosen", async () => {
  await part("speech");
  const list = pane().getByRole("radiogroup", { name: "Speech model on studio" });
  await expect(list.getByRole("radio").first()).toBeVisible({ timeout: 60_000 });
  await expect(pane()).toContainText("Dictation in this app");
  await shot("speech");
  const other = list.getByRole("radio").nth(1);
  const model = await other.getAttribute("value");
  await other.click();
  await soon(() => show("studio").stt_model).toBe(model);
  // The download needs the internet: it runs, or fails and says so.
  const cancel = list.getByRole("button", { name: /^Cancel downloading/ });
  await expect(cancel.or(list.getByText(/failed|error/i)).first()).toBeVisible({ timeout: 60_000 });
  await shot("speech-download");
  if (await cancel.isVisible()) {
    await cancel.click();
    await expect(cancel).toHaveCount(0, { timeout: 60_000 });
  }
  await list.getByRole("radio").first().click();
  await soon(() => show("studio").stt_model).toBeNull();
  await press("studio");
});

test("a computer joins with the shown command, and its code is nowhere else", async () => {
  await press("Nodes");
  await press("+ Add node");
  await shot("add");
  await pane().getByRole("textbox", { name: "Name" }).fill("workshop");
  await press("Make a join code");
  const command = (await pane().getByTestId("join-command").textContent())!;
  await expect(pane().getByTestId("node-waiting")).toContainText("Waiting for the computer");
  await shot("code");
  await press("Copy the command");
  expect(await copied()).toBe(command);
  expect(command).toContain(`axe node join ${front.url} `);
  const code = /[A-Z0-9]{4,}-[A-Z0-9-]{4,}|[A-Za-z0-9_-]{12,}(?=\s|$)/.exec(command.replace(/https?:\S+/, ""))![0];
  // Not in step with this process, which holds the proxy it goes through.
  await promisify(execFile)("/bin/sh", ["-c", command.replace(/^axe /, `${axeBinary()} `)], { env: env(third) });
  await expect(pane().getByTestId("node-waiting")).toHaveAttribute("data-state", "joined", { timeout: 60_000 });
  startNode("workshop", third);
  await expect(pane().getByTestId("node-waiting")).toHaveAttribute("data-state", "connected", { timeout: 60_000 });
  await shot("joined");
  ids.workshop = all().find((n) => ![ids.office, ids.studio].includes(n.name))!.name;
  expect(await page.content()).not.toContain(code);
  await press("Show workshop");
  await heading("workshop");
  expect(consoleLines.join("\n")).not.toContain(code);
  expect(sentToWindow(code)).toBe(1);
  expect(holding(join(dir, "user"), code)).toEqual([]);
});

test("the new node is drained, undrained, gets a new key that works, and is removed", async () => {
  await press("Drain");
  await expect(ask()).toContainText("Nothing runs there now.");
  await confirm("Drain");
  await soon(() => show("workshop").state).toBe("draining");
  await press("Undrain");
  await soon(() => show("workshop").state).toBe("active");

  const before = show("workshop").keys;
  await more("workshop", "Change key…");
  await shot("key");
  await press("Change key…");
  await shot("key-ask");
  await confirm("Change key");
  const key = (await pane().getByTestId("node-key").textContent())!;
  expect(key.length).toBeGreaterThan(20);
  await shot("key-new");
  expect(show("workshop").keys).toBeGreaterThan(before);
  // It signs in with it.
  await stop(nodes.workshop);
  await soon(() => show("workshop").connected).toBe(false);
  writeFileSync(join(dir, "node.token"), key, { mode: 0o600 });
  startNode("workshop", third, { AXE_TOKEN_FILE: join(dir, "node.token") });
  await soon(() => show("workshop").connected).toBe(true);
  await press("Done");
  expect(await page.content()).not.toContain(key);
  expect(consoleLines.join("\n")).not.toContain(key);
  expect(holding(join(dir, "user"), key)).toEqual([]);
  expect(sentToWindow(key)).toBe(1);

  await more("workshop", "Remove…");
  await expect(ask()).toContainText("This cannot be undone: workshop loses its access and has to join again.");
  await shot("remove");
  await confirm("Remove");
  await heading("Nodes");
  await soon(() => all().map((n) => n.name)).not.toContain(ids.workshop);
  await expect(line("workshop")).toHaveCount(0, { timeout: 30_000 });
  await stop(nodes.workshop);
});

test("a node that broke: its stuck run is fixed with a reason, and it is removed anyway", async () => {
  cli("bot", "set", "scout", "--node", ids.studio!, "--why", "test");
  await work("scout");
  nodes.studio!.kill("SIGKILL");
  await expect(line("studio")).toContainText("Offline", { timeout: 90_000 });
  await shot("offline-node");
  await openNode("studio");
  // The server waits for the node's lease to end before it lets go of its runs.
  await expect(async () => {
    if ((await ask().count()) === 0) await more("studio", "Fix stuck runs…");
    await ask().getByRole("textbox", { name: "Reason" }).fill("The computer broke");
    await ask().getByRole("button", { name: "Fix stuck runs" }).click();
    await expect(ask()).toHaveCount(0, { timeout: 4_000 });
  }).toPass({ timeout: 110_000 });
  rest();
  await soon(() => show("studio").live_bot_runs).toBe(0);
  await more("studio", "Remove…");
  await expect(ask()).toContainText("scout lives only there", { timeout: 30_000 });
  await expect(ask().getByRole("button", { name: "Remove", exact: true })).toBeDisabled();
  await ask().getByRole("checkbox", { name: "Remove it anyway" }).check();
  await expect(ask()).toContainText("scout is paused");
  await ask().getByRole("textbox", { name: "Reason" }).fill("It is gone for good");
  await shot("remove-anyway");
  await confirm("Remove anyway");
  await soon(() => all().map((n) => n.name)).toEqual([ids.office]);
  await soon(() => bot("scout").state).toBe("paused");
});

test("a server without the route: the action is gone, the others stay", async () => {
  await openNode("office");
  front.missing = /^POST \/api\/nodes\/[^/]+\/drain/;
  await press("Drain");
  await ask().getByRole("button", { name: "Drain" }).click();
  await expect(ask()).toContainText("This server is too old for that", { timeout: 30_000 });
  await ask().getByRole("button", { name: "Cancel" }).click();
  await expect(pane().getByRole("button", { name: "Drain", exact: true })).toHaveCount(0);
  await expect(pane().getByRole("button", { name: "More actions for office" })).toBeVisible();
  front.missing = null;
});

test("without a connection the last data stays with its age, and nothing is sent later", async () => {
  await part("labels");
  await stop(serving);
  await expect(pane().getByTestId("nodes-offline")).toContainText("last updated", { timeout: 30_000 });
  await expect(pane().getByLabel("New label")).toBeDisabled();
  await press("office");
  await expect(pane().locator('[data-part="bots"]')).toContainText("mason");
  await shot("offline");
  // The window's top bar says it as the card in Settings does.
  await expect(settings()).toContainText("Offline");
  await expect(page.getByRole("button", { name: /^Profile: .*, (offline|connecting)$/, includeHidden: true })).toHaveCount(1);
  await startAxe();
  await expect(pane().getByTestId("nodes-offline")).toHaveCount(0, { timeout: 60_000 });
  await expect(page.getByRole("button", { name: /^Profile: [^,]*$/, includeHidden: true })).toHaveCount(1);
  expect(show("office").labels).toEqual([]);
});

test("a key that is not allowed: nothing changes, and that action goes off with the reason", async () => {
  await part("labels");
  front.refuse = true;
  await pane().getByLabel("New label").fill("attic");
  await pane().getByLabel("New label").press("Enter");
  await expect(pane().getByTestId("nodes-denied")).toContainText("may not", { timeout: 30_000 });
  await expect(pane().getByLabel("New label")).toBeDisabled();
  await shot("denied");
  expect(show("office").labels).toEqual([]);
  front.refuse = false;
  await press("office");
});

test("the smallest window: one line of sections, and the page has the rest", async () => {
  await size(560, 480);
  await expect.poll(() => page.evaluate(() => innerWidth)).toBeLessThanOrEqual(560);
  await shot("smallest-page");
  await press("Nodes");
  await heading("Nodes");
  await expect(settings().getByRole("button", { name: "Nodes", exact: true }).first()).toBeInViewport();
  const share = await page.evaluate(() => {
    const at = (s: string) => document.querySelector(s)!.getBoundingClientRect().height;
    return at('[data-testid="nodes"]') / at('[data-testid="settings"]');
  });
  expect(share).toBeGreaterThan(0.75);
  await shot("smallest-list");
  await size(1160, 830);
});

test("Fleet opens a node and a runtime in Settings, and changes nothing itself", async () => {
  await page.keyboard.press("Escape");
  await expect(settings()).toHaveCount(0);
  await page.keyboard.press("Control+k");
  await page.getByRole("combobox").first().fill("fleet");
  await page.getByRole("option", { name: /Fleet/ }).first().click();
  const card = page.getByTestId(`fleet-node-${ids.office}`);
  await expect(card).toContainText("Online", { timeout: 30_000 });
  await shot("fleet");
  await card.click();
  await heading("office");
  await page.keyboard.press("Escape");
  await page.locator(`[data-testid^="fleet-runtime-"]`, { hasText: "claude-1" }).first().click();
  await expect(page.getByTestId("runtimes").getByRole("heading", { level: 2 })).toHaveText("Claude 1", { timeout: 30_000 });
});
