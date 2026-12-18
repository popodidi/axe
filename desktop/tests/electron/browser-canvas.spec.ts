/**
 * Actual Electron end-to-end acceptance for Phase 2 (`axe.browser` preset,
 * Main-managed isolated `WebContentsView`, host policy, modal occlusion,
 * session reuse/isolation, and full link routing).
 *
 * Uses only synthetic local HTTP fixtures (no external network, no internal URLs).
 * Needs a display: on headless Linux run under `xvfb-run -a`.
 */
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { createServer, type Server } from "node:http";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { LocalAxe } from "./axe-server";

const axe = new LocalAxe();
let fixtureServer: Server;
let fixtureUrl = "";
let chatId = 0;

const shotsDir = process.env.AXE_BROWSER_SHOTS_DIR || "";
async function snap(page: Page, name: string) {
  if (!shotsDir) return;
  mkdirSync(shotsDir, { recursive: true });
  await page.screenshot({ path: join(shotsDir, `${name}.png`) });
}

function startFixtureServer(): Promise<{ server: Server; url: string }> {
  return new Promise((res, rej) => {
    const server = createServer((req, reply) => {
      const u = new URL(req.url ?? "/", "http://127.0.0.1");
      if (u.pathname === "/frame-denied") {
        reply.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "x-frame-options": "DENY",
          "content-security-policy": "frame-ancestors 'none'",
          "set-cookie": "axe_fixture_session=profile_cookie_ok; Path=/; SameSite=Lax",
        });
        reply.end(`<!doctype html><html><head><title>Frame Denied Fixture</title></head>
          <body style="font-family:sans-serif;padding:20px;background:#111;color:#eee">
            <h1 id="heading">Frame Denied OK</h1>
            <p id="cookie-out"></p>
            <a id="anchor-link" href="#section-2">Jump to Section 2</a>
            <div style="height:400px"></div>
            <h2 id="section-2">Section 2</h2>
            <script>document.getElementById('cookie-out').textContent = document.cookie;</script>
          </body></html>`);
        return;
      }
      if (u.pathname === "/session-check") {
        reply.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        reply.end(`<!doctype html><html><head><title>Session Check</title></head>
          <body style="font-family:sans-serif;padding:20px;background:#111;color:#eee">
            <h1 id="cookie-hdr">${req.headers.cookie ?? "none"}</h1>
          </body></html>`);
        return;
      }
      if (u.pathname === "/redirect") {
        reply.writeHead(302, { location: "/redirected" });
        reply.end();
        return;
      }
      if (u.pathname === "/redirected") {
        reply.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        reply.end(`<!doctype html><html><head><title>Redirected Target</title></head>
          <body style="font-family:sans-serif;padding:20px;background:#111;color:#eee"><h1>Arrived via Redirect</h1></body></html>`);
        return;
      }
      if (u.pathname === "/popup-target") {
        reply.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        reply.end(`<!doctype html><html><head><title>Popup Sibling</title></head>
          <body style="font-family:sans-serif;padding:20px;background:#111;color:#eee"><h1>Opened as Sibling Pane</h1></body></html>`);
        return;
      }
      if (u.pathname === "/slow") {
        setTimeout(() => {
          reply.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          reply.end(`<!doctype html><html><head><title>Slow Fixture</title></head><body><h1>Loaded After Delay</h1></body></html>`);
        }, 350);
        return;
      }
      reply.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      reply.end(`<!doctype html><html><head><title>Default Fixture</title></head><body><h1>Fixture Root</h1></body></html>`);
    });
    server.on("error", rej);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as { port: number };
      res({ server, url: `http://127.0.0.1:${addr.port}` });
    });
  });
}

async function launchElectron(userData: string): Promise<{ app: ElectronApplication; page: Page }> {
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
  const page = await app.firstWindow();
  await expect(page.getByRole("button", { name: "Switch chat (current: cos)" })).toBeVisible({ timeout: 30_000 });
  return { app, page };
}

