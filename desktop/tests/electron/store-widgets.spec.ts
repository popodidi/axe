/**
 * Electron check of store widgets (canvas widgets plan PR 5):
 * - widgets saved as `widgets/<id>/manifest.json` + a bundle blob show
 *   in ⌘K under the `widget:` filter and mount from a pick;
 * - a `doc:widgets/<id>/manifest.json` ref in chat previews the manifest,
 *   and the Preview Modal's Open in pane mounts the widget;
 * - `axe doc rm` turns an open pane into a calm removed state, and the next
 *   start prunes that pane and collapses its split.
 *
 * Synthetic local fixtures only. Needs a display: on headless Linux run under
 * `xvfb-run -a`. With `AXE_LIVE_DEV_FBDIR` (an `Xvfb -fbdir` directory) and
 * `AXE_LIVE_DEV_SHOTS_DIR`, each step copies the real X framebuffer (XWD).
 */
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { axeBinary, LocalAxe } from "./axe-server";

const axe = new LocalAxe();

function rc(...args: string[]) {
  const r = spawnSync(axeBinary(), ["rc", ...args], {
    env: { HOME: join(axe.dir, "home"), PATH: "/usr/bin:/bin", AXE_SERVER: axe.url, AXE_RETRY_SECS: "0" },
    encoding: "utf8",
  });
  return { ok: r.status === 0, out: r.stdout, err: r.stderr };
}

/** The test's own RC calls toast ("You (CLI) …", with Undo); keep them out of the frames. */
async function hideRcToasts(page: Page) {
  await expect(page.getByText(/^You \(CLI\)/)).toBeVisible();
  await page.evaluate(() => {
    for (const el of document.querySelectorAll("[role=status]")) {
      if (el.textContent?.startsWith("You (CLI)")) (el as HTMLElement).style.visibility = "hidden";
    }
  });
}

function shot(name: string) {
  const fb = process.env.AXE_LIVE_DEV_FBDIR;
  const out = process.env.AXE_LIVE_DEV_SHOTS_DIR;
  if (!fb || !out) return;
  mkdirSync(out, { recursive: true });
  copyFileSync(join(fb, "Xvfb_screen0"), join(out, `${name}.xwd`));
}

async function uploadBundle(code: string): Promise<string> {
  const res = await fetch(`${axe.url}/api/blobs`, { method: "POST", headers: { "content-type": "text/javascript" }, body: Buffer.from(code, "utf8") });
  expect(res.ok).toBe(true);
  return `blob:${((await res.json()) as { sha256: string }).sha256}`;
}

async function publish(id: string, title: string, version: string, rows: [string, string][]) {
  const entryRef = await uploadBundle(bundle(title, rows));
  const f = join(axe.dir, `${id}.json`);
  writeFileSync(
    f,
    JSON.stringify({
      schemaVersion: "canvas.widget.v1",
      id,
      version,
      source: "store",
      title,
      entry: { kind: "blob", ref: entryRef },
      sizing: { minWidth: 320, minHeight: 220 },
      requestedCapabilities: [],
      configSchema: { type: "object", additionalProperties: false, properties: {} },
      bindingsSchema: { type: "object", additionalProperties: false, properties: {} },
      defaults: {},
    }),
  );
  axe.cli("doc", "set", `widgets/${id}/manifest.json`, f, "-m", `publish ${id}`);
}

// Styled only with the sandbox's Quiet tokens: no colors of its own.
const bundle = (title: string, rows: [string, string][]) => `
export default function mount(root, host) {
  root.innerHTML = \`
    <style>
      .wrap { padding: var(--space-2); display: grid; gap: var(--space-12px); }
      .title { font-size: var(--text-body); font-weight: var(--weight-semibold); color: var(--text-primary); }
      .card { background: var(--card-bg); border-radius: var(--card-radius); padding: var(--space-6px) var(--space-12px); }
      .row { display: flex; justify-content: space-between; padding: var(--space-6px) 0; color: var(--text-secondary); }
      .row + .row { border-top: var(--border-subtle); }
      .row b { color: var(--text-primary); font-weight: var(--weight-medium); }
    </style>
    <div class="wrap" data-title="${title}">
      <div class="title">${title}</div>
      <div class="card">${rows.map(([k, v]) => `<div class="row"><span>${k}</span><b>${v}</b></div>`).join("")}</div>
    </div>\`;
  host.setReadiness("ready");
}
`;

test.beforeAll(async () => {
  await axe.start();
  axe.cli("bot", "add", "cos");
  await axe.api("POST", "/api/chats/pair", { with: "cos" });
});

test.afterAll(() => axe.stop());

async function sandboxTitles(app: ElectronApplication): Promise<string[]> {
  return app.evaluate(async ({ webContents }) => {
    const out: string[] = [];
    for (const wc of webContents.getAllWebContents()) {
      if (!wc.getURL().startsWith("axe-widget://sandbox/")) continue;
      out.push(String(await wc.executeJavaScript(`document.querySelector("[data-title]")?.getAttribute("data-title") ?? ""`)));
    }
    return out.sort();
  });
}

async function launch(userData: string): Promise<{ app: ElectronApplication; page: Page }> {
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
      AXE_DESKTOP_USER_DATA: userData,
      AXE_DESKTOP_TEST_HOOKS: "1",
    },
  });
  const page = await app.firstWindow();
  await expect(page.getByRole("button", { name: "Switch chat (current: cos)" })).toBeVisible({ timeout: 30_000 });
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setBounds({ x: 0, y: 0, width: 1280, height: 800 }));
  const notNow = page.getByRole("button", { name: "Not now" });
  if (await notNow.isVisible().catch(() => false)) await notNow.click();
  return { app, page };
}

