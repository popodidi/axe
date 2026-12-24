/**
 * Settings… in the application menu and Cmd+, (Ctrl+,) in real Electron:
 * - pressed in a focused canvas web page or widget (native child views, whose
 *   keys never reach the renderer), it opens Settings with the keyboard there
 *   and the page never sees the key;
 * - with the window hidden (closed on macOS) or gone, the menu item brings the
 *   window back with Settings on the section shown last.
 *
 * Synthetic local fixtures only. Headless Linux: `xvfb-run -a`.
 */
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { LocalAxe } from "./axe-server";

const axe = new LocalAxe();
let fixture: Server;
let fixtureUrl = "";
let chatId = 0;
const mod = process.platform === "darwin" ? "Meta" : "Control";

const KEYS = `window.__keys = []; addEventListener("keydown", (e) => window.__keys.push(e.key));`;
const WIDGET = `${KEYS} export default function mount(root, host) { root.textContent = "Settings fixture"; host.setReadiness("ready"); }`;

test.beforeAll(async () => {
  await axe.start();
  axe.cli("bot", "add", "cos");
  chatId = (await axe.api<{ id: number }>("POST", "/api/chats/pair", { with: "cos" })).id;
  const res = await fetch(`${axe.url}/api/blobs`, { method: "POST", headers: { "content-type": "text/javascript" }, body: WIDGET });
  const { sha256 } = (await res.json()) as { sha256: string };
  const manifest = join(axe.dir, "settings-fixture.json");
  writeFileSync(
    manifest,
    JSON.stringify({
      schemaVersion: "canvas.widget.v1",
      id: "keys-fixture",
      version: "1.0.0",
      source: "store",
      title: "Keys Fixture",
      entry: { kind: "blob", ref: `blob:${sha256}` },
      sizing: { minWidth: 320, minHeight: 220 },
      requestedCapabilities: [],
      configSchema: { type: "object", additionalProperties: false, properties: {} },
      bindingsSchema: { type: "object", additionalProperties: false, properties: {} },
      defaults: {},
    }),
  );
  axe.cli("doc", "set", "widgets/keys-fixture/manifest.json", manifest);
  fixture = createServer((_req, reply) => {
    reply.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    reply.end(`<!doctype html><title>Keys page</title><h1>Fixture page</h1><script>${KEYS}</script>`);
  });
  await new Promise<void>((ok) => fixture.listen(0, "127.0.0.1", ok));
  fixtureUrl = `http://127.0.0.1:${(fixture.address() as { port: number }).port}`;
});

test.afterAll(() => {
  fixture?.close();
  axe.stop();
});

/** A native key press in the child view whose URL starts with `prefix`. */
const press = (app: ElectronApplication, prefix: string, keyCode: string, modifiers: ("meta" | "control")[] = []) =>
  app.evaluate(
    ({ webContents }, { prefix, keyCode, modifiers }) => {
      const wc = webContents.getAllWebContents().find((w) => w.getURL().startsWith(prefix));
      if (!wc) return false;
      wc.focus();
      for (const type of ["keyDown", "keyUp"] as const) wc.sendInputEvent({ type, keyCode, modifiers });
      return true;
    },
    { prefix, keyCode, modifiers },
  );
const keysSeen = (app: ElectronApplication, prefix: string) =>
  app.evaluate(
    async ({ webContents }, prefix) =>
      ((await webContents
        .getAllWebContents()
        .find((w) => w.getURL().startsWith(prefix))
        ?.executeJavaScript("window.__keys ?? []")) ?? []) as string[],
    prefix,
  );
type MenuHooks = { appMenu: { click(id: string): boolean; items(): { id: string; accelerator?: string }[] } };
const clickSettings = (app: ElectronApplication) =>
  app.evaluate(() => (globalThis as unknown as { __axeDesktop: MenuHooks }).__axeDesktop.appMenu.click("settings"));

const settings = (page: Page) => page.getByRole("dialog", { name: "Settings" });
const section = (page: Page) => settings(page).getByRole("navigation", { name: "Settings sections" }).locator("[aria-current]");

