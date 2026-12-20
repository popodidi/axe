/**
 * Real Electron end-to-end verification for Cmd-W / Ctrl-W closing the active
 * canvas pane without closing or hiding Axe Desktop:
 * - Native AppMenu (`File -> Close Pane` on `CommandOrControl+W`, `Close Window`
 *   on `Shift+CommandOrControl+W`, `Quit` preserved).
 * - Editable input focus suppression (chat composer).
 * - Modal suppression (Settings dialog).
 * - Focused child `WebContentsView` (`axe.browser`) closes only that pane with
 *   no double-handling and restores host focus.
 * - Zoomed pane + native menu dispatch closes zoomed pane and restores layout.
 * - Repeated shortcut closes down to empty canvas, and zero-pane shortcut is a
 *   clean no-op; the Electron BrowserWindow remains alive, visible, and open.
 *
 * Uses only synthetic local HTTP fixtures (no external network or internal hosts).
 * On headless Linux run under `xvfb-run -a`.
 */
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { createServer, type Server } from "node:http";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { LocalAxe } from "./axe-server";

const axe = new LocalAxe();
let fixtureServer: Server;
let fixtureUrl = "";
let chatId = 0;

const shotsDir = process.env.AXE_CLOSE_PANE_SHOTS_DIR || "";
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
  <p>Focused child WebContentsView close-pane verification.</p>
  <button id="focus-btn" type="button">Focus Inside View</button>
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

async function saveShot(app: ElectronApplication, page: Page, name: string) {
  if (!shotsDir) return;
  mkdirSync(shotsDir, { recursive: true });
  const captured = await app.evaluate(async ({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0];
    const mainImg = await win.webContents.capturePage();
    const mainSize = mainImg.getSize();
    const mainDataUrl = mainImg.toDataURL();
    const childViews = (
      win.contentView.children as unknown as {
        getBounds(): { x: number; y: number; width: number; height: number };
        webContents?: { id: number; capturePage(): Promise<Electron.NativeImage> };
      }[]
    ).filter((c) => c.webContents && c.webContents.id !== win.webContents.id);
    const children: { bounds: { x: number; y: number; width: number; height: number }; dataUrl: string }[] = [];
    for (const c of childViews) {
      const bounds = c.getBounds();
      if (bounds.width <= 0 || bounds.height <= 0) continue;
      try {
        const img = await c.webContents!.capturePage();
        children.push({ bounds, dataUrl: img.toDataURL() });
      } catch {
        // Skip transient capture error.
      }
    }
    return { mainDataUrl, mainSize, children };
  });
  const pngBase64 = await page.evaluate(async ({ mainDataUrl, mainSize, children }) => {
    const loadImg = (src: string) =>
      new Promise<HTMLImageElement>((res, rej) => {
        const i = new Image();
        i.onload = () => res(i);
        i.onerror = rej;
        i.src = src;
      });
    const canvas = document.createElement("canvas");
    canvas.width = mainSize.width;
    canvas.height = mainSize.height;
    const ctx = canvas.getContext("2d")!;
    ctx.drawImage(await loadImg(mainDataUrl), 0, 0, mainSize.width, mainSize.height);
    const dpr = mainSize.width / Math.max(1, window.innerWidth);
    for (const ch of children) {
      ctx.drawImage(
        await loadImg(ch.dataUrl),
        Math.round(ch.bounds.x * dpr),
        Math.round(ch.bounds.y * dpr),
        Math.round(ch.bounds.width * dpr),
        Math.round(ch.bounds.height * dpr),
      );
    }
    return canvas.toDataURL("image/png").replace(/^data:image\/png;base64,/, "");
  }, captured);
  writeFileSync(join(shotsDir, `${name}.png`), Buffer.from(pngBase64, "base64"));
}

async function assertWindowAlive(app: ElectronApplication) {
  const status = await app.evaluate(({ BrowserWindow }) => {
    const wins = BrowserWindow.getAllWindows();
    const w = wins[0];
    return {
      count: wins.length,
      destroyed: w ? w.isDestroyed() : true,
      visible: w ? w.isVisible() : false,
    };
  });
  expect(status).toEqual({ count: 1, destroyed: false, visible: true });
}

