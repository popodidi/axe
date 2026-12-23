/**
 * The window goes away before the app quits: Restart to install closes the
 * windows first (Squirrel's order) and only then quits, so Main tears down the
 * open widget and browser views with no window left to tell. Nothing may
 * throw in Main, and the next window starts clean.
 *
 * Synthetic local fixtures only. Headless Linux: `xvfb-run -a`.
 */
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { LocalAxe } from "./axe-server";

const axe = new LocalAxe();
let fixture: Server;
let fixtureUrl = "";
let chatId = 0;

type Views = { views: Map<string, unknown> };
type Hooks = { browserViews: Views; widgetViews: Views; updates: { d: { beforeInstall(): void } } };

const WIDGET = `export default function mount(root, host) { root.textContent = "Close fixture"; host.setReadiness("ready"); }`;

test.beforeAll(async () => {
  await axe.start();
  axe.cli("bot", "add", "cos");
  chatId = (await axe.api<{ id: number }>("POST", "/api/chats/pair", { with: "cos" })).id;
  const res = await fetch(`${axe.url}/api/blobs`, { method: "POST", headers: { "content-type": "text/javascript" }, body: WIDGET });
  const { sha256 } = (await res.json()) as { sha256: string };
  const manifest = join(axe.dir, "close-fixture.json");
  writeFileSync(
    manifest,
    JSON.stringify({
      schemaVersion: "canvas.widget.v1",
      id: "close-fixture",
      version: "1.0.0",
      source: "store",
      title: "Close Fixture",
      entry: { kind: "blob", ref: `blob:${sha256}` },
      sizing: { minWidth: 320, minHeight: 220 },
      requestedCapabilities: [],
      configSchema: { type: "object", additionalProperties: false, properties: {} },
      bindingsSchema: { type: "object", additionalProperties: false, properties: {} },
      defaults: {},
    }),
  );
  axe.cli("doc", "set", "widgets/close-fixture/manifest.json", manifest);
  fixture = createServer((_req, reply) => {
    reply.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    reply.end("<!doctype html><title>Close page</title><h1>Fixture page</h1>");
  });
  await new Promise<void>((ok) => fixture.listen(0, "127.0.0.1", ok));
  fixtureUrl = `http://127.0.0.1:${(fixture.address() as { port: number }).port}`;
});

test.afterAll(() => {
  fixture?.close();
  axe.stop();
});

/** Main's live views, `[browser, widget]`. */
const openViews = (app: ElectronApplication) =>
  app.evaluate(() => {
    const h = (globalThis as unknown as { __axeDesktop: Hooks }).__axeDesktop;
    return [h.browserViews.views.size, h.widgetViews.views.size];
  });

/** The new window after `activate` (a Dock click) asked for one. */
async function reopen(app: ElectronApplication): Promise<Page> {
  // Panes are Playwright windows too: the app's own page is the file one.
  const next = app.waitForEvent("window", { predicate: async (p) => (await p.evaluate(() => location.protocol).catch(() => "")) === "file:", timeout: 30_000 });
  await app.evaluate(({ app: a }) => void a.emit("activate"));
  const page = await next;
  await expect(page.getByRole("button", { name: "Switch chat (current: cos)" })).toBeVisible({ timeout: 30_000 });
  return page;
}

test("closing the window with a widget and a browser pane open throws nothing in Main", async () => {
  test.setTimeout(180_000);
  const userData = mkdtempSync(join(tmpdir(), "axe-desktop-close-e2e-"));
  const errorLog = join(userData, "main-errors.log");
  const errors = () => (existsSync(errorLog) ? readFileSync(errorLog, "utf8") : "");
  const app = await electron.launch({
    args: [resolve(import.meta.dirname, "../.."), ...(process.platform === "linux" ? ["--no-sandbox"] : [])],
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: join(axe.dir, "desktop-home"),
      DISPLAY: process.env.DISPLAY ?? "",
      XAUTHORITY: process.env.XAUTHORITY ?? "",
      AXE_SERVER: axe.url,
      AXE_TOKEN_FILE: join(axe.dir, "no-token"),
      AXE_DESKTOP_USER_DATA: userData,
      AXE_DESKTOP_TEST_HOOKS: "1",
    },
  });
  let exited = false;
  const exit = new Promise<number | null>((ok) =>
    app.process().once("exit", (code) => {
      exited = true;
      ok(code);
    }),
  );
  try {
    const page = await app.firstWindow();
    await expect(page.getByRole("button", { name: "Switch chat (current: cos)" })).toBeVisible({ timeout: 30_000 });
    // What Electron would show as "A JavaScript error occurred in the main
    // process", in a file so that it outlives the app. Without windows the
    // app stays up here (as on macOS), to look at what is left.
    await app.evaluate(({ app: a }, file) => {
      const { appendFileSync } = process.getBuiltinModule("node:fs");
      process.on("uncaughtException", (e) => appendFileSync(file, `${e.stack}\n`));
      a.removeAllListeners("window-all-closed");
      a.on("window-all-closed", () => {});
    }, errorLog);
    const notNow = page.getByRole("button", { name: "Not now" });
    if (await notNow.isVisible().catch(() => false)) await notNow.click();

    await axe.api("POST", `/api/chats/${chatId}/messages`, {
      text: `The page is at [Fixture page](${fixtureUrl}/page).`,
      client: "test",
      actor: "bot:cos",
    });
    const mod = process.platform === "darwin" ? "Meta" : "Control";
    await page.getByRole("link", { name: "Fixture page" }).click({ modifiers: [mod] });
    await expect.poll(() => openViews(app), { timeout: 20_000 }).toEqual([1, 0]);
    await page.keyboard.press(`${mod}+K`);
    const box = page.getByRole("combobox");
    await box.fill("widget:close");
    await expect(page.locator('#cmdk-list [role="option"] [data-label]')).toHaveText(["Close Fixture"], { timeout: 15_000 });
    await box.press("Enter");
    await expect.poll(() => openViews(app), { timeout: 20_000 }).toEqual([1, 1]);

    // Restart to install: `beforeInstall`, every window closed, then the quit.
    await app.evaluate(({ BrowserWindow }) => {
      (globalThis as unknown as { __axeDesktop: Hooks }).__axeDesktop.updates.d.beforeInstall();
      for (const w of BrowserWindow.getAllWindows()) w.close();
    });
    await expect.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(0);
    expect(errors()).toBe("");
    expect(await openViews(app)).toEqual([0, 0]);

    // Main forgot the dead window: a new one opens, with the same panes.
    await reopen(app);
    await expect.poll(() => openViews(app), { timeout: 30_000 }).toEqual([1, 1]);

    // A window that goes away on its own.
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].destroy());
    await expect.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(0);
    expect(errors()).toBe("");
    expect(await openViews(app)).toEqual([0, 0]);

    // A normal quit: `before-quit` first, with the window and its panes open.
    await reopen(app);
    await expect.poll(() => openViews(app), { timeout: 30_000 }).toEqual([1, 1]);
    await app.evaluate(({ app: a }) => void setTimeout(() => a.quit(), 0));
    expect(await exit).toBe(0);
    expect(errors()).toBe("");
  } finally {
    if (!exited) await app.close();
  }
});