async function openWidgetSearch(page: Page) {
  await page.keyboard.press(process.platform === "darwin" ? "Meta+K" : "Control+K");
  const box = page.getByRole("combobox");
  await expect(box).toBeVisible();
  await box.fill("widget:");
  await expect(page.getByTestId("cmdk-active-filter")).toHaveAttribute("data-filter", "widget");
  return box;
}

test("discovers, mounts, previews and removes store widgets", async () => {
  test.setTimeout(240_000);
  await publish("ops-pulse", "Ops Pulse", "2.1.0", [
    ["Runs today", "18"],
    ["Median run", "4m 12s"],
    ["Escalated", "1"],
  ]);
  await publish("deploy-board", "Deploy Board", "1.0.0", [
    ["axe edge", "Shipped"],
    ["axe-cloud dev", "Rolling"],
  ]);
  await publish("release-train", "Release Train", "0.3.0", [["Next cut", "Thu"]]);
  // Not listed: a README beside a manifest, and a manifest whose id differs from its folder.
  const readme = join(axe.dir, "README.md");
  writeFileSync(readme, "# Ops Pulse\n");
  axe.cli("doc", "set", "widgets/ops-pulse/README.md", readme);

  const userData = mkdtempSync(join(tmpdir(), "axe-store-widgets-userdata-"));
  let { app, page } = await launch(userData);
  try {
    await expect.poll(() => rc("list").ok, { timeout: 30_000 }).toBe(true);
    expect(rc("set", "settings.theme=dark", "companion.form=side").ok).toBe(true);
    await hideRcToasts(page);

    // ⌘K widget: lists the bundled views, then the store's widgets by title.
    const box = await openWidgetSearch(page);
    const labels = page.locator('#cmdk-list [role="option"][data-kind="widget"] [data-label]');
    await expect(labels).toHaveText(["Deploy Board", "Ops Pulse", "Release Train"], { timeout: 15_000 });
    await expect(page.locator('#cmdk-list [role="option"][data-kind="fleet"]')).toContainText("Built-in");
    await page.waitForTimeout(400);
    shot("01-dark-cmdk-widgets");

    // Picking one mounts it.
    await box.fill("ops-pulse");
    await expect(labels).toHaveText(["Ops Pulse"]);
    await box.press("Enter");
    await expect.poll(() => sandboxTitles(app), { timeout: 20_000 }).toEqual(["Ops Pulse"]);
    await page.waitForTimeout(500);
    shot("02-dark-widget-pane");

    // A ref in chat previews the manifest; Open in pane mounts the widget.
    const chat = await axe.api<{ id: number }>("POST", "/api/chats/pair", { with: "cos" });
    await axe.api("POST", `/api/chats/${chat.id}/messages`, {
      text: "Saved Deploy Board for everyone: doc:widgets/deploy-board/manifest.json",
      client: "test",
      actor: "bot:cos",
    });
    const ref = page.getByRole("log", { name: "Messages" }).getByRole("button", { name: /^doc:widgets\/deploy-board\/manifest\.json/ });
    await expect(ref).toBeVisible({ timeout: 15_000 });
    await ref.click();
    const openPane = page.getByTestId("preview-open-pane");
    await expect(openPane).toBeVisible();
    await expect(openPane).toHaveAttribute("title", "Open this widget in a canvas pane");
    await page.waitForTimeout(600);
    shot("03-dark-preview-manifest");
    await openPane.click();
    await expect.poll(() => sandboxTitles(app), { timeout: 20_000 }).toEqual(["Deploy Board", "Ops Pulse"]);
    await page.waitForTimeout(500);
    shot("04-dark-two-widgets");

    // Removed from the store: a calm removed state, no actions.
    axe.cli("doc", "rm", "widgets/ops-pulse");
    const removed = page.locator('[data-testid^="generated-removed-"]');
    await expect(removed).toBeVisible({ timeout: 20_000 });
    await expect(removed).toContainText("Removed from the store");
    await expect(removed).toContainText("Ops Pulse is no longer saved.");
    expect(await removed.locator("button").count()).toBe(0);
    await page.waitForTimeout(500);
    shot("05-dark-removed");

    // Light theme.
    await page.getByRole("button", { name: "Switch to light theme" }).click();
    await page.waitForTimeout(600);
    shot("06-light-removed");
    await openWidgetSearch(page);
    await expect(labels).toHaveText(["Deploy Board", "Release Train"], { timeout: 15_000 });
    await page.waitForTimeout(400);
    shot("07-light-cmdk-widgets");
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("cmdk")).toBeHidden();
    await ref.click();
    await expect(page.getByTestId("preview-open-pane")).toBeVisible();
    await page.waitForTimeout(600);
    shot("08-light-preview-manifest");
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("preview-modal")).toBeHidden();
  } finally {
    await app.close();
  }

  // Next start: the removed pane is gone and its split collapsed onto Deploy Board.
  ({ app, page } = await launch(userData));
  try {
    await expect.poll(() => sandboxTitles(app), { timeout: 20_000 }).toEqual(["Deploy Board"]);
    await expect(page.locator('[data-testid^="generated-removed-"]')).toHaveCount(0);
    await page.waitForTimeout(600);
    shot("09-light-after-restart");
  } finally {
    await app.close();
  }
});
