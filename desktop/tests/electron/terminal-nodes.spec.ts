/**
 * The Terminal widget's shells on nodes, in the built app against a real
 * server and a second real node. That node runs on this machine too, so a
 * proxy before the server gives it another machine id; the server's own node
 * keeps this one's. The proxy also notes each dial, cuts the network and
 * plays a server without node shells.
 *
 * On headless Linux run under `xvfb-run -a`.
 */
import { expect, test, type Page } from "@playwright/test";
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import { connect, type Socket } from "node:net";
import { join } from "node:path";
import { axeBinary } from "./axe-server";
import { RcApp } from "./rc-app";

const MAC = process.platform === "darwin";
const NODE = "build-box";

class Proxy {
  server!: Server;
  url = "";
  /** The node of each shell that was asked for. */
  dials: { node: string | null; owner: boolean }[] = [];
  oldServer = false;
  private sockets = new Set<Socket>();

  constructor(private readonly target: () => string) {}

  async start() {
    this.server = createServer((req, res) => {
      const t = new URL(this.target());
      const nodes = req.url === "/api/nodes";
      const up = request({ host: t.hostname, port: t.port, method: req.method, path: req.url, headers: { ...req.headers, host: t.host, ...(nodes && { "accept-encoding": "identity" }) } }, (r) => {
        if (!nodes) return void r.pipe(res.writeHead(r.statusCode ?? 502, r.headers));
        let body = "";
        r.setEncoding("utf8");
        r.on("data", (d: string) => (body += d));
        r.on("end", () => {
          const list = JSON.parse(body) as { name: string; machine_id: string | null; sessions?: unknown }[];
          for (const n of list) {
            if (n.name === NODE) n.machine_id = "another-machine";
            if (this.oldServer) delete n.sessions;
          }
          res.writeHead(r.statusCode ?? 502, { "content-type": "application/json" }).end(JSON.stringify(list));
        });
      });
      up.on("error", () => res.writeHead(502).end());
      req.pipe(up);
    });
    this.server.on("upgrade", (req, socket: Socket, head) => {
      const t = new URL(this.target());
      const url = new URL(req.url!, t);
      const dial = url.pathname === "/api/tunnels/dial";
      if (dial) this.dials.push({ node: url.searchParams.get("node"), owner: url.searchParams.has("owner") });
      const up = connect(Number(t.port), t.hostname, () => {
        const lines = [`GET ${req.url} HTTP/1.1`];
        for (let i = 0; i < req.rawHeaders.length; i += 2) lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i]!.toLowerCase() === "host" ? t.host : req.rawHeaders[i + 1]}`);
        up.write(`${lines.join("\r\n")}\r\n\r\n`);
        up.write(head);
        up.pipe(socket).pipe(up);
      });
      if (dial) this.sockets.add(socket);
      const done = () => {
        this.sockets.delete(socket);
        up.destroy();
        socket.destroy();
      };
      for (const s of [socket, up]) s.on("close", done).on("error", done);
    });
    await new Promise<void>((ok) => this.server.listen(0, "127.0.0.1", ok));
    this.url = `http://127.0.0.1:${(this.server.address() as { port: number }).port}`;
  }

  /** Breaks the connection of every shell. */
  cut() {
    for (const s of this.sockets) s.destroy();
  }
}

class Rig extends RcApp {
  proxy = new Proxy(() => this.rig.url);
  node: ChildProcess | null = null;
  home = join(this.rig.dir, "build-box");

  async open() {
    await this.proxy.start();
    await this.launch("Can you look at the build box?", { AXE_SERVER: this.proxy.url, AXE_DESKTOP_BUNDLED_AXE: axeBinary(), SHELL: "/bin/sh" });
    mkdirSync(this.home);
    writeFileSync(join(this.home, ".profile"), "PS1='build $ '; unset HISTFILE\n");
    const env = { HOME: this.home, PATH: "/usr/bin:/bin", SHELL: "/bin/sh", AXE_SERVER: this.rig.url, DO_NOT_TRACK: "1" };
    const { code } = JSON.parse(await this.owner("node", "code", "--name", NODE, "--json")) as { code: string };
    execFileSync(axeBinary(), ["node", "join", this.rig.url, code, "--name", NODE], { env });
    this.node = spawn(axeBinary(), ["node"], { env, stdio: "ignore" });
    await expect.poll(async () => (await this.rig.apiCall("GET", `/api/nodes/${NODE}`, this.rig.ownerToken)).json.connected, { timeout: 30_000 }).toBe(true);
    await this.bot("do", "workspace.pane.open", "widget=axe.terminal", "--json");
    await expect(this.choice(NODE)).toBeEnabled({ timeout: 15_000 });
  }

  choice = (name: string) => this.page.locator("button[data-source]", { hasText: name });
  rows = (page: Page = this.page) => page.locator("[data-terminal] .xterm-rows");
  until = (text: string | RegExp, page: Page = this.page) => expect(this.rows(page)).toContainText(text, { timeout: 15_000 });
  /** The last shell's screen, with `text` on it, is gone: what is typed now is the next one's. */
  gone = (text: string) => expect(this.rows()).not.toContainText(text, { timeout: 15_000 });
  header = () => this.page.locator('[data-control="terminal-source"]');
  async run_(line: string, page: Page = this.page) {
    await page.keyboard.type(line);
    await page.keyboard.press("Enter");
  }

  /** The process id of the node's shell. */
  async pid(): Promise<number> {
    await this.run_("echo pid=$$.");
    await this.until(/pid=\d+\./);
    return Number(/pid=(\d+)\./.exec(await this.rows().innerText())![1]);
  }

  /** The owner token of the shell, by way of a file: it never shows. */
  async token(): Promise<string> {
    const file = join(this.home, "token");
    await this.run_("printf '%s.' \"$AXE_TOKEN\" > ~/token");
    await expect.poll(() => existsSync(file) && readFileSync(file, "utf8").endsWith(".")).toBe(true);
    return readFileSync(file, "utf8").slice(0, -1);
  }
  works = async (token: string) => (await this.rig.apiCall("GET", "/api/tasks", token)).status;

  async close() {
    this.node?.kill("SIGKILL");
    this.proxy.server.closeAllConnections();
    this.proxy.server.close();
    await super.close();
  }
}

const alive = (pid: number) => {
  try {
    return !/^\s*(Z.*)?$/.test(execFileSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }));
  } catch {
    return false;
  }
};
const ends = (pid: number) => expect.poll(() => alive(pid), { timeout: 20_000 }).toBe(false);

