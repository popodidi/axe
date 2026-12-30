/**
 * Desktop's own updates end to end: the built app (out/) launched by
 * Playwright, its update feed pointed at a fake GitHub on loopback
 * (`AXE_DESKTOP_UPDATE_API`: the real `ReleaseFeed` over Chromium's
 * network stack, prompt-only like an unsigned build). A newer `v*`
 * release shows "Update available — Download DMG ↗" above the HUD and in
 * the menu bar (with its badge); Download DMG opens that release's `.dmg`
 * through Main; Settings → Updates shows the app's channel with no switch;
 * GitHub's rate limit is reported without losing the offer;
 * `AXE_DESKTOP_CHANNEL` picks a development run's channel. With a stand-in
 * for the signed updater, a download that fails offers Retry everywhere.
 *
 * The server range (`desktop_compat`, a fake axe server on loopback): Axe
 * offers only releases inside it and says a newer one waits for the
 * server; outside it, both directions, the HUD says who to update; Axe
 * Edge against a stable server of another protocol says to use Axe.
 *
 * Needs a display: on a headless Linux run it under `xvfb-run -a`.
 * `AXE_DESKTOP_SHOTS=<dir>` keeps screenshots of the prompt.
 */
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { createServer, type Server } from "node:http";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { NODE_PROTOCOL } from "@axe-os/client-core";
import { FakeGithub } from "../../src/test/fake-github";

let server: Server;
let gh: FakeGithub;
let base = "";
// A fake axe server: healthy, its /api/version as each test sets it.
let axe: Server;
let axeUrl = "";
let version: Record<string, unknown> = {};
const shots = process.env.AXE_DESKTOP_SHOTS;
if (shots) mkdirSync(shots, { recursive: true });

