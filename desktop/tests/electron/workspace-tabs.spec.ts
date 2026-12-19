/**
 * Real Electron end-to-end verification for Canvas Workspace Tabs, Four-Edge
 * Tab Rails, native Cmd/Ctrl-T & Cmd/Ctrl-W shortcuts, native child
 * `WebContentsView` hide/show across tab switches without reload, and Cmd-K
 * Owner Routing Amendment (chat3 #1443).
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
let fixtureLoadCount = 0;
let chatId = 0;

const galleryDir = process.env.AXE_CAPTURE_GALLERY_DIR || "";
const PRIMARY_MOD = process.platform === "darwin" ? "Meta" : "Control";
const INPUT_MOD: ("meta" | "control")[] = process.platform === "darwin" ? ["meta"] : ["control"];

function startFixtureServer(): Promise<{ server: Server; url: string }> {
  return new Promise((res, rej) => {
    const server = createServer((_req, reply) => {
      fixtureLoadCount++;
      reply.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      reply.end(`<!doctype html>
<html>
<head><title>Synthetic Preview</title></head>
<body style="margin:0;padding:24px;background:#1d2433;color:#f4f7ff;font-family:system-ui,sans-serif">
  <h1>Synthetic Browser Pane</h1>
  <p>Load count: ${fixtureLoadCount}</p>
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
  if (!galleryDir) return;
  mkdirSync(galleryDir, { recursive: true });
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
  writeFileSync(join(galleryDir, `${name}.png`), Buffer.from(pngBase64, "base64"));
}

async function attachedChildViewCount(app: ElectronApplication): Promise<number> {
  return app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0];
    return (
      win.contentView.children as unknown as {
        getBounds(): { width: number; height: number };
        webContents?: { id: number };
      }[]
    ).filter((c) => c.webContents && c.webContents.id !== win.webContents.id && c.getBounds().width > 0).length;
  });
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
  axe.cli("bot", "add", "ops");
  axe.cli("bot", "add", "cos");
  await axe.api<{ id: number }>("POST", "/api/chats/pair", { with: "ops" });
  const chat = await axe.api<{ id: number }>("POST", "/api/chats/pair", { with: "cos" });
  chatId = chat.id;
  const alphaFile = join(axe.dir, "alpha.md");
  const betaFile = join(axe.dir, "beta.md");
  writeFileSync(alphaFile, "# Architecture Overview\n\nSynthetic document for Tab 1.\n");
  writeFileSync(betaFile, "# Release Checklist\n\nSynthetic document for Tab 2.\n");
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

test("workspace tabs, four-edge rails, native Cmd-T/Cmd-W, child view hiding without reload, and Cmd-K routing", async () => {
  const userData = mkdtempSync(join(tmpdir(), "axe-desktop-tabs-"));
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

    // 1. Verify native File menu includes New Tab (Cmd/Ctrl+T) and Close Pane (Cmd/Ctrl+W).
    const menuItems = await app.evaluate(() => {
      const hooks = (globalThis as { __axeDesktop?: { appMenu?: { items(): { id: string; label: string; accelerator?: string; enabled: boolean }[] } } }).__axeDesktop;
      return hooks?.appMenu?.items() ?? [];
    });
    expect(menuItems.find((i) => i.id === "new-tab")).toMatchObject({
      id: "new-tab",
      label: "New Tab",
      accelerator: "CommandOrControl+T",
      enabled: true,
    });
    expect(menuItems.find((i) => i.id === "close-active-pane")).toMatchObject({
      id: "close-active-pane",
      label: "Close Pane",
      accelerator: "CommandOrControl+W",
      enabled: true,
    });

    // 2. Send a message with a doc ref and browser URL, then click both to populate Tab 1 with a split tree.
    await axe.api("POST", `/api/chats/${chatId}/messages`, {
      client: "headless_cli",
      text: `Review doc:notes/alpha.md and preview ${fixtureUrl} alongside doc:notes/beta.md`,
    });
    await expect(page.getByRole("button", { name: /Architecture Overview|notes\/alpha\.md/ }).first()).toBeVisible({ timeout: 15_000 });
    await page.getByRole("button", { name: /Architecture Overview|notes\/alpha\.md/ }).first().click();
    await expect(page.locator('[data-component-id="axe.doc"]')).toBeVisible({ timeout: 15_000 });
    const notifyOffer = page.getByTestId("notify-offer");
    if (await notifyOffer.isVisible().catch(() => false)) {
      await notifyOffer.getByRole("button", { name: /Not now|Dismiss/i }).click();
    }

    await page.getByRole("link", { name: fixtureUrl }).first().click();
    await expect(page.locator('[data-component-id="axe.browser"]')).toBeVisible({ timeout: 15_000 });
    await expect.poll(() => attachedChildViewCount(app), { timeout: 10_000 }).toBe(1);
    await expect.poll(() => fixtureLoadCount, { timeout: 5_000 }).toBeGreaterThanOrEqual(1);
    const loadsAfterTab1 = fixtureLoadCount;

    // 3. Press native Cmd/Ctrl-T -> creates & selects blank Tab 2, hides Tab 1's native WebContentsView without destroying/reloading it!
    await app.evaluate(({ BrowserWindow }, mods) => {
      const w = BrowserWindow.getAllWindows()[0];
      w.webContents.sendInputEvent({ type: "keyDown", keyCode: "T", modifiers: mods });
      w.webContents.sendInputEvent({ type: "keyUp", keyCode: "T", modifiers: mods });
    }, INPUT_MOD);

    await expect(page.locator('[role="tab"][data-tab-id]')).toHaveCount(2);
    await expect(page.getByTestId("canvas-empty")).toBeVisible({ timeout: 5_000 });
    await expect.poll(() => attachedChildViewCount(app), { timeout: 5_000 }).toBe(0);

    // Open beta.md in Tab 2 so both tabs are populated.
    await page.getByRole("button", { name: /Release Checklist|notes\/beta\.md/ }).first().click();
    await expect(page.locator('[data-testid="canvas-workspace"] [data-component-id="axe.doc"]')).toBeVisible({ timeout: 10_000 });

    // Switch back to Tab 1 -> browser WebContentsView re-attaches WITHOUT reloading!
    const tab1Btn = page.locator('[role="tab"][data-tab-id]').first();
    await tab1Btn.click();
    await expect.poll(() => attachedChildViewCount(app), { timeout: 5_000 }).toBe(1);
    expect(fixtureLoadCount).toBe(loadsAfterTab1);

    // 4. Capture Light & Dark screenshots across all 4 rail placements + left/right collapse/expand.
    await saveShot(app, page, "01-light-rail-top");

    const setRailPos = async (edge: "top" | "left" | "right" | "bottom") => {
      await page.getByTestId("canvas-tab-rail-position").click();
      await page.getByTestId(`canvas-rail-pos-${edge}`).click();
      await expect(page.getByTestId("canvas-tab-rail")).toHaveAttribute("data-placement", edge);
    };

    await setRailPos("left");
    await page.waitForTimeout(320);
    await saveShot(app, page, "02-light-rail-left-expanded");

    await page.getByTestId("canvas-tab-rail-collapse").click();
    await expect(page.getByTestId("canvas-tab-rail")).toHaveAttribute("data-collapsed", "");
    await page.waitForTimeout(320);
    await saveShot(app, page, "03-light-rail-left-collapsed");

    await page.getByTestId("canvas-tab-rail-collapse").click();
    await expect(page.getByTestId("canvas-tab-rail")).not.toHaveAttribute("data-collapsed", "");
    await setRailPos("right");
    await page.waitForTimeout(320);
    await saveShot(app, page, "04-light-rail-right-expanded");

    await page.getByTestId("canvas-tab-rail-collapse").click();
    await page.waitForTimeout(320);
    await saveShot(app, page, "05-light-rail-right-collapsed");

    await page.getByTestId("canvas-tab-rail-collapse").click();
    await setRailPos("bottom");
    await page.waitForTimeout(320);
    await saveShot(app, page, "06-light-rail-bottom");

    // Switch to Dark theme and capture top + left collapsed.
    await page.getByTestId("chrome-theme").click();
    await setRailPos("top");
    await page.waitForTimeout(250);
    await saveShot(app, page, "07-dark-rail-top");

    await setRailPos("left");
    await page.getByTestId("canvas-tab-rail-collapse").click();
    await page.waitForTimeout(320);
    await saveShot(app, page, "08-dark-rail-left-collapsed");

    // Return to Top rail in Dark theme for Cmd-K routing screenshots.
    await page.getByTestId("canvas-tab-rail-collapse").click();
    await setRailPos("top");
    await page.waitForTimeout(200);

    // 5. Cmd-K Owner Routing Amendment: plain click on `ops` switches main chat without creating a tab;
    //    Cmd/Ctrl-click on `ops` creates a new canvas tab with axe.chat!
    const tabCountBefore = await page.locator('[role="tab"][data-tab-id]').count();
    await page.keyboard.press(`${PRIMARY_MOD}+k`);
    await expect(page.getByTestId("cmdk")).toBeVisible();
    await expect(page.getByTestId("cmdk-footer")).toContainText("Open in chat");
    await page.waitForTimeout(300);
    await saveShot(app, page, "09-dark-cmdk-routing-hint");

    await page.locator('[role="option"]', { hasText: "ops" }).first().click();
    await expect(page.getByRole("button", { name: "Switch chat (current: ops)" })).toBeVisible({ timeout: 5_000 });
    expect(await page.locator('[role="tab"][data-tab-id]').count()).toBe(tabCountBefore);

    // Cmd/Ctrl-click on `cos` in Cmd-K opens a NEW canvas tab with axe.chat while keeping main chat on `ops`!
    await page.keyboard.press(`${PRIMARY_MOD}+k`);
    await expect(page.getByTestId("cmdk")).toBeVisible();
    await page.locator('[role="option"]', { hasText: "cos" }).first().click({ modifiers: [PRIMARY_MOD] });
    await expect.poll(() => page.locator('[role="tab"][data-tab-id]').count(), { timeout: 5_000 }).toBe(tabCountBefore + 1);
    await expect(page.getByRole("button", { name: "Switch chat (current: ops)" })).toBeVisible();
    await saveShot(app, page, "10-cmdk-new-tab-chat");

    // 6. Native Cmd/Ctrl-W (outside editable composer) closes focused pane -> empty tab -> selects neighbor, and never closes Axe.
    await page.locator('[data-testid^="pane-header-"]').last().click();
    await app.evaluate(({ BrowserWindow }, mods) => {
      const w = BrowserWindow.getAllWindows()[0];
      w.webContents.sendInputEvent({ type: "keyDown", keyCode: "W", modifiers: mods });
      w.webContents.sendInputEvent({ type: "keyUp", keyCode: "W", modifiers: mods });
    }, INPUT_MOD);
    await expect(page.getByTestId("canvas-empty")).toBeVisible({ timeout: 5_000 });

    // Second Cmd/Ctrl-W on empty tab closes that empty tab and selects neighbor.
    await app.evaluate(({ BrowserWindow }, mods) => {
      const w = BrowserWindow.getAllWindows()[0];
      w.webContents.sendInputEvent({ type: "keyDown", keyCode: "W", modifiers: mods });
      w.webContents.sendInputEvent({ type: "keyUp", keyCode: "W", modifiers: mods });
    }, INPUT_MOD);
    await expect.poll(() => page.locator('[role="tab"][data-tab-id]').count(), { timeout: 5_000 }).toBe(tabCountBefore);

    await assertWindowAlive(app);
  } finally {
    await app.close();
  }
});
