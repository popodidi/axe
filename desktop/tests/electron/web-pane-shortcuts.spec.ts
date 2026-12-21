/**
 * Real Electron end-to-end check for app shortcuts pressed inside a focused
 * canvas web page (task 4282): the page is a native child `WebContentsView`,
 * so its keys never reach the renderer unless Main claims them.
 * - Cmd+K (Ctrl+K) opens the ⌘K palette, ready to type, and the page never
 *   sees the key.
 * - Cmd+L (Ctrl+L) focuses and selects the pane's address field; typing plus
 *   Enter navigates and hands the keyboard back to the page; Escape returns
 *   focus to the page.
 * - A chord the app does not claim (Cmd+E) still reaches the page.
 *
 * Uses only synthetic local HTTP fixtures (no external network or internal
 * hosts). On headless Linux run under `xvfb-run -a`. Set
 * AXE_WEB_PANE_SHOTS_DIR to keep window captures and a video of the host.
 */
import { _electron as electron, expect, test, type ElectronApplication } from "@playwright/test";
import { createServer, type Server } from "node:http";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { LocalAxe } from "./axe-server";

const axe = new LocalAxe();
let fixtureServer: Server;
let fixtureUrl = "";
let chatId = 0;

const shotsDir = process.env.AXE_WEB_PANE_SHOTS_DIR || "";
const PRIMARY_MOD = process.platform === "darwin" ? "Meta" : "Control";
const INPUT_MOD: ("meta" | "control")[] = process.platform === "darwin" ? ["meta"] : ["control"];

