/**
 * Real Electron end-to-end check for Cmd+1..9 / Ctrl+1..9 switching canvas
 * workspace tabs through Main `before-input-event` (task 4249):
 * - Single tab (tab rail hidden): a clean no-op.
 * - Host window with the chat composer focused: Cmd+N selects the Nth tab,
 *   Cmd+9 the last, an out-of-range number does nothing, and the composer
 *   receives no digit.
 * - Focused browser child `WebContentsView`: Cmd+N switches tabs and the page
 *   never sees the key.
 *
 * Uses only synthetic local HTTP fixtures (no external network or internal
 * hosts). On headless Linux run under `xvfb-run -a`. Set
 * AXE_SELECT_TAB_SHOTS_DIR to keep a video of the host window.
 */
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { createServer, type Server } from "node:http";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { LocalAxe } from "./axe-server";

const axe = new LocalAxe();
let fixtureServer: Server;
let fixtureUrl = "";
let chatId = 0;

const shotsDir = process.env.AXE_SELECT_TAB_SHOTS_DIR || "";
const PRIMARY_MOD = process.platform === "darwin" ? "Meta" : "Control";
const INPUT_MOD: ("meta" | "control")[] = process.platform === "darwin" ? ["meta"] : ["control"];

function startFixtureServer(): Promise<{ server: Server; url: string }> {
  return new Promise((res, rej) => {
    const server = createServer((_req, reply) => {
      reply.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      reply.end(`<!doctype html>
<html>
<head><title>Synthetic Fixture</title></head>
<body style="margin:0;padding:24px;background:#1d2433;color:#f4f7ff;font-family:system-ui,sans-serif">
  <h1>Synthetic Browser Fixture</h1>
  <p>Keys seen by this page: <span id="keys">none</span></p>
  <script>
    window.__keys = [];
    addEventListener("keydown", (e) => {
      window.__keys.push(e.key);
      document.getElementById("keys").textContent = window.__keys.join(" ");
    });
  </script>
</body>
</html>`);
    });
    server.on("error", rej);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") return rej(new Error("no address"));
      res({ server, url: `http://127.0.0.1:${addr.port}` });
    });
  });
}

/** Sends a real native key chord into the host window (`target: "host"`) or the focused browser child view. */
async function chord(app: ElectronApplication, keyCode: string, target: "host" | "browser", mods: string[] = INPUT_MOD) {
  const ok = await app.evaluate(
    ({ BrowserWindow, webContents }, { keyCode, target, mods }) => {
      const win = BrowserWindow.getAllWindows()[0];
      const wc =
        target === "host"
          ? win.webContents
          : webContents.getAllWebContents().find((w) => w.id !== win.webContents.id && w.getURL().startsWith("http://127.0.0.1:"));
      if (!wc) return false;
      if (target === "browser") wc.focus();
      const modifiers = mods as Electron.InputEvent["modifiers"];
      wc.sendInputEvent({ type: "keyDown", keyCode, modifiers });
      wc.sendInputEvent({ type: "char", keyCode, modifiers });
      wc.sendInputEvent({ type: "keyUp", keyCode, modifiers });
      return true;
    },
    { keyCode, target, mods },
  );
  expect(ok).toBe(true);
}

async function browserPage(app: ElectronApplication): Promise<{ focused: boolean; keys: string[] } | null> {
  return app.evaluate(async ({ BrowserWindow, webContents }) => {
    const win = BrowserWindow.getAllWindows()[0];
    const wc = webContents.getAllWebContents().find((w) => w.id !== win.webContents.id && w.getURL().startsWith("http://127.0.0.1:"));
    if (!wc) return null;
    return { focused: wc.isFocused(), keys: (await wc.executeJavaScript("window.__keys ?? []")) as string[] };
  });
}

function tabs(page: Page) {
  return page.locator('[role="tab"][data-tab-id]');
}

async function expectActive(page: Page, index: number) {
  await expect(tabs(page).nth(index)).toHaveAttribute("aria-selected", "true", { timeout: 5_000 });
}

test.beforeAll(async () => {
  await axe.start();
  axe.cli("bot", "add", "cos");
  const chat = await axe.api<{ id: number }>("POST", "/api/chats/pair", { with: "cos" });
  chatId = chat.id;
  const alphaFile = join(axe.dir, "alpha.md");
  writeFileSync(alphaFile, "# Alpha\n\nFirst synthetic doc.\n");
  axe.cli("doc", "set", "notes/alpha.md", alphaFile, "-m", "seed alpha");
  const fx = await startFixtureServer();
  fixtureServer = fx.server;
  fixtureUrl = fx.url;
});

test.afterAll(async () => {
  if (fixtureServer) await new Promise<void>((r) => fixtureServer.close(() => r()));
  axe.stop();
});

