/**
 * Settings → Routing, end to end: the built app and a real axe (server, two
 * nodes, sign-in on) in a scratch HOME. The nodes run a stand-in CLI, so no
 * account is needed; everything between is real.
 *
 * Each action is pressed in the window and its effect read back with `axe`.
 * For rules that overlap, the first line of the tab that fits a task is what
 * the server picks. Then what must not work: no connection, a key the server
 * refuses (403) and a server without a route. A proxy in front of the server
 * makes the last two. One test shows the whole of it: the four tabs of the
 * bots' work and the side panel.
 *
 * Pictures with AXE_RC_GALLERY_DIR. Needs a display: `xvfb-run -a`.
 */
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import { connect, createServer as netServer, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { axeBinary } from "./axe-server";
import { gallery, galleryArgs } from "./gallery";

const dir = mkdtempSync(join(tmpdir(), "axe-routing-e2e-"));
const home = join(dir, "home");
const first = join(dir, "first");
const second = join(dir, "second");
const LONG = "team-research-assistant-for-planning";
let port = 0;
let serving: ChildProcess | undefined;
const nodes: Record<string, ChildProcess | undefined> = {};
let owner = "";
let weak = "";

const CLAUDE = `#!/bin/sh
case "$1 $2" in
"--version "*) echo "2.1.400 (Claude Code)" ;;
*) exit 0 ;;
esac
`;
function prepare(at: string, names: readonly string[]) {
  const runtimes = join(at, "runtimes");
  mkdirSync(join(at, ".config/axe"), { recursive: true });
  for (const name of names) {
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
type Shown = { name: string; connected: boolean };
const all = () => JSON.parse(cli("node", "list", "--json")) as Shown[];
const ids: Record<string, string> = {};
type Rule = { id: number; match: Record<string, string>; use: { node?: string; harness: string; model?: string; effort?: string }[]; priority: number };
const rules = () => JSON.parse(cli("rule", "list", "--json")) as Rule[];
/** The rules without the bots' own choices, as `match -> runtimes`. */
const listed = () =>
  rules()
    .filter((r) => !(r.match.bot && Object.keys(r.match).length === 1))
    .map((r) => `${Object.entries(r.match).map(([k, v]) => `${k}=${v}`).join(" ") || "*"} -> ${r.use.map((u) => u.harness).join(", ")}`);
type Why = { chosen: string | null; tuples: { tuple: string; runtime: string; chosen: boolean }[]; layers: { rule: { id: number } | null } };
const explain = (...of: string[]) => JSON.parse(cli("rule", "explain", ...of, "--json")) as Why;
/** A bot's own choice: `axe bot show` names its most exact rule's, here the one for Telegram. */
const own = (name: string) => rules().find((r) => r.match.bot === name && Object.keys(r.match).length === 1)?.use.map((u) => u.harness);
const soon = <T,>(read: () => T) => expect.poll(read, { timeout: 30_000 });

/** In front of the server: gives writes of rules another key, or a route a path the server does not have. */
const front = {
  server: undefined as Server | undefined,
  url: "",
  refuse: false,
  missing: null as RegExp | null,
  open: new Set<Socket>(),
  async start() {
    this.server = createServer((req, res) => {
      const write = req.method !== "GET" && req.url!.startsWith("/api/rule");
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
const size = (width: number, height: number) => app.evaluate(({ BrowserWindow }, s) => BrowserWindow.getAllWindows()[0]!.setContentBounds({ x: 0, y: 0, ...s }), { width, height });
const shot = (name: string) => gallery(app, page, `routing-${name}`);
const settings = () => page.getByTestId("settings");
const pane = () => page.getByTestId("routing");
const press = (name: string | RegExp) => pane().getByRole("button", { name, exact: typeof name === "string" }).click();
const heading = (name: string) => expect(pane().getByRole("heading", { level: 2 })).toHaveText(name, { timeout: 30_000 });
const ask = () => page.getByRole("alertdialog");
const tidy = (texts: string[]) => texts.map((t) => t.replace(/\s+/g, " ").trim());
const lines = async () => tidy(await pane().getByTestId("routing-tasks").locator("li").allTextContents());
async function pick(box: string, option: string | RegExp) {
  await pane().getByRole("combobox", { name: box }).click();
  await page.getByRole("option", { name: option }).click();
}
async function menu(words: string, item: string) {
  await press(`Actions for the rule for ${words}`);
  await page.getByRole("menuitem", { name: item, exact: true }).click();
}
/** Adds a rule in the window. */
async function add(kind: string | null, value: [string, string] | null, ...runtimes: string[]) {
  await press("+ Add rule");
  if (kind) await pick("What the rule is for", kind);
  if (value && /Label|Repo/.test(value[0])) await pane().getByRole("textbox", { name: value[0] }).fill(value[1]);
  else if (value) await pick(value[0], value[1]);
  for (const [i, r] of runtimes.entries()) await pick(i === 0 ? "Choose a runtime" : "Add a fallback", new RegExp(`^${r}\\b`));
}
const open = (name: string) => settings().getByRole("button", { name, exact: true }).click();
async function openRouting() {
  await page.getByRole("button", { name: /^Profile: / }).click();
  await page.getByRole("menuitem", { name: "Settings" }).click();
  await open("Routing");
}

test.describe.configure({ mode: "serial" });

test.beforeAll(async () => {
  mkdirSync(join(dir, "bin"));
  writeFileSync(join(dir, "bin/claude"), CLAUDE, { mode: 0o755 });
  prepare(home, ["claude-1"]);
  prepare(first, ["claude-1", "claude-2", "claude-3"]);
  prepare(second, ["claude-1", "claude-2"]);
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
  for (const [name, at] of [["harbor", "office"], ["scout", "studio"], ["atlas", "office"], [LONG, "office"], ["mason", "studio"]] as const) {
    const file = join(dir, "bot.json");
    writeFileSync(file, JSON.stringify({ name, agent: "claude-1", identity: "" }));
    cli("bot", "add", "--file", file, "--node", ids[at]!);
  }
  writeFileSync(join(dir, "goal.json"), JSON.stringify({ name: "spring", intent: "Ready for spring", bots: ["harbor"] }));
  cli("goal", "add", "--file", join(dir, "goal.json"), "--owner", "bot:harbor");
  await front.start();
  app = await electron.launch({
    args: [resolve(import.meta.dirname, "../.."), ...(process.platform === "linux" ? ["--no-sandbox", "--disable-lcd-text"] : []), ...galleryArgs],
    env: {
      PATH: "/usr/bin:/bin",
      HOME: join(dir, "desktop-home"),
      DISPLAY: process.env.DISPLAY ?? "",
      XAUTHORITY: process.env.XAUTHORITY ?? "",
      AXE_DESKTOP_BASIC_KEYSTORE: "1",
      AXE_DESKTOP_USER_DATA: join(dir, "user"),
      AXE_SERVER: front.url,
      AXE_TOKEN: owner,
      DO_NOT_TRACK: "1",
    },
  });
  page = await app.firstWindow();
  page.setDefaultTimeout(15_000);
  await size(1160, 830);
  await expect(page.locator("[data-form]").first()).toBeVisible({ timeout: 30_000 });
});

test.afterAll(async () => {
  await app?.close().catch(() => {});
  front.stop();
  await Promise.all([...Object.values(nodes), serving].map(stop));
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test("without a rule it says what the server does; the one for everything else is set", async () => {
  await openRouting();
  await expect.poll(lines, { timeout: 30_000 }).toEqual(["Everything else any Claude then what its bot runs on"]);
  expect(listed()).toEqual([]);
  await press("Actions for everything else");
  await page.getByRole("menuitem", { name: "Change…" }).click();
  await heading("Everything else");
  await pick("Choose a runtime", /^Claude 1\b/);
  await pick("Add a fallback", /^Claude 2\b/);
  await press("Add rule");
  await soon(listed).toEqual(["* -> claude-1, claude-2"]);
  await expect.poll(lines).toEqual(["Everything else Claude 1 then Claude 2"]);
});

test("a rule of each kind is added, with its fallbacks in the order chosen", async () => {
  await add(null, ["Label", "writing"], "Claude 1", "Claude 2");
  await pane().getByRole("button", { name: "Move Claude 2 up" }).click();
  await shot("add");
  await press("Add rule");
  await soon(listed).toEqual(["label=writing -> claude-2, claude-1", "* -> claude-1, claude-2"]);
  await heading("Routing");
  await add("Tasks on a repo", ["Repo", "shop"], "Claude 2");
  await expect(pane()).toContainText("It goes before Label writing");
  await press("Add rule");
  await soon(() => listed()[0]).toBe("repo=shop -> claude-2");
  await heading("Routing");
  await add("Tasks of a goal", ["Goal", "spring"], "Claude 1");
  await press("Add rule");
  await soon(() => listed()[0]).toBe("goal=spring -> claude-1");
  await heading("Routing");
  await add("A kind of work", ["Kind", "Production bug"], "Claude 2");
  await press("Add rule");
  await soon(() => listed()[0]).toBe("workload=prod-bug -> claude-2");
  await heading("Routing");
  // Only one node has Claude 3: the bots of the other are named before it is sent.
  await add(null, ["Label", "photos"], "Claude 3");
  await expect(pane()).toContainText(/None of these is on the nodes of (mason and scout|scout and mason)\. Such a task of those bots would stop and come to you\./);
  await shot("warning");
  // For one bot, what its nodes lack is not offered.
  await pick("What the rule is for", "Tasks of a bot");
  await pick("Bot", "scout");
  await expect(pane()).toContainText("Not on a node of this bot");
  await expect(pane().getByRole("button", { name: "Add rule" })).toBeDisabled();
  await press("Take Claude 3 out");
  await pane().getByRole("combobox", { name: "Choose a runtime" }).click();
  await expect(page.getByRole("option", { name: /^Claude/ })).toHaveCount(2);
  await page.getByRole("option", { name: /^Claude 1\b/ }).click();
  await expect(pane()).not.toContainText("None of these");
  await press("Add rule");
  await soon(() => listed()[0]).toBe("owner=bot:scout -> claude-1");
  await heading("Routing");
});

test("a rule is changed: the new list takes the place of the old one", async () => {
  await menu("Label writing", "Change…");
  await pane().getByRole("button", { name: "Take Claude 1 out" }).click();
  await shot("change");
  await press("Change rule");
  await heading("Routing");
  await soon(() => listed().filter((r) => r.startsWith("label=writing"))).toEqual(["label=writing -> claude-2"]);
});

test("what the tab shows first for a task is what the server picks, also where rules overlap", async () => {
  cli("rule", "add", "--match", "label=writing", "--match", "repo=shop", "--use", "claude-1");
  cli("rule", "add", "--match", "label=deep", "--use", "claude-2:opus:high", "--priority", "5");
  cli("rule", "add", "--match", "label=deep", "--use", "claude-1");
  const task = (...more: string[]) => Number(/\d+/.exec(cli("task", "add", "--title", `Check ${more.join(" ")}`, "--state", "blocked", ...more))![0]);
  const [mine, scout] = [["--owner", "bot:harbor"], ["--owner", "bot:scout"]];
  cli("repo", "set", "shop", "https://example.com/shop.git");
  const tasks: [number, Record<string, string[]>][] = [
    [task(...mine), { owner: ["harbor"] }],
    [task(...mine, "--label", "writing"), { owner: ["harbor"], label: ["writing"] }],
    [task(...mine, "--label", "writing,deep"), { owner: ["harbor"], label: ["writing", "deep"] }],
    [task(...mine, "--label", "writing", "--repo", "shop"), { owner: ["harbor"], label: ["writing"], repo: ["shop"] }],
    [task(...scout, "--label", "writing"), { owner: ["scout"], label: ["writing"] }],
    [task(...scout, "--label", "deep", "--workload", "prod-bug"), { owner: ["scout"], label: ["deep"], workload: ["Production bug"] }],
    [task(...mine, "--goal", "spring", "--label", "writing", "--workload", "prod-bug"), { owner: ["harbor"], label: ["writing"], goal: ["spring"], workload: ["Production bug"] }],
    [task(...scout), { owner: ["scout"] }],
    [task(...mine, "--repo", "shop"), { owner: ["harbor"], repo: ["shop"] }],
    [task(...mine, "--goal", "spring"), { owner: ["harbor"], goal: ["spring"] }],
  ];
  await expect.poll(lines, { timeout: 30_000 }).toHaveLength(9);
  await shot("overlaps");
  // Each line as a reader takes it: its words, and what it picks.
  const read = await pane()
    .getByTestId("routing-tasks")
    .locator("li")
    .evaluateAll((all) =>
      all.map((l) => {
        const [words, ...values] = [l.querySelector("span > span")!, ...l.querySelectorAll("[title]")];
        return { id: Number((l as HTMLElement).dataset.rule), words: words.textContent!.replace(/\s+/g, " ").trim(), values: values.map((v) => v.textContent), first: l.querySelector("[data-testid=rule-uses]")!.textContent!.trim().split(/ then| opus/)[0]!.trim() };
      }),
    );
  const KEY: Record<string, string> = { Label: "label", Repo: "repo", Goal: "goal", Kind: "workload", "Tasks of": "owner" };
  const fits = (words: string, is: Record<string, string[]>) =>
    words === "Everything else" || [...words.matchAll(/(Label|Repo|Goal|Kind|Tasks of) (.+?)(?= (?:Label|Repo|Goal|Kind|Tasks of) |$)/g)].every(([, k, v]) => (is[KEY[k!]!] ?? []).includes(v!));
  const picked = new Set<number>();
  for (const [id, is] of tasks) {
    const line = read.find((l) => fits(l.words, is))!;
    const why = explain("--task", String(id));
    expect(line.id, `task ${id}: ${JSON.stringify(is)}`).toBe(why.layers.rule!.id);
    expect(`Claude ${why.chosen!.split("-").at(-1)}`, line.words).toBe(why.tuples[0]!.chosen ? line.first : expect.any(String));
    picked.add(line.id);
    // And its page says the same as `axe rule explain`.
    await press(/^Check a task/);
    await pane().getByRole("textbox", { name: "Task number or title" }).fill(String(id));
    await pane().getByRole("textbox", { name: "Task number or title" }).press("Enter");
    await heading(`Task #${id}`);
    const tries = pane().locator("li[data-tuple]");
    await expect(tries).toHaveCount(why.tuples.length, { timeout: 30_000 });
    expect(await tries.evaluateAll((all) => all.map((l) => (l as HTMLElement).dataset.tuple))).toEqual(why.tuples.map((t) => t.tuple));
    await expect(pane().locator("li[data-chosen]")).toHaveAttribute("data-tuple", why.chosen!);
    if (id === tasks[4]![0]) await shot("task");
    await press("Check a task");
    if (id === tasks[4]![0]) await shot("check");
    await press("Routing");
  }
  expect(picked.size).toBeGreaterThan(5);
});

test("a bot's line opens the choice Bots has, and says what the server tries and why", async () => {
  cli("rule", "add", "--match", "bot=harbor", "--match", "channel=telegram", "--use", "claude-3");
  await expect(pane().getByTestId("routing-special")).toContainText("harbor", { timeout: 30_000 });
  await press(/^harbor/);
  await heading("harbor");
  await pane().locator('[data-part="runtime"]').click();
  // The server compares an edit with the bot's most exact rule, the one for Telegram: it takes that rule's runtime and changes nothing.
  cli("bot", "set", "harbor", "--agent", "claude-3", "--why", "to see what the server does");
  expect(own("harbor")).toEqual(["claude-1"]);
  await expect(pane().getByRole("radio", { name: /^Claude 3/ })).toBeDisabled();
  await expect(pane()).toContainText("Claude 3 cannot be chosen here while a rule for only some of harbor's runs names other runtimes.");
  await pane().getByRole("radio", { name: /^Claude 2/ }).check();
  await shot("runtime");
  await press("Change runtime");
  await soon(() => own("harbor")).toEqual(["claude-2"]);
  await heading("harbor");
  await pane().locator('[data-part="backup"]').click();
  await pane().getByRole("radio", { name: /^Claude 1/ }).check();
  await press("Change backup");
  await soon(() => own("harbor")).toEqual(["claude-2", "claude-1"]);
  await heading("harbor");
  const tuples = () => pane().locator("li[data-tuple]").evaluateAll((all) => all.map((l) => (l as HTMLElement).dataset.tuple));
  await expect.poll(tuples, { timeout: 30_000 }).toEqual(explain("--bot", "harbor").tuples.map((t) => t.tuple));
  await expect(pane()).toContainText("Decided by harbor's own choice.");
  await shot("bot");
  await press("Telegram");
  await expect.poll(tuples, { timeout: 30_000 }).toEqual(explain("--bot", "harbor", "--channel", "telegram").tuples.map((t) => t.tuple));
  await expect(pane()).toContainText("Decided by the rule for harbor on Telegram.");
  await press("Routing");
  await expect(pane().locator('li[data-bot="harbor"]')).toContainText(/Claude 2\s+then\s+Claude 1/);
});

test("a rule goes after its question; one the form cannot make can only go", async () => {
  const before = listed();
  await press("Actions for the rule for Bot harbor, On Telegram");
  await expect(page.getByRole("menuitem")).toHaveText(["Remove…"]);
  await page.getByRole("menuitem", { name: "Remove…" }).click();
  await expect(ask()).toContainText("Remove the rule for harbor on Telegram?");
  await shot("remove");
  expect(listed()).toEqual(before);
  await ask().getByRole("button", { name: "Remove rule" }).click();
  await expect(ask()).toHaveCount(0, { timeout: 30_000 });
  await soon(listed).toEqual(before.filter((r) => !r.includes("channel=")));
  await expect(pane().getByTestId("routing-special")).toHaveCount(0, { timeout: 30_000 });
});

test("a key that is not allowed: nothing changes, and that action goes off with the reason", async () => {
  const before = listed();
  front.refuse = true;
  await menu("Repo shop", "Remove…");
  await ask().getByRole("button", { name: "Remove rule" }).click();
  await expect(ask()).toContainText("may not remove rules", { timeout: 30_000 });
  await ask().getByRole("button", { name: "Cancel" }).click();
  await expect(pane().getByTestId("routing-denied")).toHaveText("The key this app signed in with may not remove rules.");
  await expect(page.getByText("That did not work")).toHaveCount(0);
  await shot("denied");
  await add(null, ["Label", "attic"], "Claude 1");
  await press("Add rule");
  await expect(pane().getByTestId("routing-denied")).toHaveText("The key this app signed in with may not add rules.", { timeout: 30_000 });
  await expect(pane().getByRole("button", { name: "Add rule" })).toBeDisabled();
  expect(listed()).toEqual(before);
  front.refuse = false;
  await press("Routing");
});

test("without a connection the last rules stay with their age, and nothing is sent later", async () => {
  const before = listed();
  const shown = await lines();
  await open("Nodes");
  const office = page.getByTestId("nodes").locator("li", { hasText: "office" }).locator('[data-control="node-open"]');
  await office.click();
  await expect(page.getByTestId("nodes")).toContainText("Online · since", { timeout: 30_000 });
  await open("Routing");
  await stop(serving);
  await expect(pane().getByTestId("routing-offline")).toContainText("last updated", { timeout: 30_000 });
  expect(await lines()).toEqual(shown);
  await press("Actions for the rule for Repo shop");
  // `all()` does not wait: Escape before the menu is drawn would close Settings instead.
  await expect(page.getByRole("menuitem").first()).toBeVisible();
  for (const m of await page.getByRole("menuitem").all()) await expect(m).toBeDisabled();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menuitem")).toHaveCount(0);
  await shot("offline");
  for (const tab of ["Bots", "Nodes", "Runtimes"]) {
    await open(tab);
    await expect(settings()).toContainText("last updated");
    await gallery(app, page, `offline-${tab.toLowerCase()}`);
  }
  await open("Nodes");
  await office.click();
  await expect(page.getByTestId("nodes")).toContainText("Last known: online");
  await gallery(app, page, "offline-node");
  await open("Routing");
  await startAxe();
  await expect(pane().getByTestId("routing-offline")).toHaveCount(0, { timeout: 60_000 });
  expect(listed()).toEqual(before);
});

test("Cmd+K leads to a bot's routing, and the four tabs and the side panel are one", async () => {
  await page.keyboard.press("Escape");
  await expect(settings()).toHaveCount(0);
  await page.keyboard.press("Control+k");
  await page.getByRole("combobox").first().fill("harbor routing");
  await page.getByRole("option", { name: /Routing of harbor/ }).click();
  await heading("harbor");
  for (const [w, h, name] of [[1160, 830, "whole"], [560, 480, "smallest"]] as const) {
    await size(w, h);
    await expect.poll(() => page.evaluate(() => innerWidth)).toBeLessThanOrEqual(w);
    for (const tab of ["Bots", "Nodes", "Runtimes", "Routing"]) {
      await open(tab);
      await expect(settings().getByRole("heading", { level: 2, name: tab })).toBeVisible();
      await gallery(app, page, `${name}-${tab.toLowerCase()}`);
    }
  }
  await size(1160, 830);
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Not now" }).click();
  await page.getByRole("button", { name: "Open chat" }).first().click();
  await expect(page.getByRole("button", { name: /^Switch chat/ })).toBeVisible({ timeout: 30_000 });
  await page.keyboard.press("Control+Shift+B");
  const rail = page.getByTestId("chat-rail");
  await rail.getByTitle("harbor", { exact: true }).hover();
  await rail.getByRole("button", { name: "Actions for harbor" }).click();
  await gallery(app, page, "whole-panel");
  await page.getByRole("menuitem", { name: "Settings" }).click();
  await expect(settings().getByRole("heading", { level: 2, name: "harbor" })).toBeVisible();
  await gallery(app, page, "whole-bot");
  await page.keyboard.press("Escape");
});

test("a server without the route: the action is gone, the others stay", async () => {
  // Last: an action once found missing stays gone while the app is open.
  await openRouting();
  front.missing = /^POST \/api\/rules/;
  await add(null, ["Label", "attic"], "Claude 1");
  await press("Add rule");
  await expect(pane()).toContainText("This server is too old for that", { timeout: 30_000 });
  await expect(pane().getByRole("button", { name: "Add rule" })).toHaveCount(0);
  await press("Routing");
  await expect(pane().getByRole("button", { name: "+ Add rule" })).toHaveCount(0);
  await press("Actions for the rule for Repo shop");
  await expect(page.getByRole("menuitem")).toHaveText(["Remove…"]);
  await page.keyboard.press("Escape");
  front.missing = null;
});