test.beforeAll(async () => {
  server = createServer((req, res) => {
    void (async () => {
      const r = await gh.fetch(`${base}${req.url}`, { headers: req.headers as Record<string, string> }).catch(() => null);
      if (!r) return void res.destroy();
      res.writeHead(r.status, Object.fromEntries(r.headers));
      res.end(Buffer.from(await r.arrayBuffer()));
    })();
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const port = (server.address() as { port: number }).port;
  base = `http://127.0.0.1:${port}`;
  axe = createServer((req, res) => {
    const json = (status: number, v: unknown) => (res.writeHead(status, { "content-type": "application/json" }), res.end(JSON.stringify(v)));
    if (req.url === "/healthz") return void res.end("ok");
    if (req.url === "/api/version") return json(200, version);
    json(404, { error: "not found" });
  });
  await new Promise<void>((ok) => axe.listen(0, "127.0.0.1", ok));
  axeUrl = `http://127.0.0.1:${(axe.address() as { port: number }).port}`;
});

test.afterAll(async () => {
  await new Promise<void>((ok) => server.close(() => ok()));
  await new Promise<void>((ok) => axe.close(() => ok()));
});

async function launch(env: Record<string, string> = {}): Promise<{ app: ElectronApplication; page: Page }> {
  const home = mkdtempSync(join(tmpdir(), "axe-desktop-updates-"));
  const app = await electron.launch({
    args: [resolve(import.meta.dirname, "../.."), ...(process.platform === "linux" ? ["--no-sandbox"] : [])],
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: home,
      DISPLAY: process.env.DISPLAY ?? "",
      XAUTHORITY: process.env.XAUTHORITY ?? "",
      // A server that is not there: the chat stays offline, updates do not care.
      AXE_SERVER: "http://127.0.0.1:9",
      AXE_TOKEN_FILE: join(home, "no-token"),
      AXE_DESKTOP_USER_DATA: join(home, "user-data"),
      AXE_DESKTOP_UPDATE_API: base,
      AXE_DESKTOP_APP_MENU: "1",
      AXE_DESKTOP_TRAY: "1",
      AXE_DESKTOP_TEST_HOOKS: "1",
      ...env,
    },
  });
  // Download DMG goes through Main's shell.openExternal: recorded, not opened.
  await app.evaluate(({ shell }) => {
    const g = globalThis as { __opened?: string[] };
    g.__opened = [];
    shell.openExternal = async (url: string) => void g.__opened!.push(url);
  });
  const page = await app.firstWindow();
  return { app, page };
}

type AppMenuItem = { id: string; label: string; role?: string; enabled: boolean };
const appMenu = (app: ElectronApplication) =>
  app.evaluate(() => {
    const m = (globalThis as { __axeDesktop?: { appMenu?: { items(): AppMenuItem[] } } }).__axeDesktop?.appMenu;
    return m?.items() ?? [];
  });
const clickAppMenu = (app: ElectronApplication, id: string) =>
  app.evaluate((_, itemId) => {
    const m = (globalThis as { __axeDesktop?: { appMenu?: { click(i: string): boolean } } }).__axeDesktop?.appMenu;
    return m?.click(itemId) ?? false;
  }, id);

type TrayItem = { id: string; label: string; enabled: boolean };
const tray = (app: ElectronApplication) =>
  app.evaluate(() => {
    const t = (globalThis as { __axeDesktop?: { tray?: { items(): TrayItem[]; badged: boolean } } }).__axeDesktop?.tray;
    return { items: t?.items() ?? [], badged: t?.badged ?? false };
  });
const opened = (app: ElectronApplication) => app.evaluate(() => (globalThis as { __opened?: string[] }).__opened ?? []);

async function settings(page: Page) {
  await page.getByRole("button", { name: /^Profile: / }).click();
  await page.getByRole("menuitem", { name: "Settings" }).click();
  const dialog = page.getByRole("dialog", { name: "Settings" });
  await dialog.getByRole("navigation", { name: "Settings sections" }).getByRole("button", { name: "Updates" }).click();
  return dialog;
}

test("our host is asked first, with telemetry off too, and GitHub has the offer", async () => {
  gh = new FakeGithub(base, `${base}/popodidi/axe/releases/download`);
  gh.publish({ version: "0.13.0", channel: "beta", schema: 53 });
  const asked: { url?: string; headers: unknown }[] = [];
  // It names a version GitHub does not have.
  const host = createServer((req, res) => (asked.push({ url: req.url, headers: req.headers }), res.end('{"latest":"99.0.0","update":true}')));
  await new Promise<void>((ok) => host.listen(0, "127.0.0.1", ok));
  const at = `127.0.0.1:${(host.address() as { port: number }).port}`;
  const config = join(mkdtempSync(join(tmpdir(), "axe-desktop-updates-")), "config.toml");
  writeFileSync(config, `[telemetry]\nendpoint = "http://${at}"\nsend = "off"\n`);
  const { app, page } = await launch({ AXE_CONFIG: config, DO_NOT_TRACK: "1" });
  await expect(page.getByTestId("update-banner")).toHaveText("Update available (v0.13.0)—Download DMG ↗", { timeout: 30_000 });
  const version = await app.evaluate(({ app }) => app.getVersion());
  const [os, arch] = [process.platform === "darwin" ? "macos" : process.platform, process.arch === "x64" ? "x86_64" : process.arch];
  await expect.poll(() => asked).toEqual([{ url: `/v1/updates?version=${version}&channel=release&os=${os}&arch=${arch}`, headers: { host: at, "user-agent": "axe", connection: "close" } }]);
  await app.close();
  await new Promise<void>((ok) => host.close(() => ok()));
});

test("an unsigned build finds a newer release, prompts, and opens its DMG", async () => {
  gh = new FakeGithub(base, `${base}/popodidi/axe/releases/download`);
  gh.publish({ version: "0.11.0", channel: "beta", schema: 52 });
  gh.publish({ version: "0.13.0", channel: "beta", schema: 53 });
  // An edge build: Beta does not see it.
  gh.publish({ version: "0.14.0-edge.12.c0ffee1", channel: "edge", schema: 54 });
  const { app, page } = await launch();

  const banner = page.getByTestId("update-banner");
  await expect(banner).toHaveText("Update available (v0.13.0)—Download DMG ↗", { timeout: 30_000 });
  if (shots) await page.screenshot({ path: join(shots, "update-banner.png") });
  await expect.poll(async () => (await tray(app)).badged).toBe(true);
  const items = (await tray(app)).items;
  expect(items.find((i) => i.id === "updates")?.label).toBe("Check for Updates (Beta)…");
  expect(items.find((i) => i.id === "update-download")?.label).toBe("Update Available (v0.13.0) — Download DMG ↗");
  expect(items.find((i) => i.id === "update-install")).toBeUndefined();

  await banner.getByRole("button", { name: "Download DMG ↗" }).click();
  await expect.poll(() => opened(app)).toEqual([`${base}/popodidi/axe/releases/download/v0.13.0/Axe-Desktop-0.13.0-arm64.dmg`]);

  // Settings → Updates: the app is the channel, nothing to switch.
  const dialog = await settings(page);
  await expect(dialog.getByTestId("update-status")).toHaveText("Update available");
  await expect(dialog.getByTestId("update-detail")).toContainText("v0.13.0 — download the DMG and drag Axe into Applications");
  await expect(dialog.getByTestId("update-channel")).toHaveText("Stable");
  await expect(dialog.getByRole("radiogroup", { name: "Update channel" })).toHaveCount(0);
  if (shots) await page.screenshot({ path: join(shots, "settings-updates.png") });

  // GitHub's rate limit: said in Settings, the offer stays.
  gh.resetAt = Math.floor(Date.now() / 1000) + 900;
  gh.fault = "rate_limited_403";
  await dialog.getByRole("button", { name: "Check Now" }).click();
  await expect(dialog.getByText("Last check: GitHub's rate limit: checking again when it resets")).toBeVisible();
  await expect(banner).toBeVisible();
  // Nothing newer (every release pulled): the prompt goes.
  for (const v of ["0.14.0-edge.12.c0ffee1", "0.13.0", "0.11.0"]) gh.unpublish(v);
  await dialog.getByRole("button", { name: "Check Now" }).click();
  await expect(dialog.getByTestId("update-status")).toHaveText("Up to date");
  await expect(dialog.getByTestId("update-detail")).toContainText("v0.1.0");
  await expect(banner).toHaveCount(0);
  await expect.poll(async () => (await tray(app)).badged).toBe(false);
  await app.close();
});

test("a signed build whose download fails: Retry in Settings, the title bar and the menu bar", async () => {
  gh = new FakeGithub(base, `${base}/popodidi/axe/releases/download`);
  const { app, page } = await launch();
  const dialog = await settings(page);
  await expect(dialog.getByTestId("update-status")).toHaveText("Up to date", { timeout: 30_000 });
  // The real service, as in a signed build; its downloads end when the test says.
  await app.evaluate(() => {
    type Svc = { d: object; set(p: object): void };
    const g = globalThis as unknown as { __axeDesktop: { updates: Svc }; __end?: (e?: string) => void };
    const download = () => new Promise<void>((ok, no) => (g.__end = (e) => (e ? no(new Error(e)) : ok())));
    Object.assign(g.__axeDesktop.updates.d, { mode: "signed", updater: { download, quitAndInstall: () => {} } });
    g.__axeDesktop.updates.set({ mode: "signed" });
  });
  const end = (error?: string) => app.evaluate((_, e) => (globalThis as unknown as { __end(e?: string): void }).__end(e), error);
  const status = dialog.getByTestId("update-status");
  const banner = page.getByTestId("update-banner");
  const manual = dialog.getByRole("button", { name: "Download manually ↗" });
  const shot = async (name: string) => {
    if (!shots) return;
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme });
      await page.waitForTimeout(400);
      await page.screenshot({ path: join(shots, `${name}-${colorScheme}.png`) });
    }
  };

  gh.publish({ version: "0.13.0", channel: "beta", schema: 53 });
  await dialog.getByRole("button", { name: "Check Now" }).click();
  await expect(status).toHaveText("Downloading update…");
  await expect(banner).toHaveCount(0);
  await end("net::ERR_CONNECTION_RESET");
  await expect(status).toHaveText("Download failed");
  await expect(dialog.getByTestId("update-failure")).toHaveText("The connection was interrupted.");
  await expect(dialog).not.toContainText("ERR_");
  await expect(banner).toHaveText("Update download failed (v0.13.0)—Retry");
  await expect(page.getByRole("button", { name: /Download DMG/ })).toHaveCount(0);
  await expect(manual).toHaveCount(0);
  await expect.poll(async () => (await tray(app)).items.find((i) => i.id === "update-retry")?.label).toBe("Update Download Failed (v0.13.0) — Retry");
  await shot("failed");

  await dialog.getByRole("button", { name: "Retry" }).click();
  await expect(status).toHaveText("Downloading update…");
  await expect(banner).toHaveText("Update (v0.13.0)—Downloading…");
  await shot("downloading");
  await end("sha512 checksum mismatch, expected a, got b");
  await expect(dialog.getByTestId("update-failure")).toContainText("The downloaded file did not pass its checksum check.");
  await expect(manual).toBeVisible();
  await shot("failed-twice");
  await manual.click();
  await expect.poll(() => opened(app)).toEqual([`${base}/popodidi/axe/releases/download/v0.13.0/Axe-Desktop-0.13.0-arm64.dmg`]);

  await dialog.getByRole("button", { name: "Retry" }).click();
  await expect(status).toHaveText("Downloading update…");
  await end();
  await expect(status).toHaveText("Update ready");
  await expect(banner).toHaveText("Update ready (v0.13.0)—Restart to install");
  await app.close();
});

