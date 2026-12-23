/**
 * Electron check that canvas tabs out of sight load nothing: the app talks to
 * a real `axe mono` through a counting proxy, with node charts, runs and a task
 * list in one background tab and Pulse in another. The node's own reports and
 * new tasks announce changes; the hidden tabs ask for nothing, and catch up
 * when shown, their last data still there.
 *
 * `AXE_TRAFFIC_SECS` sets the hidden phase (default 10); the counts by
 * endpoint are printed. On headless Linux run under `xvfb-run -a`.
 */
import { _electron as electron, expect, test } from "@playwright/test";
import { execFile } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { createServer, request, type IncomingMessage, type Server } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { axeBinary, LocalAxe } from "./axe-server";

const SECS = Number(process.env.AXE_TRAFFIC_SECS || 10);
const axe = new LocalAxe();
let proxy: Server;
let counts: Record<string, number> = {};

/** Forwards HTTP and WebSocket traffic to `target`, counting `GET`s by path. */
async function countingProxy(target: string): Promise<Server> {
  const { hostname, port } = new URL(target);
  const headers = (req: IncomingMessage) => ({ ...req.headers, host: `${hostname}:${port}` });
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", target).pathname;
    if (req.method === "GET") counts[path] = (counts[path] ?? 0) + 1;
    const up = request({ hostname, port, path: req.url, method: req.method, headers: headers(req) }, (r) => {
      res.writeHead(r.statusCode ?? 502, r.headers);
      r.pipe(res);
    });
    up.on("error", () => res.destroy());
    req.pipe(up);
  });
  server.on("upgrade", (req, socket, head) => {
    const up = connect(Number(port), hostname, () => {
      const lines = Object.entries(headers(req)).flatMap(([k, v]) => (Array.isArray(v) ? v : [v]).map((x) => `${k}: ${x}`));
      up.write(`GET ${req.url} HTTP/1.1\r\n${lines.join("\r\n")}\r\n\r\n`);
      up.write(head);
      up.pipe(socket).pipe(up);
    });
    up.on("error", () => socket.destroy());
    socket.on("error", () => up.destroy());
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return server;
}

/** Not `spawnSync`: the app's answer comes back through this process's proxy. */
function rc(...args: string[]): Promise<{ ok: boolean; err: string }> {
  const env = { HOME: join(axe.dir, "home"), PATH: "/usr/bin:/bin", AXE_SERVER: axe.url, AXE_RETRY_SECS: "0" };
  return new Promise((res) => {
    execFile(axeBinary(), ["rc", ...args], { env }, (e, _out, err) => res({ ok: !e, err }));
  });
}

test.beforeAll(async () => {
  await axe.start();
  axe.cli("bot", "add", "cos");
  await axe.api("POST", "/api/chats/pair", { with: "cos" });
  proxy = await countingProxy(axe.url);
});

test.afterAll(() => {
  proxy?.close();
  axe.stop();
});

test("a background tab's widgets load nothing until it is shown", async () => {
  test.setTimeout((SECS + 90) * 1000);
  const app = await electron.launch({
    args: [resolve(import.meta.dirname, "../.."), ...(process.platform === "linux" ? ["--no-sandbox"] : [])],
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: join(axe.dir, "desktop-home"),
      DISPLAY: process.env.DISPLAY ?? "",
      XAUTHORITY: process.env.XAUTHORITY ?? "",
      AXE_SERVER: `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`,
      AXE_TOKEN_FILE: join(axe.dir, "no-token"),
      AXE_DESKTOP_USER_DATA: mkdtempSync(join(tmpdir(), "axe-hidden-tabs-")),
      AXE_DESKTOP_TEST_HOOKS: "1",
    },
  });
  try {
    const page = await app.firstWindow();
    await expect(page.getByRole("button", { name: "Switch chat (current: cos)" })).toBeVisible({ timeout: 30_000 });
    await expect.poll(async () => (await rc("list")).ok, { timeout: 30_000 }).toBe(true);
    const run = async (...args: string[]) => {
      const r = await rc("do", ...args, "--json");
      expect(r.ok, r.err).toBe(true);
    };
    for (const w of ["axe.fleet", "axe.runs", "axe.tasks"]) await run("workspace.pane.open", `widget=${w}`);
    const charts = page.locator('[data-widget-id="axe.fleet"]');
    await expect.poll(() => counts["/api/node/metrics"] ?? 0, { timeout: 15_000 }).toBeGreaterThan(0);
    await expect(charts).toBeVisible();

    // Its own tab: a fourth pane here would switch the canvas to one pane at a time.
    await run("workspace.tab.create", "title=pulse");
    await run("workspace.pane.open", "widget=axe.pulse");
    const pulse = page.locator('[data-widget-id="axe.pulse"]');
    await expect(pulse).toBeVisible();
    await expect.poll(() => counts["/api/stats/history"] ?? 0, { timeout: 15_000 }).toBeGreaterThan(0);

    await run("workspace.tab.create", "title=front");
    await expect(charts).toBeHidden();
    await expect(pulse).toBeHidden();
    await page.waitForTimeout(1500);
    counts = {};
    const step = 5;
    for (let s = 0; s < SECS; s += step) {
      axe.cli("task", "add", "--title", `change ${s}`, "--owner", "bot:cos", "--state", "blocked");
      await page.waitForTimeout(step * 1000);
    }
    const hidden = counts;
    console.log(`hidden ${SECS}s ${JSON.stringify(hidden)}`);
    const widgetReads = ["/api/nodes", "/api/runtimes", "/api/node/metrics", "/api/tasks", "/api/runs", "/api/bot-runs", "/api/services", "/api/routines", "/api/stats/cost", "/api/stats/history", "/api/stats/attention"];
    expect.soft(Object.keys(hidden).filter((p) => widgetReads.includes(p))).toEqual([]);

    counts = {};
    await page.locator('[role="tab"][data-tab-id]').first().click();
    await expect(charts).toBeVisible();
    await page.waitForTimeout(1000);
    console.log(`shown 1s ${JSON.stringify(counts)}`);
    expect.soft(counts["/api/tasks"]).toBeGreaterThan(0);
    await expect(page.getByText("change 0").first()).toBeVisible();

    // The notifications offer covers the second tab.
    await page.getByTestId("notify-offer").getByRole("button", { name: "Not now" }).click();
    await page.locator('[role="tab"][data-tab-id]').nth(1).click();
    await expect(pulse.getByText("change 0").first()).toBeVisible();
  } finally {
    await app.close();
  }
});
