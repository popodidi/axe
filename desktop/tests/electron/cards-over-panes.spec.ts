/**
 * Electron check that the cards at the top of the window (the notifications
 * offer) show above native panes: a store widget and a web page are
 * `WebContentsView`s, which paint over the window's own page. The card is
 * centred on the window, its buttons get real clicks, and the pane under it
 * stays attached, live and unchanged.
 *
 * Clicks go through the window's native view tree (`topmost`), not the DOM
 * alone.
 */
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { execFile } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { axeBinary, LocalAxe } from "./axe-server";

const axe = new LocalAxe();
let site: Server;
let siteUrl = "";

/** Not `spawnSync`: Playwright holds a window the app opens until this process lets it go. */
async function rc(...args: string[]) {
  const env = { HOME: join(axe.dir, "home"), PATH: "/usr/bin:/bin", AXE_SERVER: axe.url, AXE_RETRY_SECS: "0" };
  await promisify(execFile)(axeBinary(), ["rc", ...args], { env });
}

// Counts its own ticks and clicks: a remount or a pause would show.
const WIDGET = `
export default function mount(root, host) {
  root.innerHTML = '<div style="padding:16px;color:var(--text-primary)"><h2>Ops Pulse</h2><p>Runs today: 18</p><p>Median run: 4m 12s</p><p>Escalated: 1</p></div>';
  window.__born = Math.random();
  window.__ticks = 0;
  setInterval(() => window.__ticks++, 50);
  host.setReadiness("ready");
}
`;
const PAGE = `<!doctype html><title>Status</title><body style="font:16px sans-serif;margin:24px"><h1>Status page</h1><p>All systems normal.</p>
<script>window.__born = Math.random(); window.__ticks = 0; setInterval(() => window.__ticks++, 50);</script>`;

test.beforeAll(async () => {
  await axe.start();
  axe.cli("bot", "add", "cos");
  await axe.api("POST", "/api/chats/pair", { with: "cos" });
  // The notifications offer waits for a bot's answer or a task.
  axe.cli("task", "add", "--title", "Something to hear about", "--owner", "bot:cos", "--state", "blocked");
  const res = await fetch(`${axe.url}/api/blobs`, { method: "POST", headers: { "content-type": "text/javascript" }, body: WIDGET });
  const { sha256 } = (await res.json()) as { sha256: string };
  const f = join(axe.dir, "ops-pulse.json");
  const none = { type: "object", additionalProperties: false, properties: {} };
  writeFileSync(
    f,
    JSON.stringify({
      schemaVersion: "canvas.widget.v1",
      id: "ops-pulse",
      version: "1.0.0",
      source: "store",
      title: "Ops Pulse",
      entry: { kind: "blob", ref: `blob:${sha256}` },
      sizing: { minWidth: 320, minHeight: 220 },
      requestedCapabilities: [],
      configSchema: none,
      bindingsSchema: none,
      defaults: {},
    }),
  );
  axe.cli("doc", "set", "widgets/ops-pulse/manifest.json", f);
  site = createServer((_req, r) => r.writeHead(200, { "content-type": "text/html" }).end(PAGE));
  await new Promise<void>((r) => site.listen(0, "127.0.0.1", r));
  siteUrl = `http://127.0.0.1:${(site.address() as AddressInfo).port}/`;
});

test.afterAll(() => {
  site?.close();
  axe.stop();
});

async function launch(): Promise<{ app: ElectronApplication; page: Page }> {
  const app = await electron.launch({
    args: [
      resolve(import.meta.dirname, "../.."),
      ...(process.platform === "linux" ? ["--no-sandbox", "--disable-lcd-text"] : []),
    ],
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: join(axe.dir, "desktop-home"),
      DISPLAY: process.env.DISPLAY ?? "",
      XAUTHORITY: process.env.XAUTHORITY ?? "",
      AXE_SERVER: axe.url,
      AXE_TOKEN_FILE: join(axe.dir, "no-token"),
      AXE_DESKTOP_USER_DATA: mkdtempSync(join(tmpdir(), "axe-cards-")),
      AXE_DESKTOP_TEST_HOOKS: "1",
    },
  });
  const page = await app.firstWindow();
  await expect(page.getByRole("button", { name: "Switch chat (current: cos)" })).toBeVisible({ timeout: 30_000 });
  await size(app, 1280, 800);
  await expect(page.getByTestId("notify-offer")).toBeVisible();
  await expect.poll(() => rc("list").then(() => true, () => false), { timeout: 30_000 }).toBe(true);
  return { app, page };
}

const size = (app: ElectronApplication, width: number, height: number) =>
  app.evaluate(({ BrowserWindow }, b) => BrowserWindow.getAllWindows()[0].setContentBounds({ x: 0, y: 0, ...b }), { width, height });

