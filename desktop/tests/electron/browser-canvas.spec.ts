/**
 * Actual Electron end-to-end acceptance for Phase 2 (`axe.browser` preset,
 * Main-managed isolated `WebContentsView`, host policy, modal occlusion,
 * session reuse/isolation, and full link routing).
 *
 * Uses only synthetic local HTTP fixtures (no external network, no internal URLs).
 * Composites main window + attached child `WebContentsView` surfaces via Electron
 * `capturePage()` so rendered screenshots prove real loaded page visibility.
 * Needs a display: on headless Linux run under `xvfb-run -a`.
 */
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { createServer, type Server } from "node:http";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { LocalAxe } from "./axe-server";
import { dismissOffer } from "./dismiss-offer";

const axe = new LocalAxe();
let fixtureServer: Server;
let fixtureUrl = "";
let chatId = 0;

const shotsDir = process.env.AXE_BROWSER_SHOTS_DIR || "";

/**
 * Captures a true composited screenshot of the Electron window:
 * `win.webContents.capturePage()` (chrome, split layout, side chat, modals)
 * plus every attached child `WebContentsView`'s `webContents.capturePage()`
 * painted at its exact `getBounds()` DIP coordinates.
 * Also returns per-child pixel diversity counts so tests verify real painted content.
 */
