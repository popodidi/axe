/**
 * A browser pane survives a profile reactivation (task 4205). Retry on the
 * activation banner, a daemon restart or a Desktop core upgrade disconnects
 * the client, and Main drops every native view then; the pane, still on the
 * canvas, must mount a fresh one instead of staying blank or "paused". Then,
 * with the side chat open and a local-node failure banner showing (nothing
 * covers the canvas), the page stays attached and painted.
 *
 * Synthetic local fixture only. Composite screenshots (window + child views)
 * go to `AXE_BROWSER_SHOTS_DIR` when set. Headless Linux: `xvfb-run -a`.
 */
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { createServer, type Server } from "node:http";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { LocalAxe } from "./axe-server";

const axe = new LocalAxe();
let fixture: Server;
let fixtureUrl = "";
let chatId = 0;
const shotsDir = process.env.AXE_BROWSER_SHOTS_DIR || "";

/** Attached child views (the window's own contents excluded) and how many paint more than one colour. */
async function childViews(app: ElectronApplication, page: Page, shot?: string) {
  const captured = await app.evaluate(async ({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0];
    const main = await win.webContents.capturePage();
    const kids = (win.contentView.children as unknown as { getBounds(): Electron.Rectangle; webContents?: Electron.WebContents }[]).filter(
      (c) => c.webContents && c.webContents.id !== win.webContents.id,
    );
    const out: { bounds: Electron.Rectangle; dataUrl: string; colors: number }[] = [];
    for (const c of kids) {
      const bounds = c.getBounds();
      if (bounds.width <= 0 || bounds.height <= 0) continue;
      let img: Electron.NativeImage;
      try {
        img = await c.webContents!.capturePage();
      } catch {
        // Transient Viz surface error while a view (re)attaches: count it unpainted, the caller polls.
        out.push({ bounds, dataUrl: "", colors: 0 });
        continue;
      }
      const bmp = img.toBitmap();
      const colors = new Set<number>();
      const step = Math.max(1, Math.floor(bmp.length / 4 / 2000));
      for (let i = 0; i < bmp.length / 4 && colors.size < 4; i += step) colors.add((bmp[i * 4] << 16) | (bmp[i * 4 + 1] << 8) | bmp[i * 4 + 2]);
      out.push({ bounds, dataUrl: img.toDataURL(), colors: colors.size });
    }
    return { main: main.toDataURL(), size: main.getSize(), out };
  });
  if (shotsDir && shot) {
    mkdirSync(shotsDir, { recursive: true });
    const png = await page.evaluate(async ({ main, size, out }) => {
      const load = (src: string) =>
        new Promise<HTMLImageElement>((res, rej) => {
          const i = new Image();
          i.onload = () => res(i);
          i.onerror = rej;
          i.src = src;
        });
      const canvas = document.createElement("canvas");
      canvas.width = size.width;
      canvas.height = size.height;
      const ctx = canvas.getContext("2d")!;
      ctx.drawImage(await load(main), 0, 0, size.width, size.height);
      const dpr = size.width / Math.max(1, window.innerWidth);
      for (const c of out.filter((o) => o.dataUrl)) ctx.drawImage(await load(c.dataUrl), c.bounds.x * dpr, c.bounds.y * dpr, c.bounds.width * dpr, c.bounds.height * dpr);
      return canvas.toDataURL("image/png").replace(/^data:image\/png;base64,/, "");
    }, captured);
    writeFileSync(join(shotsDir, `${shot}.png`), Buffer.from(png, "base64"));
  }
  return { attached: captured.out.length, painted: captured.out.filter((c) => c.colors >= 2).length };
}

test.beforeAll(async () => {
  await axe.start();
  axe.cli("bot", "add", "cos");
  chatId = (await axe.api<{ id: number }>("POST", "/api/chats/pair", { with: "cos" })).id;
  fixture = createServer((_req, reply) => {
    reply.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    reply.end(`<!doctype html><html><head><title>Reconnect Fixture</title></head>
      <body style="font-family:system-ui,sans-serif;margin:0;padding:32px;background:#0d1117;color:#e6edf3">
        <h1 style="margin:0 0 8px">Fixture page</h1><p style="color:#8b949e">Rendered in a native WebContentsView.</p>
      </body></html>`);
  });
  await new Promise<void>((res) => fixture.listen(0, "127.0.0.1", () => res()));
  fixtureUrl = `http://127.0.0.1:${(fixture.address() as { port: number }).port}`;
});