const CARD = '[data-testid="notify-offer"]';
type Box = { x: number; y: number; width: number; height: number };

/** The card as the window shows it: in which view it is, and its box and its buttons' in the window. */
const card = (app: ElectronApplication, selector = CARD) =>
  app.evaluate(async ({ BrowserWindow }, sel) => {
    const win = BrowserWindow.getAllWindows()[0];
    const views = [{ wc: win.webContents, x: 0, y: 0 }];
    for (const v of win.contentView.children as Electron.WebContentsView[]) {
      if (v.webContents && v.webContents !== win.webContents && v.getVisible()) views.push({ wc: v.webContents, ...v.getBounds() });
    }
    for (const { wc, x, y } of views) {
      if (wc.isDestroyed()) continue;
      const found = (await wc.executeJavaScript(`(() => {
        const at = (el) => { const r = el.getBoundingClientRect(); return { x: r.x + ${x}, y: r.y + ${y}, width: r.width, height: r.height }; };
        const el = document.querySelector(${JSON.stringify(sel)});
        return el && { background: getComputedStyle(el).backgroundColor, box: at(el), buttons: Object.fromEntries([...el.querySelectorAll("button")].map((b) => [b.textContent, at(b)])) };
      })()`).catch(() => null)) as { background: string; box: Box; buttons: Record<string, Box> } | null; // closed meanwhile
      if (found) return { id: wc.id, native: wc !== win.webContents, ...found };
    }
    return null;
  }, selector);

/** The web contents that get a click at a point of the window: the last child view there, else the window's page. */
const topmost = (app: ElectronApplication, x: number, y: number) =>
  app.evaluate(({ BrowserWindow }, p) => {
    const win = BrowserWindow.getAllWindows()[0];
    let top = win.webContents.id;
    for (const v of win.contentView.children as Electron.WebContentsView[]) {
      const b = v.getBounds();
      if (v.webContents && v.getVisible() && p.x >= b.x && p.x < b.x + b.width && p.y >= b.y && p.y < b.y + b.height) top = v.webContents.id;
    }
    return top;
  }, { x, y });

/** A mouse click at a point of the window, given to the view that is on top there. */
async function clickAt(app: ElectronApplication, x: number, y: number) {
  const id = await topmost(app, x, y);
  await app.evaluate(({ BrowserWindow, webContents }, c) => {
    const wc = webContents.fromId(c.id)!;
    const view = (BrowserWindow.getAllWindows()[0].contentView.children as Electron.WebContentsView[]).find((v) => v.webContents === wc);
    const o = view && wc !== BrowserWindow.getAllWindows()[0].webContents ? view.getBounds() : { x: 0, y: 0 };
    const at = { x: Math.round(c.x - o.x), y: Math.round(c.y - o.y), button: "left" as const, clickCount: 1 };
    wc.sendInputEvent({ type: "mouseDown", ...at });
    wc.sendInputEvent({ type: "mouseUp", ...at });
  }, { id, x, y });
}

const mid = (b: Box) => ({ x: b.x + b.width / 2, y: b.y + b.height / 2 });

/** The whole card is on top, centred on the window, under the chrome strip. */
async function expectOnTop(app: ElectronApplication, width: number, selector = CARD) {
  await expect
    .poll(async () => {
      const c = await card(app, selector);
      if (!c) return "no card";
      const { x, y, width: w, height: h } = c.box;
      const wrong: string[] = [];
      if (Math.abs(x + w / 2 - width / 2) > 1) wrong.push(`centre at ${x + w / 2}`);
      if (y < 40 || y > 60) wrong.push(`top at ${y}`);
      const points = [[x + 2, y + 2], [x + w - 2, y + 2], [x + 2, y + h - 2], [x + w - 2, y + h - 2], [x + w / 2, y + h / 2], ...Object.values(c.buttons).map((b) => [mid(b).x, mid(b).y])];
      for (const [px, py] of points) if ((await topmost(app, px, py)) !== c.id) wrong.push(`covered at ${px},${py}`);
      return wrong.join("; ") || "on top";
    }, { timeout: 15_000 })
    .toBe("on top");
  return (await card(app, selector))!;
}

/** The pane's own counters, or null while it is not attached. */
const pane = (app: ElectronApplication, prefix: string) =>
  app.evaluate(async ({ BrowserWindow }, p) => {
    for (const v of BrowserWindow.getAllWindows()[0].contentView.children as Electron.WebContentsView[]) {
      if (!v.webContents?.getURL().startsWith(p) || !v.getVisible()) continue;
      const s = (await v.webContents.executeJavaScript("({ born: window.__born, ticks: window.__ticks })")) as { born?: number; ticks: number };
      return s.born ? { ...s, bounds: v.getBounds() } : null;
    }
    return null;
  }, prefix);