async function captureComposite(
  app: ElectronApplication,
  page: Page,
  name?: string,
): Promise<{ childCount: number; nonBlankChildren: number }> {
  const captured = await app.evaluate(async ({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0];
    const mainImg = await win.webContents.capturePage();
    const mainSize = mainImg.getSize();
    const mainDataUrl = mainImg.toDataURL();

    const childViews = (win.contentView.children as unknown as {
      getBounds(): { x: number; y: number; width: number; height: number };
      webContents?: {
        id: number;
        capturePage(): Promise<Electron.NativeImage>;
      };
    }[]).filter((c) => c.webContents && c.webContents.id !== win.webContents.id);

    const children: { bounds: { x: number; y: number; width: number; height: number }; dataUrl: string; distinctColors: number }[] = [];
    for (const c of childViews) {
      const bounds = c.getBounds();
      if (bounds.width <= 0 || bounds.height <= 0) continue;
      let img: Electron.NativeImage;
      try {
        img = await c.webContents!.capturePage();
      } catch {
        // Transient Viz surface error during resize/reattach; caller can poll.
        continue;
      }
      const bmp = img.toBitmap();
      const colors = new Set<number>();
      // Sample up to ~2000 pixels across the bitmap to verify non-blank painted content.
      const totalPixels = Math.floor(bmp.length / 4);
      const step = Math.max(1, Math.floor(totalPixels / 2000));
      for (let i = 0; i < totalPixels; i += step) {
        const o = i * 4;
        const rgb = (bmp[o] << 16) | (bmp[o + 1] << 8) | bmp[o + 2];
        colors.add(rgb);
        if (colors.size >= 12) break;
      }
      children.push({ bounds, dataUrl: img.toDataURL(), distinctColors: colors.size });
    }
    return { mainDataUrl, mainSize, children };
  });

  if (shotsDir && name) {
    mkdirSync(shotsDir, { recursive: true });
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
      const mainImg = await loadImg(mainDataUrl);
      ctx.drawImage(mainImg, 0, 0, mainSize.width, mainSize.height);
      const dpr = mainSize.width / Math.max(1, window.innerWidth);
      for (const ch of children) {
        const cImg = await loadImg(ch.dataUrl);
        ctx.drawImage(
          cImg,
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

  return {
    childCount: captured.children.length,
    nonBlankChildren: captured.children.filter((c) => c.distinctColors >= 2).length,
  };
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
          <body style="font-family:system-ui,sans-serif;padding:24px;margin:0;background:#161b22;color:#e6edf3">
            <div style="display:inline-block;padding:4px 10px;border-radius:6px;background:#1f6feb;color:#fff;font-size:12px;font-weight:600">X-Frame-Options: DENY</div>
            <h1 id="heading" style="margin:14px 0 8px;font-size:22px">Frame Denied OK</h1>
            <p style="color:#8b949e;font-size:13px;margin:0 0 12px">Rendered inside an isolated Electron WebContentsView (zero hub/privileged IPC).</p>
            <p id="cookie-out" style="font-family:monospace;font-size:12px;padding:8px 10px;border-radius:6px;background:#0d1117;border:1px solid #30363d"></p>
            <a id="anchor-link" href="#section-2" style="color:#58a6ff;font-size:13px">Jump to Section 2</a>
            <div style="height:400px"></div>
            <h2 id="section-2">Section 2</h2>
            <script>document.getElementById('cookie-out').textContent = 'Cookie: ' + document.cookie;</script>
          </body></html>`);
        return;
      }
      if (u.pathname === "/session-check") {
        reply.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        reply.end(`<!doctype html><html><head><title>Session Check</title></head>
          <body style="font-family:system-ui,sans-serif;padding:24px;margin:0;background:#161b22;color:#e6edf3">
            <div style="display:inline-block;padding:4px 10px;border-radius:6px;background:#238636;color:#fff;font-size:12px;font-weight:600">Profile Partition Reuse</div>
            <h1 style="margin:14px 0 8px;font-size:22px">Shared Session Verified</h1>
            <p id="cookie-hdr" style="font-family:monospace;font-size:12px;padding:8px 10px;border-radius:6px;background:#0d1117;border:1px solid #30363d">${req.headers.cookie ?? "none"}</p>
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
          <body style="font-family:system-ui,sans-serif;padding:24px;margin:0;background:#161b22;color:#e6edf3">
            <div style="display:inline-block;padding:4px 10px;border-radius:6px;background:#8957e5;color:#fff;font-size:12px;font-weight:600">302 Redirect</div>
            <h1 style="margin:14px 0 8px;font-size:22px">Arrived via Redirect</h1>
          </body></html>`);
        return;
      }
      if (u.pathname === "/popup-target") {
        reply.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        reply.end(`<!doctype html><html><head><title>Popup Sibling</title></head>
          <body style="font-family:system-ui,sans-serif;padding:24px;margin:0;background:#161b22;color:#e6edf3">
            <h1 style="margin:0;font-size:20px">Opened as Sibling Pane</h1>
          </body></html>`);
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
  await dismissOffer(app);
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
    // Set explicit Dark theme first for dark-mode visual acceptance.
    await page.evaluate(() =>
      (window as unknown as { axe: { setAppSettings(p: unknown): Promise<unknown> } }).axe.setAppSettings({ theme: "dark" }),
    );
    await expect(page.locator("html")).not.toHaveAttribute("data-theme", "light");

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

    // Companion starts in visible side chat; switch to full-area chat to verify full -> side on link click.
    await expect(page.getByTestId("hud")).toHaveAttribute("data-form", "side");
    await page.getByTestId("chrome-chat-layout").click();
    await expect(page.getByTestId("hud")).toHaveAttribute("data-form", "full");
    const composer = page.getByLabel("Message", { exact: true });
    await composer.fill("keep my draft intact");

    // 1. Cmd/Ctrl-click first HTTP link from Full-Area Chat -> switches to Side Chat preserving draft & opens pane 1 (fill).
    const mod = process.platform === "darwin" ? "Meta" : "Control";
    await page.getByRole("link", { name: "Frame Denied" }).click({ modifiers: [mod] });
    await expect(page.getByTestId("hud")).toHaveAttribute("data-form", "side");
    await expect(composer).toHaveText("keep my draft intact");
    await expect(page.locator('[data-widget-id="axe.browser"]')).toHaveCount(1);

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
    // - WebPreferences enforce sandbox + contextIsolation + nodeIntegration:false + isolated profile partition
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

    // Real Electron native browser WebContentsView focus + shortcut verification (task 4095):
    // 1. Focus a text input inside the native child WebContentsView and type plain "\" -> stays in browser input, chat stays side.
    const typedValue = await app.evaluate(async ({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows()[0];
      const child = (win.contentView.children as unknown as {
        webContents?: {
          id: number;
          focus(): void;
          sendInputEvent(ev: Record<string, unknown>): void;
          executeJavaScript(code: string): Promise<unknown>;
        };
      }[]).find((c) => c.webContents && c.webContents.id !== win.webContents.id)!;
      const wc = child.webContents!;
      wc.focus();
      await wc.executeJavaScript(`(() => {
        const inp = document.createElement('input');
        inp.id = 'shortcut-probe';
        document.body.appendChild(inp);
        inp.focus();
      })()`);
      wc.sendInputEvent({ type: "keyDown", keyCode: "b" });
      wc.sendInputEvent({ type: "char", keyCode: "b" });
      wc.sendInputEvent({ type: "keyUp", keyCode: "b" });
      await new Promise((r) => setTimeout(r, 80));
      return wc.executeJavaScript(`document.getElementById('shortcut-probe')?.value ?? ''`);
    });
    expect(typedValue).toBe("b");
    await expect(page.getByTestId("hud")).toHaveAttribute("data-form", "side");

    // 2. Send native Cmd+B (macOS) / Ctrl+B (Linux/Win) to the focused child WebContentsView -> hides side chat (side -> hidden).
    await app.evaluate(async ({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows()[0];
      const child = (win.contentView.children as unknown as {
        webContents?: { id: number; focus(): void; sendInputEvent(ev: Record<string, unknown>): void };
      }[]).find((c) => c.webContents && c.webContents.id !== win.webContents.id)!;
      const mod = process.platform === "darwin" ? "meta" : "control";
      child.webContents!.focus();
      child.webContents!.sendInputEvent({ type: "keyDown", keyCode: "B", modifiers: [mod] });
      child.webContents!.sendInputEvent({ type: "keyUp", keyCode: "B", modifiers: [mod] });
    });
    await expect(page.getByTestId("hud")).toHaveAttribute("data-form", "hidden");

    // 3. Send native Cmd+B / Ctrl+B again while child WebContentsView is focused -> reopens side chat with composer focused.
    await app.evaluate(async ({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows()[0];
      const child = (win.contentView.children as unknown as {
        webContents?: { id: number; focus(): void; sendInputEvent(ev: Record<string, unknown>): void };
      }[]).find((c) => c.webContents && c.webContents.id !== win.webContents.id)!;
      const mod = process.platform === "darwin" ? "meta" : "control";
      child.webContents!.focus();
      child.webContents!.sendInputEvent({ type: "keyDown", keyCode: "B", modifiers: [mod] });
      child.webContents!.sendInputEvent({ type: "keyUp", keyCode: "B", modifiers: [mod] });
    });
    await expect(page.getByTestId("hud")).toHaveAttribute("data-form", "side");
    await expect(composer).toBeFocused();
    await expect(composer).toHaveText("keep my draft intact");

    // 4. Send native Cmd+Shift+B / Ctrl+Shift+B while child WebContentsView is focused -> expands to full, then back to side.
    await app.evaluate(async ({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows()[0];
      const child = (win.contentView.children as unknown as {
        webContents?: { id: number; focus(): void; sendInputEvent(ev: Record<string, unknown>): void };
      }[]).find((c) => c.webContents && c.webContents.id !== win.webContents.id)!;
      const mod = process.platform === "darwin" ? "meta" : "control";
      child.webContents!.focus();
      child.webContents!.sendInputEvent({ type: "keyDown", keyCode: "B", modifiers: [mod, "shift"] });
      child.webContents!.sendInputEvent({ type: "keyUp", keyCode: "B", modifiers: [mod, "shift"] });
    });
    await expect(page.getByTestId("hud")).toHaveAttribute("data-form", "full");
    await page.keyboard.press(process.platform === "darwin" ? "Meta+Shift+KeyB" : "Control+Shift+KeyB");
    await expect(page.getByTestId("hud")).toHaveAttribute("data-form", "side");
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
    await expect(page.locator('[data-widget-id="axe.browser"]')).toHaveCount(1);

    // 2. Cmd/Ctrl-click second link (Session Check) -> opens right split AND reuses the same profile session cookie!
    await page.getByRole("link", { name: "Session Check" }).click({ modifiers: [mod] });
    await expect(page.locator('[data-widget-id="axe.browser"]')).toHaveCount(2);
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

    // Verify unified single-row header density, zero horizontal overflow, no zoom +/- chrome,
    // and WebContentsView bounds aligned directly below the unified header.
    const layoutMetrics = await page.evaluate(() => {
      const panes = [...document.querySelectorAll('[data-widget-id="axe.browser"]')];
      const headers = panes.map((p) => p.querySelector("header")!);
      const toolbars = [...document.querySelectorAll('header [role="toolbar"][aria-label="Browser navigation"]')];
      return {
        toolbarCount: toolbars.length,
        maxHeaderHeight: Math.max(...headers.map((h) => Math.round(h.getBoundingClientRect().height))),
        anyHorizontalOverflow: panes.some((p) => p.scrollWidth > p.clientWidth + 1),
        zoomButtons: document.querySelectorAll('[data-widget-id="axe.browser"] button[aria-label="Zoom in"], [data-widget-id="axe.browser"] button[aria-label="Zoom out"]').length,
        firstHeaderBottom: Math.round(headers[0].getBoundingClientRect().bottom),
      };
    });
    expect(layoutMetrics.toolbarCount).toBe(2);
    expect(layoutMetrics.maxHeaderHeight).toBeLessThanOrEqual(40);
    expect(layoutMetrics.anyHorizontalOverflow).toBe(false);
    expect(layoutMetrics.zoomButtons).toBe(0);

    // Confirm real WebContentsView bounds start right below the unified header.
    const firstBounds = await app.evaluate(() => {
      const hooks = (globalThis as { __axeDesktop?: { browserViews?: { inspect(): { views: { bounds: { y: number; height: number } }[] } } } }).__axeDesktop;
      return hooks?.browserViews?.inspect().views[0]?.bounds ?? null;
    });
    expect(firstBounds).not.toBeNull();
    expect(Math.abs(firstBounds!.y - layoutMetrics.firstHeaderBottom)).toBeLessThanOrEqual(4);

    // Verify back/forward/reload + quiet URL editing (Escape restores, Enter navigates).
    const firstBrowserPane = page.locator('[data-widget-id="axe.browser"]').first();
    const firstAddrInput = firstBrowserPane.locator('header input[aria-label="Address"]');
    await expect(firstBrowserPane.locator('[data-testid^="browser-address-display-"]')).toBeVisible();
    await expect(firstBrowserPane.locator('[data-scheme="http"]')).toHaveCount(1);
    await firstAddrInput.click();
    await expect(firstBrowserPane.locator('[data-testid^="browser-address-display-"]')).toHaveCount(0);
    await firstAddrInput.fill(`${fixtureUrl}/should-cancel`);
    await firstAddrInput.press("Escape");
    await expect(firstAddrInput).toHaveValue(`${fixtureUrl}/frame-denied#section-2`);
    await expect(firstBrowserPane.locator('[data-testid^="browser-address-display-"]')).toBeVisible();

    // Enter navigates to /redirected, then Back -> Forward -> Reload work on the real WebContentsView.
    await firstAddrInput.click();
    await firstAddrInput.fill(`${fixtureUrl}/redirected`);
    await firstAddrInput.press("Enter");
    await expect
      .poll(async () => {
        return app.evaluate(() => {
          const hooks = (globalThis as { __axeDesktop?: { browserViews?: { inspect(): { views: { url: string; loading: boolean }[] } } } }).__axeDesktop;
          return hooks?.browserViews?.inspect().views[0] ?? null;
        });
      }, { timeout: 15_000 })
      .toMatchObject({ url: `${fixtureUrl}/redirected`, loading: false });

    await firstBrowserPane.locator('header button[aria-label="Back"]').click();
    await expect
      .poll(async () => {
        return app.evaluate(() => {
          const hooks = (globalThis as { __axeDesktop?: { browserViews?: { inspect(): { views: { url: string }[] } } } }).__axeDesktop;
          return hooks?.browserViews?.inspect().views[0]?.url ?? "";
        });
      }, { timeout: 10_000 })
      .toContain("/frame-denied");

    await firstBrowserPane.locator('header button[aria-label="Forward"]').click();
    await expect
      .poll(async () => {
        return app.evaluate(() => {
          const hooks = (globalThis as { __axeDesktop?: { browserViews?: { inspect(): { views: { url: string }[] } } } }).__axeDesktop;
          return hooks?.browserViews?.inspect().views[0]?.url ?? "";
        });
      }, { timeout: 10_000 })
      .toContain("/redirected");

    await firstBrowserPane.locator('header button[aria-label="Reload"]').click();
    await expect
      .poll(async () => {
        return app.evaluate(() => {
          const hooks = (globalThis as { __axeDesktop?: { browserViews?: { inspect(): { views: { loading: boolean }[] } } } }).__axeDesktop;
          return hooks?.browserViews?.inspect().views[0]?.loading;
        });
      }, { timeout: 10_000 })
      .toBe(false);

    // Navigate first pane back to /frame-denied for visual capture consistency.
    await firstBrowserPane.locator('header button[aria-label="Back"]').click();
    await expect
      .poll(async () => {
        return app.evaluate(() => {
          const hooks = (globalThis as { __axeDesktop?: { browserViews?: { inspect(): { views: { url: string; loading: boolean }[] } } } }).__axeDesktop;
          return hooks?.browserViews?.inspect().views[0] ?? null;
        });
      }, { timeout: 10_000 })
      .toMatchObject({ loading: false });

    // External-open ("goaway") button stays visible in the unified header and dispatches shell.openExternal
    // for an allowed external URL (the active server's own origin).
    await firstAddrInput.click();
    await firstAddrInput.fill(`${axe.url}/healthz`);
    await firstAddrInput.press("Enter");
    await expect
      .poll(async () => {
        return app.evaluate(() => {
          const hooks = (globalThis as { __axeDesktop?: { browserViews?: { inspect(): { views: { url: string; loading: boolean }[] } } } }).__axeDesktop;
          return hooks?.browserViews?.inspect().views[0] ?? null;
        });
      }, { timeout: 10_000 })
      .toMatchObject({ url: `${axe.url}/healthz`, loading: false });

    const openedExternalUrls = await app.evaluate(({ shell }) => {
      const urls: string[] = [];
      const orig = shell.openExternal.bind(shell);
      (globalThis as { __origOpenExternal?: typeof orig; __openedExternalUrls?: string[] }).__origOpenExternal = orig;
      (globalThis as { __openedExternalUrls?: string[] }).__openedExternalUrls = urls;
      shell.openExternal = (async (u: string) => {
        urls.push(u);
      }) as typeof shell.openExternal;
      return urls.length;
    });
    expect(openedExternalUrls).toBe(0);
    await firstBrowserPane.locator('header button[aria-label="Open in Browser"]').click();
    await expect
      .poll(async () => {
        return app.evaluate(() => (globalThis as { __openedExternalUrls?: string[] }).__openedExternalUrls ?? []);
      })
      .toEqual([`${axe.url}/healthz`]);
    await app.evaluate(({ shell }) => {
      const orig = (globalThis as { __origOpenExternal?: typeof shell.openExternal }).__origOpenExternal;
      if (orig) shell.openExternal = orig;
    });

    // Navigate back to /frame-denied for visual capture consistency.
    await firstBrowserPane.locator('header button[aria-label="Back"]').click();
    await expect
      .poll(async () => {
        return app.evaluate(() => {
          const hooks = (globalThis as { __axeDesktop?: { browserViews?: { inspect(): { views: { url: string; loading: boolean }[] } } } }).__axeDesktop;
          return hooks?.browserViews?.inspect().views[0] ?? null;
        });
      }, { timeout: 10_000 })
      .toMatchObject({ loading: false });

    // Verify a different profile partition is strictly isolated (has no cookie from Profile A).
    const otherPartitionCookies = await app.evaluate(async ({ session }, url) => {
      const other = session.fromPartition("persist:axe-browser-other-profile");
      return (await other.cookies.get({ url })).length;
    }, fixtureUrl);
    expect(otherPartitionCookies).toBe(0);

    // Capture Dark-mode loaded 2-pane composite screenshot and assert BOTH child views painted real non-blank pixels!
    const darkComp = await captureComposite(app, page, "01-dark-loaded-split");
    expect(darkComp).toEqual({ childCount: 2, nonBlankChildren: 2 });

    // Switch to Light mode, wait two animation frames for Electron paint, then capture Light-mode composite.
    await page.evaluate(() =>
      (window as unknown as { axe: { setAppSettings(p: unknown): Promise<unknown> } }).axe.setAppSettings({ theme: "light" }),
    );
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    const lightComp = await captureComposite(app, page, "02-light-loaded-split");
    expect(lightComp).toEqual({ childCount: 2, nonBlankChildren: 2 });

    await page.evaluate(() =>
      (window as unknown as { axe: { setAppSettings(p: unknown): Promise<unknown> } }).axe.setAppSettings({ theme: "dark" }),
    );
    await expect(page.locator("html")).not.toHaveAttribute("data-theme", "light");
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

    // Keyboard zoom shortcuts:
    // 1) Focused browser header zooms ONLY that pane without zooming the main app window or sibling pane.
    const zoomMod = process.platform === "darwin" ? "Meta" : "Control";
    const readZooms = () =>
      app.evaluate(({ BrowserWindow }) => {
        const win = BrowserWindow.getAllWindows()[0];
        const mainZoom = Math.round(win.webContents.getZoomFactor() * 100);
        const children = (win.contentView.children as unknown as {
          webContents?: { id: number; getZoomFactor(): number };
        }[]).filter((c) => c.webContents && c.webContents.id !== win.webContents.id);
        return {
          mainZoom,
          childZooms: children.map((c) => Math.round(c.webContents!.getZoomFactor() * 100)),
        };
      });

    await firstBrowserPane.locator('header button[aria-label="Reload"]').focus();
    await page.keyboard.press(`${zoomMod}+Equal`);
    await expect.poll(readZooms).toEqual({ mainZoom: 100, childZooms: [110, 100] });

    // 2) Focused child WebContentsView handles Cmd/Ctrl + / - / 0 natively via before-input-event.
    await app.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows()[0];
      const child = (win.contentView.children as unknown as {
        webContents?: { id: number; focus(): void; sendInputEvent(ev: Electron.KeyboardInputEvent): void };
      }[]).find((c) => c.webContents && c.webContents.id !== win.webContents.id);
      const modifiers: ("meta" | "control" | "shift")[] = process.platform === "darwin" ? ["meta", "shift"] : ["control", "shift"];
      child!.webContents!.focus();
      child!.webContents!.sendInputEvent({ type: "keyDown", keyCode: "+", modifiers });
      child!.webContents!.sendInputEvent({ type: "keyUp", keyCode: "+", modifiers });
    });
    await expect.poll(readZooms).toEqual({ mainZoom: 100, childZooms: [120, 100] });

    // 3) Chat composer focus: Cmd/Ctrl+= does NOT zoom the app or any browser pane, and plain +-0= typing works.
    await composer.click();
    await page.keyboard.press(`${zoomMod}+Equal`);
    await page.keyboard.type(" +-0=");
    await expect(composer).toContainText("+-0=");
    expect(await readZooms()).toEqual({ mainZoom: 100, childZooms: [120, 100] });

    // 4) Cmd/Ctrl+- and Cmd/Ctrl+0 reset the focused browser pane cleanly.
    await firstBrowserPane.locator('header button[aria-label="Reload"]').focus();
    await page.keyboard.press(`${zoomMod}+Minus`);
    await expect.poll(readZooms).toEqual({ mainZoom: 100, childZooms: [110, 100] });
    await page.keyboard.press(`${zoomMod}+Digit0`);
    await expect.poll(readZooms).toEqual({ mainZoom: 100, childZooms: [100, 100] });

    // Canvas-only pane zoom keeps Side Chat visible.
    await page.locator('[data-widget-id="axe.browser"] button[title="Zoom pane in canvas (⌘⇧Z)"]').first().click();
    await expect(page.getByTestId("canvas-workspace")).toHaveAttribute("data-layout-mode", "zoomed");
    await expect(page.getByTestId("hud")).toHaveAttribute("data-form", "side");
    const zoomComp = await captureComposite(app, page, "03-zoomed-browser-dark");
    expect(zoomComp).toEqual({ childCount: 1, nonBlankChildren: 1 });
    await page.locator('[data-widget-id="axe.browser"] button[title="Restore split layout (⌘⇧Z)"]').first().click();
    await expect(page.getByTestId("canvas-workspace")).toHaveAttribute("data-layout-mode", "split");

    // 3. Redirected URL -> opens bottom split and lands on /redirected.
    await page.getByRole("link", { name: "Redirected" }).click({ modifiers: [mod] });
    await expect(page.locator('[data-widget-id="axe.browser"]')).toHaveCount(3);
    await expect
      .poll(async () => {
        return app.evaluate((_e, expected) => {
          const hooks = (globalThis as { __axeDesktop?: { browserViews?: { inspect(): { views: { url: string; loading: boolean }[] } } } }).__axeDesktop;
          return hooks?.browserViews?.inspect().views.some((v) => v.url === expected && !v.loading);
        }, `${fixtureUrl}/redirected`);
      }, { timeout: 15_000 })
      .toBe(true);

    // 4. Safe window.open from embedded page is denied natively (still 1 BrowserWindow) AND previews in the app; Open in pane makes it a sibling canvas pane.
    await app.evaluate(async ({ BrowserWindow }, target) => {
      const win = BrowserWindow.getAllWindows()[0];
      const child = (win.contentView.children as unknown as {
        webContents?: { id: number; executeJavaScript(code: string): Promise<unknown> };
      }[]).find((c) => c.webContents && c.webContents.id !== win.webContents.id);
      // Also attempt an unsafe popup (must be blocked, not opened).
      await child!.webContents!.executeJavaScript(`window.open('javascript:void(0)', '_blank'); window.open(${JSON.stringify(target)}, '_blank');`);
    }, `${fixtureUrl}/popup-target`);
    await expect(page.getByTestId("preview-modal")).toHaveAttribute("data-kind", "browser");
    await expect(page.locator('[data-testid="canvas-workspace"] [data-widget-id="axe.browser"]')).toHaveCount(3);
    await page.getByTestId("preview-open-pane").click();
    await expect(page.getByTestId("preview-modal")).toHaveCount(0);
    await expect(page.locator('[data-widget-id="axe.browser"]')).toHaveCount(4);
    const windowCount = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length);
    expect(windowCount).toBe(1);

    // 5. Blocked scheme in address bar shows blocked notice and does not navigate.
    const firstAddr = page.locator('[data-widget-id="axe.browser"] input[aria-label="Address"]').first();
    await firstAddr.click();
    await firstAddr.fill("file:///etc/passwd");
    await firstAddr.press("Enter");
    await expect(page.locator('[data-testid^="browser-blocked-"]').first()).toContainText("Axe opens only http and https links here, not file.");

    // Capture modal BEFORE state (4 live composited panes).
    await captureComposite(app, page, "04a-modal-before");

    // 6. Modal occlusion guard: opening ⌘K hides/detaches all native WebContentsViews; closing restores them.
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
    await captureComposite(app, page, "04b-modal-cmdk-occlusion");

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

    // 7. RC consent dialog occlusion: a pending RC consent prompt detaches all native WebContentsViews with zero horizontal overflow.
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
        questions: [],
        tour: null,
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
    const consentOverflow = await page.evaluate(() =>
      [...document.querySelectorAll('[data-widget-id="axe.browser"]')].some((p) => p.scrollWidth > p.clientWidth + 1),
    );
    expect(consentOverflow).toBe(false);
    await captureComposite(app, page, "04c-consent-occlusion");

    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0].webContents.send("axe:rc-drive", {
        leases: [],
        driver: null,
        watcher: null,
        prompt: null,
        lastChange: null,
        takenOver: null,
        questions: [],
        tour: null,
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
    await captureComposite(app, page, "04d-modal-after-restored");

    // 8. Error state (unreachable URL) shows in-pane error card with Retry & Open in Browser fallback.
    await page.getByRole("link", { name: "Broken Page" }).click({ modifiers: [mod] });
    await expect(page.getByTestId("canvas-workspace")).toHaveAttribute("data-pane-count", "5");
    await expect(page.locator('[data-testid^="browser-error-"]').first()).toBeVisible({ timeout: 15_000 });
    await captureComposite(app, page, "05a-browser-error-state");

    // 9. Expired/missing POC tunnel ref shows read-only expired POC state with zero Extend/write UI.
    await page.getByRole("link", { name: "Expired POC" }).click({ modifiers: [mod] });
    await expect(page.getByTestId("canvas-workspace")).toHaveAttribute("data-pane-count", "6");
    await expect(page.locator('[data-testid^="browser-expired-"]').first()).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole("button", { name: /extend/i })).toHaveCount(0);
    await captureComposite(app, page, "05b-expired-poc");

    // 10. Narrow window fallback switches to focused-pane switcher pills and shows loaded browser content cleanly.
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0].setSize(760, 640);
    });
    await expect(page.getByTestId("canvas-narrow-switcher")).toBeVisible();
    // Switch to the first loaded browser pane pill so narrow capture proves loaded content in narrow mode!
    await page.getByTestId("canvas-narrow-switcher").getByRole("tab").first().click();
    await expect
      .poll(async () => (await captureComposite(app, page)).nonBlankChildren, { timeout: 10_000 })
      .toBe(1);
    await captureComposite(app, page, "06-narrow-loaded-dark");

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