test.beforeAll(async () => {
  await axe.start();
  axe.cli("bot", "add", "cos");
  const chat = await axe.api<{ id: number }>("POST", "/api/chats/pair", { with: "cos" });
  chatId = chat.id;
  const alphaFile = join(axe.dir, "alpha.md");
  const betaFile = join(axe.dir, "beta.md");
  writeFileSync(alphaFile, "# Alpha\n\nFirst synthetic doc.\n");
  writeFileSync(betaFile, "# Beta\n\nSecond synthetic doc.\n");
  axe.cli("doc", "set", "notes/alpha.md", alphaFile, "-m", "seed alpha");
  axe.cli("doc", "set", "notes/beta.md", betaFile, "-m", "seed beta");
  const fx = await startFixtureServer();
  fixtureServer = fx.server;
  fixtureUrl = fx.url;
});

test.afterAll(async () => {
  if (fixtureServer) await new Promise<void>((r) => fixtureServer.close(() => r()));
  axe.stop();
});

test("Cmd/Ctrl-W and native File -> Close Pane close active panes (including child view) without closing Axe", async () => {
  const userData = mkdtempSync(join(tmpdir(), "axe-desktop-close-pane-"));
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
      AXE_DESKTOP_APP_MENU: "1",
      AXE_DESKTOP_TEST_HOOKS: "1",
    },
  });

  try {
    const page = await app.firstWindow();
    await expect(page.getByRole("button", { name: "Switch chat (current: cos)" })).toBeVisible({ timeout: 30_000 });

    // 1. Verify native AppMenu binds CommandOrControl+W to Close Pane (not role: "close").
    const menuItems = await app.evaluate(() => {
      const hooks = (globalThis as { __axeDesktop?: { appMenu?: { items(): { id: string; label: string; role?: string; accelerator?: string; enabled: boolean }[] } } }).__axeDesktop;
      return hooks?.appMenu?.items() ?? [];
    });
    expect(menuItems.find((i) => i.id === "close-active-pane")).toMatchObject({
      id: "close-active-pane",
      label: "Close Pane",
      accelerator: "CommandOrControl+W",
      enabled: true,
    });
    expect(menuItems.find((i) => i.id === "close-window")).toMatchObject({
      id: "close-window",
      label: "Close Window",
      accelerator: "Shift+CommandOrControl+W",
      enabled: true,
    });
    expect(menuItems.some((i) => i.role === "quit")).toBe(true);

    // 2. Post links for two docs and a synthetic browser URL, then open all three on the canvas.
    await axe.api("POST", `/api/chats/${chatId}/messages`, {
      text: `Open doc:notes/alpha.md and doc:notes/beta.md and ${fixtureUrl}/fixture`,
      client: "test",
      actor: "bot:cos",
    });

    const alphaChip = page.locator("article").getByRole("button", { name: /alpha\.md/i }).first();
    await expect(alphaChip).toBeVisible({ timeout: 15_000 });
    await alphaChip.click({ modifiers: [PRIMARY_MOD] });
    await expect(page.locator('[data-component-id="axe.doc"]')).toHaveCount(1, { timeout: 15_000 });

    const betaChip = page.locator("article").getByRole("button", { name: /beta\.md/i }).first();
    await betaChip.click({ modifiers: [PRIMARY_MOD] });
    await expect(page.locator('[data-component-id="axe.doc"]')).toHaveCount(2, { timeout: 15_000 });

    const webLink = page.locator("article a").filter({ hasText: `${fixtureUrl}/fixture` }).first();
    await webLink.click({ modifiers: [PRIMARY_MOD] });
    await expect(page.locator('[data-component-id="axe.browser"]')).toHaveCount(1, { timeout: 15_000 });
    await expect(page.locator("[data-pane-id]")).toHaveCount(3);
    await page.waitForTimeout(400);
    await saveShot(app, page, "01-three-panes-with-browser");

    // 3. Input focus guard: Cmd/Ctrl-W while focused in chat composer does NOT close any pane or window.
    const composer = page.getByRole("textbox", { name: "Message", exact: true });
    await composer.click();
    await composer.press(`${PRIMARY_MOD}+w`);
    await page.waitForTimeout(200);
    await expect(page.locator("[data-pane-id]")).toHaveCount(3);
    await assertWindowAlive(app);

    // 4. Modal suppression: open ⌘K search dialog, Cmd/Ctrl-W does NOT close pane or window.
    await page.getByTestId("chrome-search").click();
    await expect(page.getByTestId("cmdk")).toBeVisible({ timeout: 10_000 });
    await page.keyboard.press(`${PRIMARY_MOD}+w`);
    await page.waitForTimeout(200);
    await expect(page.locator("[data-pane-id]")).toHaveCount(3);
    await assertWindowAlive(app);
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("cmdk")).toHaveCount(0);

    // 5. Focused child WebContentsView: send native Cmd/Ctrl-W directly into the browser WebContentsView.
    const childSent = await app.evaluate(({ BrowserWindow }, mods) => {
      const win = BrowserWindow.getAllWindows()[0];
      const child = (
        win.contentView.children as unknown as {
          webContents?: Electron.WebContents;
        }[]
      ).find((c) => c.webContents && c.webContents.id !== win.webContents.id);
      if (!child?.webContents) return false;
      child.webContents.focus();
      child.webContents.sendInputEvent({ type: "keyDown", keyCode: "W", modifiers: mods });
      child.webContents.sendInputEvent({ type: "keyUp", keyCode: "W", modifiers: mods });
      return true;
    }, INPUT_MOD);
    expect(childSent).toBe(true);

    // Only the browser pane closes (no double-close); 2 doc panes remain and Axe stays alive/open.
    await expect(page.locator('[data-component-id="axe.browser"]')).toHaveCount(0, { timeout: 10_000 });
    await expect(page.locator("[data-pane-id]")).toHaveCount(2);
    await assertWindowAlive(app);
    await saveShot(app, page, "02-after-child-browser-closed");

    // Dismiss notification offer banner if shown so screenshots and pane headers are unobstructed.
    const notNow = page.getByTestId("notify-offer").getByRole("button", { name: "Not now" });
    if (await notNow.isVisible().catch(() => false)) {
      await notNow.click();
    }

    // 6. Zoom the focused pane (also verifies host focus returned after closing child view), then dispatch native File -> Close Pane.
    await page.keyboard.press(`${PRIMARY_MOD}+Shift+z`);
    await expect(page.locator("[data-zoomed]")).toHaveCount(1);
    const clicked = await app.evaluate(() => {
      const hooks = (globalThis as { __axeDesktop?: { appMenu?: { click(id: string): boolean } } }).__axeDesktop;
      return hooks?.appMenu?.click("close-active-pane") ?? false;
    });
    expect(clicked).toBe(true);
    await expect(page.locator("[data-zoomed]")).toHaveCount(0);
    await expect(page.locator("[data-pane-id]")).toHaveCount(1, { timeout: 10_000 });
    await assertWindowAlive(app);
    await saveShot(app, page, "03-after-zoomed-pane-closed");

    // 7. Close the last pane via keyboard shortcut: empty canvas appears and Axe stays alive/open.
    await page.locator("[data-pane-id]").first().click();
    await page.keyboard.press(`${PRIMARY_MOD}+w`);
    await expect(page.locator("[data-pane-id]")).toHaveCount(0, { timeout: 10_000 });
    await assertWindowAlive(app);
    await saveShot(app, page, "04-empty-canvas-window-alive");

    // 8. Repeated shortcut with zero panes: clean no-op, Axe still alive and open.
    await page.keyboard.press(`${PRIMARY_MOD}+w`);
    await page.waitForTimeout(250);
    await expect(page.locator("[data-pane-id]")).toHaveCount(0);
    await assertWindowAlive(app);
  } finally {
    await app.close();
  }
});