test.beforeAll(async () => {
  await axe.start();
  axe.cli("bot", "add", "cos");
  const chat = await axe.api<{ id: number }>("POST", "/api/chats/pair", { with: "cos" });
  chatId = chat.id;
  const started = await startFixtureServer();
  fixtureServer = started.server;
  fixtureUrl = started.url;
});

test.afterAll(async () => {
  fixtureServer?.close();
  axe.stop();
});

test("axe.browser: frame-denied HTTP, redirects, isolation, policy, popups, occlusion, zoom, resize, narrow, cleanup, and link routing", async () => {
  const userData = mkdtempSync(join(tmpdir(), "axe-desktop-browser-e2e-"));
  const { app, page } = await launchElectron(userData);
  await app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0].setSize(1440, 900);
  });

  try {
    // Seed a chat message containing ordinary web URLs, a redirect URL, an unreachable error URL, and an expired tunnel ref.
    await axe.api("POST", `/api/chats/${chatId}/messages`, {
      text: [
        `Open [Frame Denied](${fixtureUrl}/frame-denied)`,
        `and [Session Check](${fixtureUrl}/session-check)`,
        `and [Redirected](${fixtureUrl}/redirect)`,
        `and [Slow Page](${fixtureUrl}/slow)`,
        `and [Broken Page](http://127.0.0.1:1/unreachable)`,
        `and [Expired POC](tunnel:expired-poc)`,
      ].join(" "),
      client: "test",
      actor: "bot:cos",
    });

    // Switch companion to Full-Area Chat and type a draft to verify full-chat -> side preservation.
    await page.keyboard.press("ControlOrMeta+Shift+F");
    await expect(page.getByTestId("hud")).toHaveAttribute("data-form", "full");
    const composer = page.getByLabel("Message", { exact: true });
    await composer.fill("keep my draft intact");

    // 1. Click first HTTP link from Full-Area Chat -> switches to Side Chat preserving draft & opens pane 1 (fill).
    await page.getByRole("link", { name: "Frame Denied" }).click();
    await expect(page.getByTestId("hud")).toHaveAttribute("data-form", "side");
    await expect(composer).toHaveText("keep my draft intact");
    await expect(page.locator('[data-component-id="axe.browser"]')).toHaveCount(1);
    const notNow = page.getByTestId("notify-offer").getByRole("button", { name: "Not now" });
    if (await notNow.isVisible().catch(() => false)) {
      await notNow.click();
    }

    // Wait for real WebContentsView to attach and finish loading the X-Frame-Options: DENY page.
    await expect
      .poll(async () => {
        return app.evaluate(() => {
          const hooks = (globalThis as { __axeDesktop?: { browserViews?: { inspect(): { views: { attached: boolean; loading: boolean; url: string }[] } } } }).__axeDesktop;
          const v = hooks?.browserViews?.inspect().views[0];
          return v ? { attached: v.attached, loading: v.loading, url: v.url } : null;
        });
      }, { timeout: 15_000 })
      .toMatchObject({ attached: true, loading: false, url: `${fixtureUrl}/frame-denied` });

    // Verify inside the actual child WebContentsView:
    // - Frame-denied HTML actually rendered
    // - External web has ZERO hub/privileged IPC (`window.axe`, `require`, `process` all undefined)
    // - WebPreferences enforce sandbox + contextIsolation + nodeIntegration:false + profile partition
    const childCheck = await app.evaluate(async ({ BrowserWindow, session }) => {
      const win = BrowserWindow.getAllWindows()[0];
      const hooks = (globalThis as { __axeDesktop?: { browserViews?: { inspect(): { views: { partition: string }[] } } } }).__axeDesktop;
      const expectedPartition = hooks?.browserViews?.inspect().views[0]?.partition ?? "";
      const children = (win.contentView.children as unknown as {
        webContents?: {
          id: number;
          session: Electron.Session;
          executeJavaScript(code: string): Promise<unknown>;
          getLastWebPreferences(): Record<string, unknown>;
        };
      }[]).filter((c) => c.webContents && c.webContents.id !== win.webContents.id);
      const child = children[0];
      const prefs = child.webContents!.getLastWebPreferences();
      const dom = await child.webContents!.executeJavaScript(`({
        heading: document.getElementById('heading')?.textContent,
        axe: typeof window.axe,
        require: typeof window.require,
        process: typeof window.process,
        cookie: document.cookie
      })`);
      return {
        childCount: children.length,
        sandbox: prefs.sandbox,
        contextIsolation: prefs.contextIsolation,
        nodeIntegration: prefs.nodeIntegration,
        partition: expectedPartition,
        isolatedFromDefault: child.webContents!.session !== session.defaultSession,
        matchesPartitionSession: child.webContents!.session === session.fromPartition(expectedPartition),
        dom,
      };
    });
    expect(childCheck.childCount).toBe(1);
    expect(childCheck.sandbox).toBe(true);
    expect(childCheck.contextIsolation).toBe(true);
    expect(childCheck.nodeIntegration).toBe(false);
    expect(String(childCheck.partition)).toMatch(/^persist:axe-browser-/);
    expect(childCheck.isolatedFromDefault).toBe(true);
    expect(childCheck.matchesPartitionSession).toBe(true);
    expect(childCheck.dom).toMatchObject({
      heading: "Frame Denied OK",
      axe: "undefined",
      require: "undefined",
      process: "undefined",
    });
    expect(String((childCheck.dom as { cookie: string }).cookie)).toContain("axe_fixture_session=profile_cookie_ok");

    // In-page #anchor navigation stays inside the same pane without creating a new pane.
    await app.evaluate(async ({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows()[0];
      const child = (win.contentView.children as unknown as {
        webContents?: { id: number; executeJavaScript(code: string): Promise<unknown> };
      }[]).find((c) => c.webContents && c.webContents.id !== win.webContents.id);
      await child!.webContents!.executeJavaScript(`document.getElementById('anchor-link').click()`);
    });
    await expect
      .poll(async () => {
        return app.evaluate(() => {
          const hooks = (globalThis as { __axeDesktop?: { browserViews?: { inspect(): { views: { url: string }[] } } } }).__axeDesktop;
          return hooks?.browserViews?.inspect().views[0]?.url ?? "";
        });
      })
      .toContain("#section-2");
    await expect(page.locator('[data-component-id="axe.browser"]')).toHaveCount(1);

    // 2. Click second link (Session Check) -> opens right split AND reuses the same profile session cookie!
    await page.getByRole("link", { name: "Session Check" }).click();
    await expect(page.locator('[data-component-id="axe.browser"]')).toHaveCount(2);
    await expect
      .poll(async () => {
        return app.evaluate(async ({ BrowserWindow }) => {
          const children = BrowserWindow.getAllWindows()[0].contentView.children as unknown as {
            webContents: { getURL(): string; executeJavaScript(code: string): Promise<string> };
          }[];
          const second = children.find((c) => c.webContents.getURL().includes("/session-check"));
          if (!second) return "";
          return second.webContents.executeJavaScript(`document.getElementById('cookie-hdr')?.textContent ?? ''`);
        });
      }, { timeout: 15_000 })
      .toContain("axe_fixture_session=profile_cookie_ok");

    // Verify a different profile partition is strictly isolated (has no cookie from Profile A).
    const otherPartitionCookies = await app.evaluate(async ({ session }, url) => {
      const other = session.fromPartition("persist:axe-browser-other-profile");
      return (await other.cookies.get({ url })).length;
    }, fixtureUrl);
    expect(otherPartitionCookies).toBe(0);

    await snap(page, "01-browser-split-dark");

    // 3. Redirected URL -> opens bottom split and lands on /redirected.
    await page.getByRole("link", { name: "Redirected" }).click();
    await expect(page.locator('[data-component-id="axe.browser"]')).toHaveCount(3);
    await expect
      .poll(async () => {
        return app.evaluate((_e, expected) => {
          const hooks = (globalThis as { __axeDesktop?: { browserViews?: { inspect(): { views: { url: string; loading: boolean }[] } } } }).__axeDesktop;
          return hooks?.browserViews?.inspect().views.some((v) => v.url === expected && !v.loading);
        }, `${fixtureUrl}/redirected`);
      }, { timeout: 15_000 })
      .toBe(true);

    // 4. Safe window.open from embedded page is denied natively (still 1 BrowserWindow) AND routed to a sibling canvas pane.
    await app.evaluate(async ({ BrowserWindow }, target) => {
      const win = BrowserWindow.getAllWindows()[0];
      const child = (win.contentView.children as unknown as {
        webContents?: { id: number; executeJavaScript(code: string): Promise<unknown> };
      }[]).find((c) => c.webContents && c.webContents.id !== win.webContents.id);
      // Also attempt an unsafe popup (must be blocked, not opened).
      await child!.webContents!.executeJavaScript(`window.open('javascript:void(0)', '_blank'); window.open(${JSON.stringify(target)}, '_blank');`);
    }, `${fixtureUrl}/popup-target`);
    await expect(page.locator('[data-component-id="axe.browser"]')).toHaveCount(4);
    const windowCount = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length);
    expect(windowCount).toBe(1);

    // 5. Blocked scheme in address bar shows blocked notice and does not navigate.
    const firstAddr = page.locator('[data-component-id="axe.browser"] input[aria-label="Address"]').first();
    await firstAddr.click();
    await firstAddr.fill("file:///etc/passwd");
    await firstAddr.press("Enter");
    await expect(page.locator('[data-testid^="browser-blocked-"]').first()).toContainText(/Blocked disallowed scheme/i);

    // 6. Zoom control updates real WebContentsView zoomFactor.
    const zoomIn = page.locator('[data-component-id="axe.browser"] button[aria-label="Zoom in"]').first();
    await zoomIn.click();
    await expect(page.locator('[data-testid^="browser-zoom-"]').first()).toHaveText("110%");
    const realZoom = await app.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows()[0];
      const child = (win.contentView.children as unknown as {
        webContents?: { id: number; getZoomFactor(): number };
      }[]).find((c) => c.webContents && c.webContents.id !== win.webContents.id);
      return Math.round(child!.webContents!.getZoomFactor() * 100);
    });
    expect(realZoom).toBe(110);

    // 7. Modal occlusion guard: opening ⌘K hides/detaches all native WebContentsViews; closing restores them.
    await page.getByTestId("chrome-search").click();
    await expect(page.getByTestId("cmdk-panel")).toBeVisible();
    await expect
      .poll(async () => {
        return app.evaluate(({ BrowserWindow }) => {
          const win = BrowserWindow.getAllWindows()[0];
          const hooks = (globalThis as { __axeDesktop?: { browserViews?: { inspect(): { occluded: boolean } } } }).__axeDesktop;
          const childCount = (win.contentView.children as unknown as { webContents?: { id: number } }[]).filter(
            (c) => c.webContents && c.webContents.id !== win.webContents.id,
          ).length;
          return { occluded: hooks?.browserViews?.inspect().occluded, attachedCount: childCount };
        });
      })
      .toEqual({ occluded: true, attachedCount: 0 });
    await snap(page, "02-modal-occlusion-cmdk");

    await page.keyboard.press("Escape");
    await expect(page.getByTestId("cmdk-panel")).toBeHidden();
    await expect
      .poll(async () => {
        return app.evaluate(({ BrowserWindow }) => {
          const win = BrowserWindow.getAllWindows()[0];
          const hooks = (globalThis as { __axeDesktop?: { browserViews?: { inspect(): { occluded: boolean } } } }).__axeDesktop;
          const childCount = (win.contentView.children as unknown as { webContents?: { id: number } }[]).filter(
            (c) => c.webContents && c.webContents.id !== win.webContents.id,
          ).length;
          return { occluded: hooks?.browserViews?.inspect().occluded, attachedCount: childCount };
        });
      })
      .toEqual({ occluded: false, attachedCount: 4 });

    // 8. RC consent dialog occlusion: a pending RC consent prompt detaches all native WebContentsViews; clearing restores them.
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0].webContents.send("axe:rc-drive", {
        leases: [],
        driver: null,
        watcher: null,
        prompt: {
          id: "rcp-999",
          kind: "write",
          run: 1,
          bot: "cos",
          reason: "verify consent dialog is never obscured by WebContentsView",
          detail: "set companion.form=side",
        },
        lastChange: null,
        takenOver: null,
      });
    });
    await expect(page.getByTestId("rc-consent-dialog")).toBeVisible();
    await expect
      .poll(async () => {
        return app.evaluate(({ BrowserWindow }) => {
          const win = BrowserWindow.getAllWindows()[0];
          const hooks = (globalThis as { __axeDesktop?: { browserViews?: { inspect(): { occluded: boolean } } } }).__axeDesktop;
          const childCount = (win.contentView.children as unknown as { webContents?: { id: number } }[]).filter(
            (c) => c.webContents && c.webContents.id !== win.webContents.id,
          ).length;
          return { occluded: hooks?.browserViews?.inspect().occluded, attachedCount: childCount };
        });
      })
      .toEqual({ occluded: true, attachedCount: 0 });
    await snap(page, "02b-consent-occlusion");

    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0].webContents.send("axe:rc-drive", {
        leases: [],
        driver: null,
        watcher: null,
        prompt: null,
        lastChange: null,
        takenOver: null,
      });
    });
    await expect(page.getByTestId("rc-consent-dialog")).toBeHidden();
    await expect
      .poll(async () => {
        return app.evaluate(({ BrowserWindow }) => {
          const win = BrowserWindow.getAllWindows()[0];
          const hooks = (globalThis as { __axeDesktop?: { browserViews?: { inspect(): { occluded: boolean } } } }).__axeDesktop;
          const childCount = (win.contentView.children as unknown as { webContents?: { id: number } }[]).filter(
            (c) => c.webContents && c.webContents.id !== win.webContents.id,
          ).length;
          return { occluded: hooks?.browserViews?.inspect().occluded, attachedCount: childCount };
        });
      })
      .toEqual({ occluded: false, attachedCount: 4 });

    // 9. Error state (unreachable URL) shows in-pane error card with Retry & Open in Browser fallback.
    await page.getByRole("link", { name: "Broken Page" }).click();
    await expect(page.getByTestId("canvas-workspace")).toHaveAttribute("data-pane-count", "5");
    await expect(page.locator('[data-testid^="browser-error-"]').first()).toBeVisible({ timeout: 15_000 });
    await snap(page, "03-browser-error-state");

    // 10. Expired/missing POC tunnel ref shows read-only expired POC state with zero Extend/write UI.
    await page.getByRole("link", { name: "Expired POC" }).click();
    await expect(page.getByTestId("canvas-workspace")).toHaveAttribute("data-pane-count", "6");
    await expect(page.locator('[data-testid^="browser-expired-"]').first()).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole("button", { name: /extend/i })).toHaveCount(0);
    await snap(page, "03b-expired-poc");

    // 11. Narrow window fallback switches to focused-pane switcher pills and attaches at most 1 native view.
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0].setSize(700, 620);
    });
    await expect(page.getByTestId("canvas-narrow-switcher")).toBeVisible();
    await snap(page, "04-narrow-switcher");

    // Restore window size and test close cleanup: closing all browser panes destroys every WebContentsView.
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0].setSize(1440, 900);
    });
    while ((await page.getByTestId("canvas-workspace").count()) > 0) {
      await page.locator('button[title="Close pane (⌘W)"]').first().click();
    }
    await expect
      .poll(async () => {
        return app.evaluate(() => {
          const hooks = (globalThis as { __axeDesktop?: { browserViews?: { inspect(): { views: unknown[] } } } }).__axeDesktop;
          return hooks?.browserViews?.inspect().views.length ?? -1;
        });
      })
      .toBe(0);
  } finally {
    await app.close();
  }
});