test("Settings… and Cmd/Ctrl+, open Settings from a focused pane and without a window", async () => {
  test.setTimeout(120_000);
  const app = await electron.launch({
    args: [resolve(import.meta.dirname, "../.."), ...(process.platform === "linux" ? ["--no-sandbox"] : [])],
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: join(axe.dir, "desktop-home"),
      DISPLAY: process.env.DISPLAY ?? "",
      XAUTHORITY: process.env.XAUTHORITY ?? "",
      AXE_SERVER: axe.url,
      AXE_TOKEN_FILE: join(axe.dir, "no-token"),
      AXE_DESKTOP_USER_DATA: mkdtempSync(join(tmpdir(), "axe-desktop-settings-key-")),
      AXE_DESKTOP_APP_MENU: "1",
      AXE_DESKTOP_TEST_HOOKS: "1",
    },
  });
  try {
    let page = await app.firstWindow();
    await expect(page.getByRole("button", { name: "Switch chat (current: cos)" })).toBeVisible({ timeout: 30_000 });
    // Without a window the app stays up here, as on macOS.
    await app.evaluate(({ app: a }) => {
      a.removeAllListeners("window-all-closed");
      a.on("window-all-closed", () => {});
    });
    const notNow = page.getByTestId("notify-offer").getByRole("button", { name: "Not now" });
    if (await notNow.isVisible().catch(() => false)) await notNow.click();
    const items = await app.evaluate(() => (globalThis as unknown as { __axeDesktop: MenuHooks }).__axeDesktop.appMenu.items());
    const ids = items.map((i) => i.id);
    expect(ids[ids.indexOf("check-for-updates") + 1]).toBe("settings");
    expect(items.find((i) => i.id === "settings")?.accelerator).toBe("CommandOrControl+,");

    // From a web page.
    await axe.api("POST", `/api/chats/${chatId}/messages`, { text: `The page is at [Fixture page](${fixtureUrl}/page).`, client: "test", actor: "bot:cos" });
    await page.getByRole("link", { name: "Fixture page" }).click({ modifiers: [mod] });
    const primary: ("meta" | "control")[] = [process.platform === "darwin" ? "meta" : "control"];
    const claims = async (prefix: string) => {
      await expect.poll(() => press(app, prefix, "X"), { timeout: 20_000 }).toBe(true);
      await expect.poll(async () => (await keysSeen(app, prefix)).length, { timeout: 10_000 }).toBeGreaterThan(0);
      const before = await keysSeen(app, prefix);
      expect(await press(app, prefix, ",", primary)).toBe(true);
      await expect(settings(page)).toBeVisible();
      expect(await keysSeen(app, prefix)).toEqual(before);
    };
    await claims(fixtureUrl);
    // The keyboard is in Settings: Esc closes it.
    await settings(page).getByRole("button", { name: "Voice" }).click();
    await page.keyboard.press("Escape");
    await expect(settings(page)).toBeHidden();

    // From a widget: the section shown last.
    await page.keyboard.press(`${mod}+K`);
    const box = page.getByRole("combobox");
    await box.fill("widget:keys");
    await expect(page.locator('#cmdk-list [role="option"] [data-label]')).toHaveText(["Keys Fixture"], { timeout: 15_000 });
    await box.press("Enter");
    await claims("axe-widget:");
    await expect(section(page)).toHaveText("Voice");
    await page.keyboard.press("Escape");
    await expect(settings(page)).toBeHidden();

    // Hidden: what closing the window does on macOS.
    const visible = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.isVisible() ?? false);
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].hide());
    await expect.poll(visible).toBe(false);
    expect(await clickSettings(app)).toBe(true);
    await expect.poll(visible).toBe(true);
    await expect(section(page)).toHaveText("Voice");

    // Gone: a new window, once it knows the section shown last.
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].destroy());
    await expect.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(0);
    const next = app.waitForEvent("window", { predicate: async (p) => (await p.evaluate(() => location.protocol).catch(() => "")) === "file:", timeout: 30_000 });
    expect(await clickSettings(app)).toBe(true);
    page = await next;
    await expect(section(page)).toHaveText("Voice", { timeout: 30_000 });
  } finally {
    await app.close();
  }
});