test("Option-click on a chat link opens the default browser, with no download, pane or preview; a plain click still previews", async () => {
  const userData = mkdtempSync(join(tmpdir(), "axe-desktop-option-e2e-"));
  const { app, page } = await launchElectron(userData);
  try {
    // Recorded, not opened; any download in any session is recorded too.
    await app.evaluate(({ app: electronApp, session, shell }) => {
      const g = globalThis as { __opened?: string[]; __downloads?: string[] };
      g.__opened = [];
      g.__downloads = [];
      shell.openExternal = async (url: string) => void g.__opened!.push(url);
      const watch = (s: Electron.Session) => s.on("will-download", (_e, item) => void g.__downloads!.push(item.getURL()));
      watch(session.defaultSession);
      electronApp.on("session-created", watch);
    });
    const seen = () =>
      app.evaluate(() => {
        const g = globalThis as { __opened?: string[]; __downloads?: string[] };
        return { opened: g.__opened, downloads: g.__downloads };
      });
    const web = "https://example.com/option-click";
    const portal = `${axe.url}/healthz`;
    await axe.api("POST", `/api/chats/${chatId}/messages`, {
      text: `Try [Option Web](${web}), [Option Portal](${portal}) and [Option Plain](${fixtureUrl}/session-check)`,
      client: "test",
      actor: "bot:cos",
    });

    const mod = process.platform === "darwin" ? "Meta" : "Control";
    await page.getByRole("link", { name: "Option Web" }).click({ modifiers: ["Alt"] });
    await expect.poll(seen).toEqual({ opened: [web], downloads: [] });
    await page.getByRole("link", { name: "Option Portal" }).click({ modifiers: ["Alt", mod] });
    await expect.poll(seen).toEqual({ opened: [web, portal], downloads: [] });
    await page.getByRole("link", { name: "Option Web" }).click({ modifiers: ["Alt", "Shift"] });
    await expect.poll(seen).toEqual({ opened: [web, portal, web], downloads: [] });
    // Long enough for a download to have started.
    await page.waitForTimeout(500);
    expect((await seen()).downloads).toEqual([]);
    await expect(page.getByTestId("preview-modal")).toHaveCount(0);
    await expect(page.locator('[data-widget-id="axe.browser"]')).toHaveCount(0);

    await page.getByRole("link", { name: "Option Plain" }).click();
    await expect(page.getByTestId("preview-modal")).toBeVisible();
    expect((await seen()).opened).toHaveLength(3);
  } finally {
    await app.close();
  }
});