test.afterAll(() => {
  fixture?.close();
  axe.stop();
});

test("a browser pane remounts after the client reconnects and stays attached under the node banner", async () => {
  const userData = mkdtempSync(join(tmpdir(), "axe-desktop-reconnect-e2e-"));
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
  try {
    const page = await app.firstWindow();
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0].setSize(1440, 900);
    });
    await expect(page.getByRole("button", { name: "Switch chat (current: cos)" })).toBeVisible({ timeout: 30_000 });
    // First-run notification offer is a real overlay over the canvas: dismiss it.
    const notNow = page.getByRole("button", { name: "Not now" });
    if (await notNow.isVisible().catch(() => false)) await notNow.click();

    await axe.api("POST", `/api/chats/${chatId}/messages`, {
      text: `The page is at [Fixture page](${fixtureUrl}/page).`,
      client: "test",
      actor: "bot:cos",
    });
    const mod = process.platform === "darwin" ? "Meta" : "Control";
    await page.getByRole("link", { name: "Fixture page" }).click({ modifiers: [mod] });
    await expect(page.locator('[data-component-id="axe.browser"]')).toHaveCount(1);
    await expect(page.getByTestId("hud")).toHaveAttribute("data-form", "side");
    await expect.poll(async () => (await childViews(app, page)).painted, { timeout: 15_000 }).toBe(1);
    await childViews(app, page, "1-before-reconnect");

    // Retry on the banner reactivates the same profile: the client disconnects
    // (Main drops every view) and reconnects.
    const activeId = await page.evaluate(async () => {
      const w = window as unknown as { axe: { getProfiles(): Promise<{ activation: { activeId: string } }> } };
      return (await w.axe.getProfiles()).activation.activeId;
    });
    await page.evaluate((id) => (window as unknown as { axe: { switchProfile(id: string): Promise<unknown> } }).axe.switchProfile(id), activeId);
    await expect.poll(async () => (await childViews(app, page)).painted, { timeout: 15_000 }).toBe(1);

    // The owner's state: the local node failed to start, its banner at the top,
    // the side chat open, nothing over the canvas.
    await app.evaluate(() => {
      const hooks = (globalThis as unknown as { __axeDesktop: { activator: { set(p: object): void } } }).__axeDesktop;
      hooks.activator.set({ node: "failed", error: "Local node: axe node exited (status 1); see /tmp/axe-desktop/profiles/local/node/log" });
    });
    await expect(page.getByTestId("activation")).toContainText("axe node exited");
    await page.waitForTimeout(500);
    const after = await childViews(app, page, "2-after-reconnect-node-banner");
    expect(after).toEqual({ attached: 1, painted: 1 });
    await expect(page.locator('[data-component-id="axe.browser"]').getByText("Browser view paused while overlay is active")).toHaveCount(0);

    // A covering dialog (⌘K) still detaches the page; closing it reattaches.
    await page.getByTestId("chrome-search").click();
    await expect(page.getByTestId("cmdk-panel")).toBeVisible();
    await expect.poll(async () => (await childViews(app, page)).attached).toBe(0);
    await childViews(app, page, "3-cmdk-detaches");
    await page.keyboard.press("Escape");
    await expect.poll(async () => (await childViews(app, page)).painted, { timeout: 15_000 }).toBe(1);
    await childViews(app, page, "4-cmdk-closed-reattached");

    // The owner's exact symptom: a reconnect while the pane is detached (here
    // under ⌘K) left "Browser view paused while overlay is active" for good.
    await page.getByTestId("chrome-search").click();
    await expect.poll(async () => (await childViews(app, page)).attached).toBe(0);
    await page.evaluate((id) => (window as unknown as { axe: { switchProfile(id: string): Promise<unknown> } }).axe.switchProfile(id), activeId);
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("cmdk-panel")).toBeHidden();
    await expect.poll(async () => (await childViews(app, page)).painted, { timeout: 15_000 }).toBe(1);
    await expect(page.locator('[data-component-id="axe.browser"]').getByText("Browser view paused while overlay is active")).toHaveCount(0);
    await childViews(app, page, "5-reconnect-under-overlay-reattached");
  } finally {
    await app.close();
  }
});