test("Cmd/Ctrl+1..9 switch canvas tabs from the composer and from a focused browser pane", async () => {
  const userData = mkdtempSync(join(tmpdir(), "axe-desktop-select-tab-"));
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
    ...(shotsDir ? { recordVideo: { dir: shotsDir, size: { width: 1280, height: 860 } } } : {}),
  });

  try {
    const page = await app.firstWindow();
    await expect(page.getByRole("button", { name: "Switch chat (current: cos)" })).toBeVisible({ timeout: 30_000 });
    const notNow = page.getByTestId("notify-offer").getByRole("button", { name: "Not now" });
    if (await notNow.isVisible().catch(() => false)) await notNow.click();

    // 1. One tab, rail hidden: Cmd+1 / Cmd+2 / Cmd+9 are clean no-ops.
    await expect(tabs(page)).toHaveCount(0);
    for (const k of ["1", "2", "9"]) await chord(app, k, "host");
    await page.waitForTimeout(200);
    await expect(tabs(page)).toHaveCount(0);
    await expect(page.getByTestId("canvas-empty")).toBeVisible();

    // 2. Three tabs: 1 = browser fixture, 2 = alpha.md, 3 = the cos chat (⌘T picks in ⌘K before a tab exists).
    await axe.api("POST", `/api/chats/${chatId}/messages`, {
      text: `Open doc:notes/alpha.md and ${fixtureUrl}/fixture`,
      client: "test",
      actor: "bot:cos",
    });
    const webLink = page.locator("article a").filter({ hasText: `${fixtureUrl}/fixture` }).first();
    await expect(webLink).toBeVisible({ timeout: 15_000 });
    await webLink.click({ modifiers: [PRIMARY_MOD] });
    await expect(page.locator('[data-component-id="axe.browser"]')).toHaveCount(1, { timeout: 15_000 });
    await expect.poll(async () => (await browserPage(app)) !== null, { timeout: 10_000 }).toBe(true);
    await chord(app, "T", "host");
    await expect(page.locator('[data-testid="cmdk-panel"][data-new-tab-intent]')).toBeVisible();
    await page.getByRole("combobox").fill("doc:notes/alpha.md");
    await expect(page.getByRole("option", { name: /alpha/i }).first()).toBeVisible({ timeout: 15_000 });
    await page.getByRole("combobox").press("Enter");
    await expect(tabs(page)).toHaveCount(2);
    await expect(page.locator('[data-tab-id][data-active] [data-component-id="axe.doc"]')).toHaveCount(1, { timeout: 15_000 });
    await chord(app, "T", "host");
    await expect(page.locator('[data-testid="cmdk-panel"][data-new-tab-intent]')).toBeVisible();
    await page.locator('[role="option"]', { hasText: "cos" }).first().click();
    await expect(tabs(page)).toHaveCount(3);
    await expectActive(page, 2);
    await expect(tabs(page).first()).toHaveAttribute("title", /\((⌘|Ctrl\+)1\)$/);

    // 3. Composer focused: Cmd+1 / Cmd+2 / Cmd+9 switch; Cmd+5 does nothing; no digit is typed.
    const composer = page.getByTestId("hud-card").getByRole("textbox", { name: "Message", exact: true });
    await composer.click();
    await chord(app, "1", "host");
    await expectActive(page, 0);
    await page.waitForTimeout(300);
    await composer.click();
    await chord(app, "2", "host");
    await expectActive(page, 1);
    await page.waitForTimeout(300);
    await composer.click();
    await chord(app, "9", "host");
    await expectActive(page, 2);
    await page.waitForTimeout(300);
    await composer.click();
    await chord(app, "5", "host");
    await page.waitForTimeout(300);
    await expectActive(page, 2);
    await expect(tabs(page)).toHaveCount(3);
    await expect(composer).toHaveText("");

    // 4. Focus inside the browser pane (Tab 1): Cmd+2 and Cmd+9 switch, and the page never sees them.
    await chord(app, "1", "host");
    await expectActive(page, 0);
    await page.waitForTimeout(300);
    await chord(app, "X", "browser", []);
    await expect.poll(async () => (await browserPage(app))?.keys ?? [], { timeout: 5_000 }).toEqual(["x"]);
    expect((await browserPage(app))?.focused).toBe(true);
    await chord(app, "2", "browser");
    await expectActive(page, 1);
    await page.waitForTimeout(300);
    await chord(app, "1", "host");
    await expectActive(page, 0);
    await page.waitForTimeout(300);
    await chord(app, "9", "browser");
    await expectActive(page, 2);
    await page.waitForTimeout(300);
    expect((await browserPage(app))?.keys).toEqual(["x"]);

    // Cmd+B / Cmd+Shift+B still work next to the tab keys.
    await chord(app, "B", "host");
    await expect(composer).toBeHidden({ timeout: 5_000 });
    await chord(app, "B", "host");
    await expect(composer).toBeVisible({ timeout: 5_000 });
  } finally {
    await app.close();
  }
});