function startFixtureServer(): Promise<{ server: Server; url: string }> {
  return new Promise((res, rej) => {
    const server = createServer((req, reply) => {
      const second = (req.url ?? "").startsWith("/second");
      reply.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      reply.end(`<!doctype html>
<html>
<head><title>${second ? "Second Fixture" : "Web Pane Fixture"}</title></head>
<body style="margin:0;padding:24px;background:#1d2433;color:#f4f7ff;font-family:system-ui,sans-serif">
  <h1>${second ? "Second page" : "Synthetic web pane"}</h1>
  <p>Keys seen by this page: <span id="keys">none</span></p>
  <script>
    window.__keys = [];
    addEventListener("keydown", (e) => {
      if (["Meta", "Control", "Shift", "Alt"].includes(e.key)) return;
      window.__keys.push((e.metaKey || e.ctrlKey ? "mod+" : "") + e.key.toLowerCase());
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

/** Sends a real native key chord into the focused browser child view. */
async function pageChord(app: ElectronApplication, keyCode: string, mods: string[] = INPUT_MOD) {
  const ok = await app.evaluate(
    ({ BrowserWindow, webContents }, { keyCode, mods }) => {
      const win = BrowserWindow.getAllWindows()[0];
      const wc = webContents.getAllWebContents().find((w) => w.id !== win.webContents.id && w.getURL().startsWith("http://127.0.0.1:"));
      if (!wc) return false;
      wc.focus();
      const modifiers = mods as Electron.InputEvent["modifiers"];
      wc.sendInputEvent({ type: "keyDown", keyCode, modifiers });
      wc.sendInputEvent({ type: "char", keyCode, modifiers });
      wc.sendInputEvent({ type: "keyUp", keyCode, modifiers });
      return true;
    },
    { keyCode, mods },
  );
  expect(ok).toBe(true);
}

async function webPage(app: ElectronApplication): Promise<{ focused: boolean; hostFocused: boolean; url: string; keys: string[] } | null> {
  return app.evaluate(async ({ BrowserWindow, webContents }) => {
    const win = BrowserWindow.getAllWindows()[0];
    const wc = webContents.getAllWebContents().find((w) => w.id !== win.webContents.id && w.getURL().startsWith("http://127.0.0.1:"));
    if (!wc) return null;
    return {
      focused: wc.isFocused(),
      hostFocused: win.webContents.isFocused(),
      url: wc.getURL(),
      keys: (await wc.executeJavaScript("window.__keys ?? []")) as string[],
    };
  });
}

/** Window (and, with `withPage`, web page) captures when AXE_WEB_PANE_SHOTS_DIR is
 * set: a window capture may leave the native page blank, and a page paused
 * under ⌘K never finishes its own capture. */
async function shot(app: ElectronApplication, name: string, withPage = true) {
  if (!shotsDir) return;
  const pngs = await app.evaluate(async ({ BrowserWindow, webContents }, withPage) => {
    const win = BrowserWindow.getAllWindows()[0];
    const wc = webContents.getAllWebContents().find((w) => w.id !== win.webContents.id && w.getURL().startsWith("http://127.0.0.1:"));
    return {
      window: (await win.capturePage()).toPNG().toString("base64"),
      page: wc && withPage ? (await wc.capturePage()).toPNG().toString("base64") : "",
    };
  }, withPage);
  writeFileSync(join(shotsDir, `${name}.png`), Buffer.from(pngs.window, "base64"));
  if (pngs.page) writeFileSync(join(shotsDir, `${name}-page.png`), Buffer.from(pngs.page, "base64"));
}

test.beforeAll(async () => {
  await axe.start();
  axe.cli("bot", "add", "cos");
  const chat = await axe.api<{ id: number }>("POST", "/api/chats/pair", { with: "cos" });
  chatId = chat.id;
  const fx = await startFixtureServer();
  fixtureServer = fx.server;
  fixtureUrl = fx.url;
});

test.afterAll(async () => {
  if (fixtureServer) await new Promise<void>((r) => fixtureServer.close(() => r()));
  axe.stop();
});

test("Cmd/Ctrl+K and Cmd/Ctrl+L work while a canvas web page has focus", async () => {
  const userData = mkdtempSync(join(tmpdir(), "axe-desktop-web-pane-keys-"));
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

    // Open the fixture in a canvas web pane and put the keyboard in the page.
    await axe.api("POST", `/api/chats/${chatId}/messages`, { text: `Open ${fixtureUrl}/fixture`, client: "test", actor: "bot:cos" });
    const webLink = page.locator("article a").filter({ hasText: `${fixtureUrl}/fixture` }).first();
    await expect(webLink).toBeVisible({ timeout: 15_000 });
    await webLink.click({ modifiers: [PRIMARY_MOD] });
    await expect(page.locator('[data-component-id="axe.browser"]')).toHaveCount(1, { timeout: 15_000 });
    await expect.poll(async () => (await webPage(app))?.url ?? "", { timeout: 10_000 }).toContain("/fixture");
    await pageChord(app, "X", []);
    await expect.poll(async () => (await webPage(app))?.keys ?? [], { timeout: 5_000 }).toEqual(["x"]);
    expect((await webPage(app))?.focused).toBe(true);

    // Cmd+K: the palette opens with its search field focused; the page never sees K.
    await pageChord(app, "K");
    const search = page.getByRole("combobox");
    await expect(page.getByTestId("cmdk-panel")).toBeVisible({ timeout: 5_000 });
    await expect(search).toBeFocused();
    await expect.poll(async () => (await webPage(app))?.hostFocused, { timeout: 5_000 }).toBe(true);
    await page.keyboard.type("cos");
    await expect(search).toHaveValue("cos");
    await expect(page.getByRole("option", { name: /cos/ }).first()).toBeVisible();
    await shot(app, "1-cmd-k-from-page", false);
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("cmdk-panel")).toBeHidden();

    // Cmd+L: the address field takes focus with its text selected.
    await pageChord(app, "X", []);
    await expect.poll(async () => (await webPage(app))?.focused, { timeout: 5_000 }).toBe(true);
    await pageChord(app, "L");
    const address = page.getByRole("textbox", { name: "Address" });
    const expectSelected = async () => {
      await expect(address).toBeFocused({ timeout: 5_000 });
      await expect
        .poll(() => address.evaluate((el: HTMLInputElement) => el.value.length > 0 && el.selectionStart === 0 && el.selectionEnd === el.value.length))
        .toBe(true);
    };
    await expectSelected();
    await shot(app, "2-cmd-l-from-page");

    // Escape returns the keyboard to the page.
    await page.keyboard.press("Escape");
    await expect.poll(async () => (await webPage(app))?.focused, { timeout: 5_000 }).toBe(true);
    await expect(address).not.toBeFocused();

    // Cmd+L, type a URL, Enter: the pane navigates and the page has the keyboard.
    await pageChord(app, "L");
    await expectSelected();
    await page.keyboard.type(`${fixtureUrl}/second`);
    await page.keyboard.press("Enter");
    await expect.poll(async () => (await webPage(app))?.url ?? "", { timeout: 10_000 }).toContain("/second");
    await expect.poll(async () => (await webPage(app))?.focused, { timeout: 5_000 }).toBe(true);
    await shot(app, "3-navigated");

    // A chord the app does not claim still reaches the page; K and L never did.
    await pageChord(app, "E");
    await expect.poll(async () => (await webPage(app))?.keys ?? [], { timeout: 5_000 }).toEqual(["mod+e"]);
  } finally {
    await app.close();
  }
});
