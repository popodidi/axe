/**
 * Electron check of widgets as chat refs (task 4353):
 * - `widget:<id>` in a bot's message is stored as a ref and shows as a pill;
 * - a click previews the live widget in the Preview Modal (its own sandbox
 *   view, destroyed when the modal closes);
 * - ⌘-click (Ctrl elsewhere) mounts it in a canvas pane, ⌘⇧-click in a new tab;
 * - a pasted link to the manifest is the same ref.
 *
 * Synthetic local fixtures only; needs an `axe` with the `widget` ref kind.
 * On headless Linux run under `xvfb-run -a`. With `AXE_LIVE_DEV_FBDIR` (an
 * `Xvfb -fbdir` directory) and `AXE_LIVE_DEV_SHOTS_DIR`, each step copies the
 * real X framebuffer (XWD).
 */
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { copyFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { LocalAxe } from "./axe-server";

const axe = new LocalAxe();
const MOD = process.platform === "darwin" ? "Meta" : "Control";

function shot(name: string) {
  const fb = process.env.AXE_LIVE_DEV_FBDIR;
  const out = process.env.AXE_LIVE_DEV_SHOTS_DIR;
  if (!fb || !out) return;
  mkdirSync(out, { recursive: true });
  copyFileSync(join(fb, "Xvfb_screen0"), join(out, `${name}.xwd`));
}

// Styled only with the sandbox's Quiet tokens: no colors of its own.
const BUNDLE = `
export default function mount(root, host) {
  const rows = [["Runs today", "18"], ["Median run", "4m 12s"], ["Escalated", "1"]];
  root.innerHTML = \`
    <style>
      .wrap { padding: var(--space-2); display: grid; gap: var(--space-12px); }
      .title { font-size: var(--text-body); font-weight: var(--weight-semibold); color: var(--text-primary); }
      .card { background: var(--card-bg); border-radius: var(--card-radius); padding: var(--space-6px) var(--space-12px); }
      .row { display: flex; justify-content: space-between; padding: var(--space-6px) 0; color: var(--text-secondary); }
      .row + .row { border-top: var(--border-subtle); }
      .row b { color: var(--text-primary); font-weight: var(--weight-medium); }
    </style>
    <div class="wrap" data-title="Ops Pulse">
      <div class="title">Ops Pulse</div>
      <div class="card">\${rows.map(([k, v]) => \`<div class="row"><span>\${k}</span><b>\${v}</b></div>\`).join("")}</div>
    </div>\`;
  host.setReadiness("ready");
}
`;

async function publish() {
  const res = await fetch(`${axe.url}/api/blobs`, { method: "POST", headers: { "content-type": "text/javascript" }, body: Buffer.from(BUNDLE, "utf8") });
  expect(res.ok).toBe(true);
  const sha = ((await res.json()) as { sha256: string }).sha256;
  const f = join(axe.dir, "ops-pulse.json");
  writeFileSync(
    f,
    JSON.stringify({
      schemaVersion: "canvas.widget.v1",
      id: "ops-pulse",
      version: "2.1.0",
      source: "store",
      title: "Ops Pulse",
      description: "Runs and escalations today",
      entry: { kind: "blob", ref: `blob:${sha}` },
      sizing: { minWidth: 320, minHeight: 220 },
      requestedCapabilities: [],
      configSchema: { type: "object", additionalProperties: false, properties: {} },
      bindingsSchema: { type: "object", additionalProperties: false, properties: {} },
      defaults: {},
    }),
  );
  axe.cli("doc", "set", "widgets/ops-pulse/manifest.json", f, "-m", "publish ops-pulse");
}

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
      if (wc.isDestroyed() || !wc.getURL().startsWith("axe-widget://sandbox/")) continue;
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

test("a widget ref is a pill that previews, opens in a pane and in a new tab", async () => {
  test.setTimeout(240_000);
  await publish();
  const chat = await axe.api<{ id: number }>("POST", "/api/chats/pair", { with: "cos" });
  const posted = await axe.api<{ refs: { kind: string; id: string }[] }>("POST", `/api/chats/${chat.id}/messages`, {
    text: "Pinned widget:ops-pulse for the morning check.",
    client: "test",
    actor: "bot:cos",
  });
  expect(posted.refs).toEqual([{ kind: "widget", id: "ops-pulse" }]);

  const { app, page } = await launch(mkdtempSync(join(tmpdir(), "axe-widget-refs-userdata-")));
  try {
    const messages = page.getByRole("log", { name: "Messages" });
    const pill = messages.getByRole("button", { name: "widget:ops-pulse Ops Pulse, v2.1.0" });
    for (const theme of ["dark", "light"] as const) {
      if (theme === "light") await page.getByRole("button", { name: "Switch to light theme" }).click();
      else if (await page.getByRole("button", { name: "Switch to dark theme" }).isVisible().catch(() => false)) {
        await page.getByRole("button", { name: "Switch to dark theme" }).click();
      }
      await expect(pill).toBeVisible({ timeout: 15_000 });
      await page.waitForTimeout(500);
      shot(`${theme}-1-chat-pill`);

      // Click: the Preview Modal runs the live widget in its own sandbox view.
      await pill.click();
      const modal = page.getByTestId("preview-modal");
      await expect(modal).toHaveAttribute("data-kind", "widget");
      // One more sandbox view than the canvas holds (none in dark; the pane and tab after).
      const before = theme === "dark" ? [] : ["Ops Pulse", "Ops Pulse"];
      await expect.poll(() => sandboxTitles(app), { timeout: 20_000 }).toEqual([...before, "Ops Pulse"]);
      await expect(modal.getByTestId("preview-open-pane")).toHaveAttribute("title", "Open this widget in a canvas pane");
      await expect(modal.getByRole("heading")).toHaveText("Ops Pulse", { timeout: 20_000 });
      await page.waitForTimeout(700);
      shot(`${theme}-2-preview-modal`);
      await page.keyboard.press("Escape");
      await expect(modal).toBeHidden();
      await expect.poll(() => sandboxTitles(app), { timeout: 10_000 }).toEqual(before);

      if (theme === "dark") {
        // ⌘-click: a canvas pane.
        await pill.click({ modifiers: [MOD] });
        await expect.poll(() => sandboxTitles(app), { timeout: 20_000 }).toEqual(["Ops Pulse"]);
        await expect(page.getByTestId("preview-modal")).toBeHidden();
        // ⌘⇧-click: a new canvas tab holding a second mount.
        await pill.click({ modifiers: [MOD, "Shift"] });
        await expect.poll(() => sandboxTitles(app), { timeout: 20_000 }).toEqual(["Ops Pulse", "Ops Pulse"]);
        await expect(page.getByTestId("canvas-tab-list").getByRole("tab")).toHaveCount(2);
      }
      await page.waitForTimeout(700);
      shot(`${theme}-3-pane-open`);
    }

    // A pasted portal link to the manifest is the same ref.
    const linked = await axe.api<{ refs: { kind: string; id: string }[] }>("POST", `/api/chats/${chat.id}/messages`, {
      text: `Also at ${axe.url}/d/widgets/ops-pulse/manifest.json`,
      client: "test",
      actor: "bot:cos",
    });
    expect(linked.refs).toEqual([{ kind: "widget", id: "ops-pulse" }]);
  } finally {
    await app.close();
  }
});