test("AXE_DESKTOP_CHANNEL picks a development run's channel", async () => {
  gh = new FakeGithub(base, `${base}/popodidi/axe/releases/download`);
  gh.publish({ version: "0.14.0-edge.13.c0ffee2", channel: "edge", schema: 54 });
  const { app, page } = await launch({ AXE_DESKTOP_CHANNEL: "edge" });
  await expect(page.getByTestId("update-banner")).toHaveText("Update available (v0.14.0-edge.13.c0ffee2)—Download DMG ↗", { timeout: 30_000 });
  const dialog = await settings(page);
  await expect(dialog.getByTestId("update-channel")).toHaveText("Edge");
  await app.close();
});

// This development build is 0.1.0 (package.json); a release server's range.
const release = (v: string, range: { min: string; max: string }, protocol = 2) => ({
  version: v,
  commit: null,
  build: { version: v, commit: null, artifact: `v${v}` },
  protocol,
  min_protocol: 0,
  capabilities: [],
  desktop_compat: { ...range, recommended: v },
});
const host = () => new URL(axeUrl).host;

test("inside the server's range: offers the newest release in it; a newer one waits for the server", async () => {
  gh = new FakeGithub(base, `${base}/popodidi/axe/releases/download`);
  gh.publish({ version: "0.1.5", channel: "beta", schema: 52 });
  gh.publish({ version: "0.2.0", channel: "beta", schema: 52 });
  version = release("0.1.5", { min: "0.1.0", max: "0.2.0" });
  const { app, page } = await launch({ AXE_SERVER: axeUrl });
  // The HUD connects (the chat socket is not served: it reconnects, never refuses).
  await expect(page.getByTestId("update-banner")).toHaveText("Update available (v0.1.5)—Download DMG ↗", { timeout: 30_000 });
  const dialog = await settings(page);
  await expect(dialog.getByTestId("update-detail")).toContainText("v0.1.5");
  await expect(dialog.getByTestId("update-range")).toHaveCount(0);
  // Nothing in range above this build: up to date for the server, 0.2.0 waits.
  gh.unpublish("0.1.5");
  await dialog.getByRole("button", { name: "Check Now" }).click();
  await expect(dialog.getByTestId("update-detail")).toContainText(`Up to date for ${host()} (0.1.0). Axe 0.2.0 is available once ${host()} updates.`);
  await expect(page.getByTestId("update-banner")).toHaveCount(0);
  if (shots) await page.screenshot({ path: join(shots, "range-capped.png") });
  await app.close();
});

