/**
 * The click rule and notification clicks in the real app, with real web views:
 * - an item clicked in a canvas pane, in ⌘K or in a web page opens the Preview
 *   Modal over the canvas; ⌘ (Ctrl elsewhere) opens a pane;
 * - a clicked notification (banner or menu bar row) opens its task, service or
 *   routine there too, never in a browser, with the window open, minimised or
 *   closed, once.
 *
 * Synthetic local fixtures only. Headless Linux: `xvfb-run -a`. With
 * `AXE_LIVE_DEV_FBDIR` (an `Xvfb -fbdir` directory) and
 * `AXE_LIVE_DEV_SHOTS_DIR`, each step copies the real X framebuffer (XWD).
 */
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { LocalAxe } from "./axe-server";

const axe = new LocalAxe();
const MOD = process.platform === "darwin" ? "Meta" : "Control";
let fixture: Server;
let fixtureUrl = "";

type Notif = { id: number; kind: string; source_ref: string; title: string };
type Hooks = {
  notifications: {
    d: { show: (b: { title: string }, onClick: () => void) => { close(): void } | null };
    onEvent(e: unknown): void;
    open(id: number): void;
  };
  browserViews: { inspect(): { views: { url: string; attached: boolean }[] } };
};
type Main = { __axeDesktop: Hooks; __banners: Record<string, () => void>; __opened: string[] };

/** Copies the framebuffer once it has stopped changing: the X server can paint well after the DOM and Main agree. */
async function shot(page: Page, name: string) {
  const fb = process.env.AXE_LIVE_DEV_FBDIR;
  const out = process.env.AXE_LIVE_DEV_SHOTS_DIR;
  if (!fb || !out) return;
  // Off every control: no hover state in the picture.
  await page.mouse.move(0, 0);
  const screen = join(fb, "Xvfb_screen0");
  let last = readFileSync(screen);
  let still = 0;
  for (let i = 0; i < 60 && still < 4; i++) {
    await page.waitForTimeout(500);
    const now = readFileSync(screen);
    still = now.equals(last) ? still + 1 : 0;
    last = now;
  }
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, `${name}.xwd`), last);
  if (still < 4) console.warn(`${name}: the screen never settled`);
}

test.beforeAll(async () => {
  await axe.start();
  axe.cli("bot", "add", "cos");
  await axe.api("POST", "/api/chats/pair", { with: "cos" });
  const file = (name: string, text: string) => {
    const f = join(axe.dir, name);
    writeFileSync(f, text);
    return f;
  };
  const spec = file("spec.md", "## Outcome\nThe canary serves every region.\n\n## Verify\n- Error rate under 0.1% for an hour\n- See [the runbook](doc:guides/rollout.md)\n");
  axe.cli("task", "add", "--title", "Verify the canary rollout", "--detail-file", spec, "--owner", "bot:cos", "--label", "release");
  axe.cli("task", "add", "--title", "Refresh the onboarding guide", "--detail-file", spec, "--owner", "bot:cos", "--label", "docs");
  axe.cli("task", "add", "--title", "Trim nightly build time", "--detail-file", spec, "--owner", "bot:cos", "--label", "ci");
  axe.cli("doc", "set", "guides/rollout.md", file("rollout.md", "# Rollout runbook\n\nOne region at a time, watching the error rate.\n\n## Before you start\n\n- Read the [rollback checklist](doc:guides/rollback.md)\n- Check [task 1](task:1) is ready\n\n## Steps\n\n1. Ship to the canary region\n2. Wait an hour\n3. Continue region by region\n"));
  axe.cli("doc", "set", "guides/rollback.md", file("rollback.md", "# Rollback checklist\n\n1. Stop the rollout\n2. Restore the last good release\n3. Confirm the error rate falls\n"));
  axe.cli("service", "set", "status-page", "--command", "sleep 600", "--owner", "bot:cos");
  fixture = createServer((req, reply) => {
    reply.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    const child = req.url === "/child";
    reply.end(`<!doctype html><title>${child ? "Release notes" : "Status board"}</title>
<style>body{font:16px system-ui;margin:48px;background:${child ? "#f6f4ef" : "#e9f3ee"};color:#1d2b26}</style>
<h1>${child ? "Release notes" : "Status board"}</h1><p>All regions healthy.</p>
<a id="blank" href="/child" target="_blank">Release notes</a>`);
  });
  await new Promise<void>((ok) => fixture.listen(0, "127.0.0.1", ok));
  fixtureUrl = `http://127.0.0.1:${(fixture.address() as { port: number }).port}`;
});