const PANES = {
  widget: { url: "axe-widget://sandbox/", open: () => rc("do", "workspace.pane.open", "widget=ops-pulse", "manifest=doc:widgets/ops-pulse/manifest.json") },
  browser: { url: "http://127.0.0.1:", open: () => rc("do", "workspace.pane.open", "widget=axe.browser", `bindings=${JSON.stringify({ url: siteUrl })}`) },
};

for (const [kind, { url, open }] of Object.entries(PANES)) {
  test(`the notifications card shows above a ${kind} pane, which stays live`, async () => {
    test.setTimeout(180_000);
    const { app, page } = await launch();
    try {
      await rc("set", "companion.form=side");
      await open();
      await expect.poll(() => pane(app, url), { timeout: 20_000 }).toBeTruthy();
      const before = (await pane(app, url))!;

      await expectOnTop(app, 1280);
      // The strip above it still belongs to the window: its drag region and buttons.
      const host = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.id);
      for (const x of [300, 640, 980]) expect(await topmost(app, x, 38)).toBe(host);

      // It follows the app's theme, both ways.
      const themed = async (name: string, was: string) => {
        await page.getByRole("button", { name }).click();
        await expect.poll(async () => (await card(app))?.background).not.toBe(was);
        return (await card(app))!.background;
      };
      const first = (await card(app))!.background;
      const order = (await page.getByRole("button", { name: "Switch to light theme" }).isVisible()) ? ["light", "dark"] : ["dark", "light"];
      const other = await themed(`Switch to ${order[0]} theme`, first);
      expect(await themed(`Switch to ${order[1]} theme`, other)).toBe(first);

      // A narrow window, then back.
      await size(app, 600, 700);
      await expectOnTop(app, 600);
      await size(app, 1280, 800);
      const c = await expectOnTop(app, 1280);

      // A menu over the canvas still comes first; the card returns above the pane.
      await page.keyboard.press(process.platform === "darwin" ? "Meta+K" : "Control+K");
      await expect(page.getByTestId("cmdk")).toBeVisible();
      await expect.poll(async () => (await card(app))?.native).toBe(false);
      await expect.poll(() => pane(app, url)).toBeNull();
      await page.keyboard.press("Escape");
      await expectOnTop(app, 1280);

      // The pane under it never stopped: attached, the same page, counting.
      const during = (await pane(app, url))!;
      expect(during).toMatchObject({ born: before.born, bounds: before.bounds });
      await expect.poll(async () => (await pane(app, url))!.ticks).toBeGreaterThan(during.ticks);

      const { x, y } = mid(c.buttons["Not now"]);
      await clickAt(app, x, y);
      await expect.poll(() => card(app)).toBeNull();
      const after = (await pane(app, url))!;
      expect(after).toMatchObject({ born: before.born, bounds: before.bounds });
      // Its own again: nothing is left over the pane.
      await expect.poll(async () => {
        const id = await topmost(app, x, y);
        return app.evaluate(({ webContents }, i) => webContents.fromId(i)!.getURL(), id);
      }).toContain(url);
    } finally {
      await app.close();
    }
  });
}

test("the required-update card shows above a pane too, over the notifications card", async () => {
  const { app } = await launch();
  try {
    await PANES.widget.open();
    await expect.poll(() => pane(app, PANES.widget.url), { timeout: 20_000 }).toBeTruthy();
    await app.evaluate(() => {
      const { updates } = (globalThis as unknown as { __axeDesktop: { updates: { setNodeSkew(s: object): void } } }).__axeDesktop;
      updates.setNodeSkew({ host: "axe.example", need: 9, have: 5, version: "0.17.0" });
    });
    const update = await expectOnTop(app, 1280, '[data-testid="update-banner"]');
    expect(update.native).toBe(true);
    const offer = (await card(app))!;
    expect(offer.id).toBe(update.id);
    expect(offer.box.y).toBeGreaterThanOrEqual(update.box.y + update.box.height);
    const { x, y } = mid(offer.buttons["Not now"]);
    expect(await topmost(app, x, y)).toBe(offer.id);
  } finally {
    await app.close();
  }
});

// Last: the server has subscriptions afterwards, and nothing is offered again.
test("Enable notifications works from above a pane", async () => {
  const { app } = await launch();
  try {
    await PANES.widget.open();
    await expect.poll(() => pane(app, PANES.widget.url), { timeout: 20_000 }).toBeTruthy();
    const c = await expectOnTop(app, 1280);
    const { x, y } = mid(c.buttons["Enable notifications"]);
    await clickAt(app, x, y);
    await expect.poll(() => card(app)).toBeNull();
    const subs = await axe.api<unknown[]>("GET", "/api/subscriptions");
    expect(JSON.stringify(subs)).toContain("escalated");
  } finally {
    await app.close();
  }
});