test("outside the server's range: Update Axe, or Update the server", async () => {
  gh = new FakeGithub(base, `${base}/popodidi/axe/releases/download`);
  gh.publish({ version: "0.2.1", channel: "beta", schema: 52 });
  // Axe too old: the server needs 0.2.0 or newer; the update in its range is offered.
  version = release("0.2.1", { min: "0.2.0", max: "0.3.0" });
  let { app, page } = await launch({ AXE_SERVER: axeUrl });
  let alert = page.locator('[data-state="client_too_old"]');
  await expect(alert.getByText(`Update Axe to connect to ${host()}`)).toBeVisible({ timeout: 30_000 });
  await expect(alert.getByText(`${host()} requires Axe 0.2.0 or newer (you have 0.1.0).`)).toBeVisible();
  await expect(page.getByTestId("update-banner")).toHaveText("Update available (v0.2.1)—Download DMG ↗");
  if (shots) await page.screenshot({ path: join(shots, "range-app-too-old.png") });
  await alert.getByRole("button", { name: "Download update" }).click();
  await expect.poll(() => opened(app)).toEqual([`${base}/popodidi/axe/releases/download/v0.2.1/Axe-Desktop-0.2.1-arm64.dmg`]);
  await app.close();

  // The server too old: it supports up to 0.1.0; nothing is offered past it.
  version = release("0.0.9", { min: "0.0.1", max: "0.1.0" });
  ({ app, page } = await launch({ AXE_SERVER: axeUrl }));
  alert = page.locator('[data-state="server_too_old"]');
  await expect(alert.getByText(`Update server ${host()} to connect`)).toBeVisible({ timeout: 30_000 });
  await expect(alert.getByText(`Axe 0.1.0 is newer than ${host()} supports (up to 0.1.0). Update the server or switch profiles.`)).toBeVisible();
  await expect(alert.getByRole("button", { name: "Upgrade guide ↗" })).toBeVisible();
  await expect.poll(() => app.evaluate(() => (globalThis as { __axeDesktop?: { updates?: { state: { phase: string } } } }).__axeDesktop?.updates?.state.phase)).toBe("up_to_date");
  await expect(page.getByTestId("update-banner")).toHaveCount(0);
  if (shots) await page.screenshot({ path: join(shots, "range-server-too-old.png") });
  await app.close();
});