test.afterAll(() => {
  fixture?.close();
  axe.stop();
});

async function launch(): Promise<{ app: ElectronApplication; page: Page }> {
  const scale = process.env.AXE_LIVE_DEV_SCALE;
  const app = await electron.launch({
    args: [
      resolve(import.meta.dirname, "../.."),
      ...(process.platform === "linux" ? ["--no-sandbox", "--disable-lcd-text"] : []),
      ...(scale ? [`--force-device-scale-factor=${scale}`] : []),
    ],
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: join(axe.dir, "desktop-home"),
      DISPLAY: process.env.DISPLAY ?? "",
      XAUTHORITY: process.env.XAUTHORITY ?? "",
      AXE_SERVER: axe.url,
      AXE_TOKEN_FILE: join(axe.dir, "no-token"),
      AXE_DESKTOP_USER_DATA: mkdtempSync(join(tmpdir(), "axe-click-rule-userdata-")),
      AXE_DESKTOP_TEST_HOOKS: "1",
    },
  });
  const page = await app.firstWindow();
  await ready(app, page);
  await app.evaluate(({ app: a, shell }) => {
    const g = globalThis as unknown as Main;
    // Without windows the app stays up here (as on macOS).
    a.removeAllListeners("window-all-closed");
    a.on("window-all-closed", () => {});
    g.__opened = [];
    shell.openExternal = async (url: string) => void g.__opened.push(url);
    // The system's banners, kept by title for `banner` to click.
    g.__banners = {};
    g.__axeDesktop.notifications.d.show = (b, onClick) => {
      g.__banners[b.title] = onClick;
      return { close: () => {} };
    };
  });
  return { app, page };
}

async function ready(app: ElectronApplication, page: Page) {
  await expect(page.getByRole("button", { name: "Switch chat (current: cos)" })).toBeVisible({ timeout: 30_000 });
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setBounds({ x: 0, y: 0, width: 1280, height: 800 }));
}

const opened = (app: ElectronApplication) => app.evaluate(() => (globalThis as unknown as Main).__opened);

/** A notification as the server sends it. */
const notify = (app: ElectronApplication, n: Notif) =>
  app.evaluate((_e, notification) => (globalThis as unknown as Main).__axeDesktop.notifications.onEvent({ type: "notification", notification, replay: false }), {
    origin_channel: "axe",
    body: "Needs a look",
    severity: "high",
    data: {},
    created_at: new Date().toISOString(),
    read_at: null,
    ...n,
  });

/** Clicks its banner, once the center has shown it. */
async function banner(app: ElectronApplication, title: string) {
  await expect.poll(() => app.evaluate((_e, t) => !!(globalThis as unknown as Main).__banners[t], title), { timeout: 10_000 }).toBe(true);
  await app.evaluate((_e, t) => (globalThis as unknown as Main).__banners[t](), title);
}

/** Clicks its menu bar row. */
const jumpRow = (app: ElectronApplication, id: number) => app.evaluate((_e, i) => (globalThis as unknown as Main).__axeDesktop.notifications.open(i), id);

const openPane = async (page: Page, query: string, option: RegExp, press = "Enter") => {
  await page.keyboard.press(`${MOD}+K`);
  const box = page.getByTestId("cmdk").getByRole("combobox");
  await box.fill(query);
  await expect(page.getByTestId("cmdk").getByRole("option", { name: option }).first()).toBeVisible({ timeout: 10_000 });
  await box.press(press);
  await expect(page.getByTestId("cmdk")).toHaveCount(0);
};