test("General changes where a chat web link opens immediately", async () => {
  const { app, page } = await launchElectron(mkdtempSync(join(tmpdir(), "axe-web-links-")));
  try {
    await app.evaluate(({ shell }) => {
      const opened: string[] = [];
      Object.assign(globalThis, { opened });
      shell.openExternal = async (url) => void opened.push(url);
    });
    const seen = () => app.evaluate(() => (globalThis as unknown as { opened: string[] }).opened);
    const web = "https://example.invalid/guide";
    await axe.api("POST", `/api/chats/${chatId}/messages`, { text: `[Test guide](${web})`, client: "test", actor: "bot:cos" });
    const link = page.getByRole("link", { name: "Test guide" });
    const preview = page.getByTestId("preview-modal");
    const dialog = page.getByRole("dialog", { name: "Settings" });
    const group = dialog.getByRole("radiogroup", { name: "Open web links in" });
    for (const browser of [true, false]) {
      await page.getByRole("button", { name: /^Profile:/ }).click();
      await page.getByRole("menuitem", { name: "Settings" }).click();
      await dialog.getByRole("button", { name: "General" }).click();
      const selected = group.getByRole("radio", { checked: true });
      await expect(selected).toHaveAccessibleName(browser ? "Axe" : "Default browser");
      await selected.press(browser ? "ArrowRight" : "ArrowLeft");
      await expect(selected).toHaveAccessibleName(browser ? "Default browser" : "Axe");
      if (shotsDir) {
        const theme = browser ? "Dark" : "Light";
        const themeGroup = dialog.getByRole("radiogroup", { name: "Theme" });
        await themeGroup.getByText(theme, { exact: true }).click();
        await expect(themeGroup.getByRole("radio", { name: theme })).toBeChecked();
        await dialog.screenshot({ path: join(shotsDir, `general-${theme}.png`), animations: "disabled" });
      }
      await page.keyboard.press("Escape");
      await expect(dialog).toBeHidden();
      await link.click();
      if (browser) {
        await expect.poll(seen).toEqual([web]);
        await expect(preview).toHaveCount(0);
      } else {
        await expect(preview).toBeVisible();
        expect(await seen()).toEqual([web]);
      }
    }
  } finally {
    await app.close();
  }
});