let rig: Rig;
test.beforeEach(async () => {
  rig = new Rig();
  await rig.open();
});
test.afterEach(() => rig.close());

test("a shell on a node: picked beside Local, kept behind a tab and in a window, ended with its pane", async () => {
  const { page, app, proxy } = rig;
  // This computer is a node too, and shows once.
  await expect(page.locator("button[data-source]")).toHaveCount(4);
  await expect(rig.choice("Local")).toBeEnabled();
  await expect(rig.choice("old-node")).toBeDisabled();
  await expect(rig.choice("old-node")).toContainText("Offline");
  await expect(rig.choice("e2e-node")).toContainText("Needs an update");
  await rig.shot("picker");
  await rig.resize(760, 640);
  await rig.shot("picker-narrow");
  await rig.resize(1280, 800);

  await rig.choice(NODE).click();
  await rig.until("build $");
  await expect(rig.header()).toContainText(`${NODE}Node`);
  await expect(rig.header()).not.toContainText("Owner");
  expect(proxy.dials).toEqual([{ node: NODE, owner: false }]);
  const pid = await rig.pid();
  expect(await rig.token()).toBe("");
  await rig.run_("clear; uname -s; echo building; ls -a");
  await rig.until("building");
  await rig.shot("node");
  await rig.resize(760, 640);
  await rig.shot("node-narrow");
  // The shell has the pane's new size, a moment after the pane.
  await expect(async () => {
    await rig.run_("clear; stty size");
    const rows = await page.locator(".xterm-rows > div").count();
    await expect(rig.rows()).toContainText(new RegExp(`${rows} \\d+`), { timeout: 1000 });
  }).toPass({ timeout: 15_000 });
  await rig.resize(1280, 800);

  // Behind another tab it goes on.
  await rig.run_("(sleep 1; echo late$((1+1))) &");
  if (!MAC) await page.keyboard.press("Control+Shift+X");
  await page.keyboard.press(`${MAC ? "Meta" : "Control"}+t`);
  await page.keyboard.type("tasks");
  await page.getByRole("option", { name: /^Tasks/ }).first().click();
  await expect(page.locator("[data-terminal]").first()).toBeHidden();
  await page.waitForTimeout(1500);
  await page.locator('[role="tab"][data-tab-id]').first().click();
  await rig.until("late2");
  // In a window of its own too.
  const opening = app.waitForEvent("window");
  await page.locator('[data-control="pane-window"]').first().click();
  const popped = await opening;
  await rig.until("late2", popped);
  await popped.locator("[data-terminal]").click();
  await rig.run_("echo window=$$.", popped);
  await rig.until(`window=${pid}.`, popped);
  // As the user does: a page closed from outside opens again.
  await Promise.all([popped.waitForEvent("close"), (await app.browserWindow(popped)).evaluate((w) => w.close())]);
  expect(proxy.dials).toHaveLength(1);

  // Local is this computer's own: the server hears nothing of it.
  await rig.header().click();
  await expect(page.getByText("Your choice ends the shell that runs now.")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByText("Choose a shell")).toBeHidden();
  expect(alive(pid)).toBe(true);
  await rig.header().click();
  await rig.choice("Local").click();
  await ends(pid);
  await expect(rig.header()).toContainText("Local");
  await rig.gone("window=");
  await rig.run_("echo here-$((40+2))");
  await rig.until("here-42");
  expect(proxy.dials).toHaveLength(1);

  // What Local still had to draw, and the answers to its questions, stay out of the node's shell.
  await rig.run_("while :; do printf 'stale\\033[6n\\n'; done");
  await rig.until("stale");
  await rig.header().click();
  await rig.choice(NODE).click();
  await rig.until("build $");
  await rig.run_("echo clean-$((40+2))");
  await rig.until("clean-42");
  await expect(rig.rows()).not.toContainText(/stale|\[\d+;\d+R|;1R/);
  const last = await rig.pid();
  await page.locator('[data-control="pane-close"]').first().click();
  await ends(last);
});

test("Owner access is on for one shell, by the owner's own hand", async () => {
  const { page, proxy, app } = rig;
  const toggle = page.getByRole("switch", { name: "Owner access" });
  // Neither a bot's click nor a binding turns it on.
  const pane = (await page.locator('[data-widget-id="axe.terminal"]').getAttribute("data-pane-id"))!;
  for (const command of ["owner", "start", "source"]) {
    expect(await rig.refused("do", "ui.click", `command=terminal.${command}`)).toContain("is always the owner's");
  }
  for (const more of [{ owner: true }, { ownerAccess: true }]) {
    expect(await rig.refused("do", "workspace.pane.configure", `paneId=${pane}`, `bindings=${JSON.stringify({ source: "node", nodeId: NODE, ...more })}`)).toContain("rc_invalid");
  }
  await rig.bot("do", "workspace.pane.configure", `paneId=${pane}`, `bindings=${JSON.stringify({ source: "node", nodeId: NODE })}`);
  await expect(rig.choice(NODE)).toHaveAttribute("data-at", "");
  await expect(toggle).not.toBeChecked();
  expect(proxy.dials).toEqual([]);

  const owner = async () => {
    await toggle.click();
    await rig.shot("owner-switch");
    await rig.choice(NODE).click();
    await rig.gone("rm ~/token");
    await rig.until("build $");
    await expect(rig.header()).toContainText("Owner");
    expect(proxy.dials.at(-1)).toEqual({ node: NODE, owner: true });
    const token = await rig.token();
    expect(await rig.works(token)).toBe(200);
    return { token, pid: await rig.pid() };
  };
  const first = await owner();
  await rig.run_("clear; echo as the owner");
  await rig.until("as the owner");
  await rig.shot("owner");
  await rig.resize(760, 640);
  await rig.shot("owner-narrow");

  // The connection breaks: shell and token end, the output stays.
  proxy.cut();
  await expect(page.getByText("The connection to the server was lost.")).toBeVisible();
  await rig.until("as the owner");
  await expect(rig.header()).not.toContainText("Owner");
  await rig.shot("lost-narrow");
  await rig.resize(1280, 800);
  await ends(first.pid);
  await expect.poll(() => rig.works(first.token)).toBe(401);
  // A new shell has none.
  await page.getByRole("button", { name: "Reconnect" }).click();
  await rig.gone("as the owner");
  await rig.until("build $");
  expect(proxy.dials.at(-1)).toEqual({ node: NODE, owner: false });
  await expect(rig.header()).not.toContainText("Owner");
  await rig.run_("rm ~/token");
  await expect.poll(() => existsSync(join(rig.home, "token"))).toBe(false);
  expect(await rig.token()).toBe("");

  // Closing the pane, and quitting the app.
  await rig.run_("rm ~/token");
  await rig.header().click();
  await expect(toggle).not.toBeChecked();
  const second = await owner();
  await page.locator('[data-control="pane-close"]').first().click();
  await ends(second.pid);
  await expect.poll(() => rig.works(second.token)).toBe(401);
  await page.keyboard.press(`${MAC ? "Meta" : "Control"}+k`);
  await page.keyboard.type("terminal");
  await page.getByRole("option", { name: /^Terminal/ }).first().click();
  writeFileSync(join(rig.home, "token"), "");
  const third = await owner();
  await app.close();
  await ends(third.pid);
  await expect.poll(() => rig.works(third.token)).toBe(401);
  // Neither side wrote a token down.
  for (const { token } of [first, second, third]) {
    expect(execFileSync("sh", ["-c", `grep -rl -- "$1" "$2" | grep -v '/token$' || true`, "sh", token, rig.rig.dir], { encoding: "utf8" })).toBe("");
  }
});

test("a node that goes offline leaves the output, and Reconnect and Switch source", async () => {
  const { page, proxy } = rig;
  await rig.choice(NODE).click();
  await rig.until("build $");
  await rig.run_("clear; echo result=$((40+2))");
  await rig.until("result=42");
  rig.node!.kill("SIGKILL");
  await expect(page.getByText("Session ended")).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText("The node disconnected.")).toBeVisible();
  await rig.until("result=42");
  await expect.poll(async () => (await rig.rig.apiCall("GET", `/api/nodes/${NODE}`, rig.rig.ownerToken)).json.connected, { timeout: 30_000 }).toBe(false);
  await page.getByRole("button", { name: "Reconnect" }).click();
  await expect(page.getByText(`Node ${NODE} is offline.`)).toBeVisible();
  await rig.until("result=42");
  await rig.shot("offline");
  await rig.resize(760, 640);
  await rig.shot("offline-narrow");
  expect(proxy.dials).toHaveLength(2);
  await page.locator('[data-control="terminal-switch"]').click();
  await expect(rig.choice(NODE)).toBeDisabled();
  await expect(rig.choice(NODE)).toContainText("Offline");
  await rig.choice("Local").click();
  await rig.gone("result=42");
  await rig.until(/[$#%]\s*$/);
  await rig.run_("echo here-$((40+2))");
  await rig.until("here-42");
});

test("a server without node shells: the picker says so, and Local works", async () => {
  const { page, proxy } = rig;
  proxy.oldServer = true;
  await page.reload();
  // Any change of the list makes Axe read it again.
  await rig.owner("node", "set", NODE, "--label", "again");
  await expect(page.getByText("To open a shell on a node, update your Axe server.")).toBeVisible({ timeout: 20_000 });
  await expect(page.locator("button[data-source]")).toHaveCount(1);
  await rig.shot("old-server");
  await rig.choice("Local").click();
  await rig.until(/[$#%]\s*$/);
  await rig.run_("echo here-$((40+2))");
  await rig.until("here-42");
  expect(proxy.dials).toEqual([]);
});