test("a click previews over the canvas and ⌘ opens a pane, from the canvas, ⌘K and a web page", async () => {
  test.setTimeout(240_000);
  const { app, page } = await launch();
  const modal = page.getByTestId("preview-modal");
  const esc = async () => {
    await page.keyboard.press("Escape");
    await expect(modal).toHaveCount(0);
  };
  const panes = page.locator("[data-pane-id][data-widget-id]");
  try {
    const notNow = page.getByTestId("notify-offer").getByRole("button", { name: "Not now" });
    if (await notNow.isVisible().catch(() => false)) await notNow.click();
    await openPane(page, "tasks", /^Tasks/);
    await expect(panes).toHaveCount(1);
    for (const theme of ["dark", "light"] as const) {
      await page.evaluate((t) => (window as unknown as { axe: { setAppSettings(p: unknown): Promise<unknown> } }).axe.setAppSettings({ theme: t }), theme);

      // The Tasks overview: a row previews its task, and focus returns to the row.
      const row = page.getByTestId("tasks-row-1");
      await row.click();
      await expect(modal).toHaveAttribute("data-kind", "task");
      await expect(modal).toContainText("Verify the canary rollout");
      await shot(page, `${theme}-1-tasks-overview`);
      await esc();
      await expect(row).toBeFocused();

      if (theme === "dark") {
        // ⌘↵ in ⌘K and ⌘-click in a pane: panes beside.
        await openPane(page, "doc: rollout", /Rollout runbook|rollout\.md/, `${MOD}+Enter`);
        await expect(panes).toHaveCount(2);
      }

      // A link in a doc pane.
      const doc = page.locator('[data-widget-id="axe.doc"]').first();
      await doc.getByRole("link", { name: "rollback checklist" }).click();
      await expect(modal).toHaveAttribute("data-kind", "doc");
      await expect(modal).toContainText("Restore the last good release");
      await expect(panes).toHaveCount(2 + (theme === "light" ? 1 : 0));
      await shot(page, `${theme}-2-doc-link`);
      await esc();

      // An item from ⌘K.
      await page.keyboard.press(`${MOD}+K`);
      const box = page.getByTestId("cmdk").getByRole("combobox");
      await box.fill("onboarding");
      await expect(page.getByTestId("cmdk").getByRole("option", { name: /Refresh the onboarding guide/ })).toBeVisible({ timeout: 10_000 });
      await shot(page, `${theme}-3a-cmdk-hints`);
      await box.press("Enter");
      await expect(modal).toContainText("Refresh the onboarding guide");
      await shot(page, `${theme}-3b-cmdk-item`);
      await esc();

      // Over a live web pane: the page steps aside, and comes back.
      const attached = () => app.evaluate(() => (globalThis as unknown as Main).__axeDesktop.browserViews.inspect().views.filter((v) => v.attached).map((v) => v.url));
      if (theme === "dark") await openPane(page, `${fixtureUrl}/`, /127\.0\.0\.1/, `${MOD}+Enter`);
      await expect.poll(attached, { timeout: 15_000 }).toEqual([`${fixtureUrl}/`]);
      // `inspect()` reports the address as soon as navigation starts; the page's link needs the page.
      const loaded = () => app.evaluate(({ webContents }, url) => webContents.getAllWebContents().some((w) => w.getURL() === url && !w.isLoading()), `${fixtureUrl}/`);
      await expect.poll(loaded, { timeout: 15_000 }).toBe(true);
      await shot(page, `${theme}-4a-web-pane`);
      await row.click();
      await expect(modal).toHaveAttribute("data-kind", "task");
      await expect.poll(attached).toEqual([]);
      await shot(page, `${theme}-4b-over-web-pane`);
      await esc();
      await expect.poll(attached).toEqual([`${fixtureUrl}/`]);

      // A link the page sends to a new window previews too.
      await app.evaluate(({ webContents }, url) => {
        const wc = webContents.getAllWebContents().find((w) => w.getURL() === url)!;
        return wc.executeJavaScript(`document.getElementById("blank").click()`, true);
      }, `${fixtureUrl}/`);
      await expect(modal).toHaveAttribute("data-kind", "browser");
      await expect.poll(attached, { timeout: 15_000 }).toEqual([`${fixtureUrl}/child`]);
      await expect(panes).toHaveCount(3);
      await expect(modal.getByRole("button", { name: "Reload" })).toBeVisible();
      await shot(page, `${theme}-5-new-window-link`);
      await esc();
      await expect.poll(attached).toEqual([`${fixtureUrl}/`]);
    }
    expect(await opened(app)).toEqual([]);
  } finally {
    await app.close();
  }
});