test("Axe Edge on a stable server: another protocol says use Axe; its own protocol connects", async () => {
  gh = new FakeGithub(base, `${base}/popodidi/axe/releases/download`);
  version = release("0.16.2", { min: "0.15.0", max: "0.17.0" }, NODE_PROTOCOL - 1);
  let { app, page } = await launch({ AXE_SERVER: axeUrl, AXE_DESKTOP_EDGE: "1" });
  const alert = page.locator('[data-state="use_stable"]');
  await expect(alert.getByText(`Use Axe (stable) for ${host()}`)).toBeVisible({ timeout: 30_000 });
  await expect(alert.getByText(`${host()} runs stable 0.16.2 (protocol ${NODE_PROTOCOL - 1}); Axe Edge speaks protocol ${NODE_PROTOCOL}. Open this server in Axe, or upgrade ${host()} to edge.`)).toBeVisible();
  await expect(alert.getByRole("button", { name: "Download Axe ↗" })).toBeVisible();
  if (shots) await page.screenshot({ path: join(shots, "edge-use-stable.png") });
  await alert.getByRole("button", { name: "Open in Axe" }).click();
  await expect.poll(() => opened(app)).toContain("axe-desktop://open");
  await app.close();

  // The same protocol (and an Edge build past the server's range): it connects.
  version = release("0.16.2", { min: "0.15.0", max: "0.1.0" }, NODE_PROTOCOL);
  ({ app, page } = await launch({ AXE_SERVER: axeUrl, AXE_DESKTOP_EDGE: "1" }));
  // Past the handshake (the server's version known), the socket is tried: no refusal.
  const conn = () => page.evaluate(() => (window as unknown as { axe: { getState(): Promise<{ status: string; serverVersion: string }> } }).axe.getState());
  await expect.poll(async () => (await conn()).serverVersion, { timeout: 30_000 }).toBe("0.16.2");
  expect(["connecting", "reconnecting", "offline", "connected"]).toContain((await conn()).status);
  await app.close();
});

test("native app menu Check for Updates… reveals a hidden window and surfaces up-to-date, available, and error feedback", async () => {
  gh = new FakeGithub(base, `${base}/popodidi/axe/releases/download`);
  const { app, page } = await launch();

  // Wait for launch check to settle as up-to-date, then verify the menu item and hide the window.
  await expect.poll(() => app.evaluate(() => (globalThis as { __axeDesktop?: { updates?: { state: { phase: string } } } }).__axeDesktop?.updates?.state.phase)).toBe("up_to_date");
  const items = await appMenu(app);
  expect(items.find((i) => i.id === "check-for-updates")).toMatchObject({ label: "Check for Updates…", enabled: true });
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.hide());
  await expect.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.isVisible())).toBe(false);

  // Triggering Check for Updates… from the app menu restores the window and opens Settings → Updates.
  expect(await clickAppMenu(app, "check-for-updates")).toBe(true);
  await expect.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.isVisible())).toBe(true);
  const dialog = page.getByRole("dialog", { name: "Settings" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByTestId("update-status")).toHaveText("Up to date");
  if (shots) await page.screenshot({ path: join(shots, "menu-check-up-to-date.png") });

  // Publish a newer release and re-trigger from the app menu.
  gh.publish({ version: "0.15.0", channel: "beta", schema: 54 });
  expect(await clickAppMenu(app, "check-for-updates")).toBe(true);
  await expect(dialog.getByTestId("update-status")).toHaveText("Update available");
  await expect(dialog.getByTestId("update-detail")).toContainText("v0.15.0");
  if (shots) await page.screenshot({ path: join(shots, "menu-check-available.png") });

  // Simulate feed error and re-trigger from the app menu.
  gh.unpublish("0.15.0");
  gh.fault = "rate_limited_403";
  gh.resetAt = Math.floor(Date.now() / 1000) + 900;
  expect(await clickAppMenu(app, "check-for-updates")).toBe(true);
  await expect(dialog.getByText("Last check: GitHub's rate limit: checking again when it resets")).toBeVisible();
  if (shots) await page.screenshot({ path: join(shots, "menu-check-error.png") });

  await app.close();
});