test("a notification click opens its item in the app once, whatever the window is doing", async () => {
  test.setTimeout(240_000);
  const { app, page } = await launch();
  const modal = page.getByTestId("preview-modal");
  try {
    const notNow = page.getByTestId("notify-offer").getByRole("button", { name: "Not now" });
    if (await notNow.isVisible().catch(() => false)) await notNow.click();
    await openPane(page, "tasks", /^Tasks/);
    for (const [i, theme] of (["dark", "light"] as const).entries()) {
      await page.evaluate((t) => (window as unknown as { axe: { setAppSettings(p: unknown): Promise<unknown> } }).axe.setAppSettings({ theme: t }), theme);
      // A task's banner, with ⌘K open: it closes and the modal is on top.
      await notify(app, { id: 100 + i, kind: "task.escalated", source_ref: "task:1", title: `Escalated ${theme}` });
      await page.keyboard.press(`${MOD}+K`);
      await expect(page.getByTestId("cmdk")).toBeVisible();
      await banner(app, `Escalated ${theme}`);
      await expect(modal).toContainText("Verify the canary rollout");
      await expect(page.getByTestId("cmdk")).toHaveCount(0);
      await shot(page, `${theme}-6-task-notification`);
      await page.keyboard.press("Escape");
      await expect(modal).toHaveCount(0);

      // A service's menu bar row: its Control Plane page, signed in.
      await notify(app, { id: 200 + i, kind: "service.failed", source_ref: "service:status-page", title: "Service failed · status-page" });
      await jumpRow(app, 200 + i);
      await expect(modal).toHaveAttribute("data-kind", "browser");
      await expect
        .poll(() => app.evaluate(() => (globalThis as unknown as Main).__axeDesktop.browserViews.inspect().views.map((v) => v.url)), { timeout: 15_000 })
        .toEqual([`${axe.url}/services/status-page`]);
      await shot(page, `${theme}-7-service-notification`);
      await page.keyboard.press("Escape");
      await expect(modal).toHaveCount(0);
    }

    // Closed: a fresh window opens it once it is up; a reload does not open it again.
    await notify(app, { id: 300, kind: "task.done", source_ref: "task:2", title: "Done while closed" });
    await expect.poll(() => app.evaluate(() => !!(globalThis as unknown as Main).__banners["Done while closed"]), { timeout: 10_000 }).toBe(true);
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].destroy());
    const next = app.waitForEvent("window", { predicate: async (p) => (await p.evaluate(() => location.protocol).catch(() => "")) === "file:", timeout: 30_000 });
    await banner(app, "Done while closed");
    const fresh = await next;
    await expect(fresh.getByTestId("preview-modal")).toContainText("Refresh the onboarding guide", { timeout: 30_000 });
    await fresh.reload();
    await ready(app, fresh);
    await fresh.waitForTimeout(1000);
    await expect(fresh.getByTestId("preview-modal")).toHaveCount(0);

    // An unknown source only shows the window.
    await notify(app, { id: 400, kind: "custom.kind", source_ref: "", title: "Nothing to open" });
    await jumpRow(app, 400);
    await fresh.waitForTimeout(500);
    await expect(fresh.getByTestId("preview-modal")).toHaveCount(0);
    expect(await opened(app)).toEqual([]);
  } finally {
    await app.close();
  }
});
