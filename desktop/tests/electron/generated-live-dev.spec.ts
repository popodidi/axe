/**
 * Electron check of the Tier-2 live dev loop (canvas components plan PR 4):
 * - the sandbox page loads Desktop's Quiet `tokens.css` and follows the theme;
 * - republishing a bundle at the same semver shows "Update available" in the
 *   pane header, and the pill (or ↻ Reload) remounts onto the new bundle;
 * - `workspace.pane.configure manifest=…` hot-remounts on a new `entry.ref`;
 * - `workspace.pane.inspect` reports `status`, `error`, `entryRef` and
 *   `blockedEvents` from the running sandbox.
 *
 * Synthetic local fixtures only. Needs a display: on headless Linux run under
 * `xvfb-run -a`. With `AXE_LIVE_DEV_FBDIR` (an `Xvfb -fbdir` directory) and
 * `AXE_LIVE_DEV_SHOTS_DIR`, each step copies the real X framebuffer (XWD).
 */
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { axeBinary, LocalAxe } from "./axe-server";

const axe = new LocalAxe();
const MANIFEST_PATH = "components/live-pulse/manifest.json";
const MANIFEST_REF = `doc:${MANIFEST_PATH}`;

function rc(...args: string[]) {
  const r = spawnSync(axeBinary(), ["rc", ...args], {
    env: { HOME: join(axe.dir, "home"), PATH: "/usr/bin:/bin", AXE_SERVER: axe.url, AXE_RETRY_SECS: "0" },
    encoding: "utf8",
  });
  return { ok: r.status === 0, out: r.stdout, err: r.stderr };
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

function publish(entryRef: string) {
  const f = join(axe.dir, "manifest.json");
  writeFileSync(
    f,
    JSON.stringify({
      schemaVersion: "canvas.component.v1",
      id: "live-pulse",
      version: "1.0.0",
      source: "store",
      title: "Live Pulse",
      entry: { kind: "blob", ref: entryRef },
      sizing: { minWidth: 320, minHeight: 220 },
      requestedCapabilities: [],
      configSchema: { type: "object", additionalProperties: false, properties: {} },
      bindingsSchema: { type: "object", additionalProperties: false, properties: {} },
      defaults: {},
    }),
  );
  axe.cli("doc", "set", MANIFEST_PATH, f, "-m", "live dev publish");
}

// Styled only with the sandbox's Quiet tokens: no colors of its own.
const bundle = (build: number) => `
export default function mount(root, host) {
  root.innerHTML = \`
    <style>
      .wrap { padding: var(--space-2); display: grid; gap: var(--space-12px); }
      .head { display: flex; align-items: center; justify-content: space-between; }
      .title { font-size: var(--text-body); font-weight: var(--weight-semibold); color: var(--text-primary); }
      .sub { color: var(--text-tertiary); font-size: var(--text-label); }
      .pill { display: inline-flex; align-items: center; gap: var(--space-6px); padding: 0 var(--space-10px); height: 22px;
              border-radius: var(--radius-pill); background: var(--card-bg); color: var(--text-secondary); font-size: var(--text-caption); }
      .dot { width: 6px; height: 6px; border-radius: 50%; background: var(--status-success); }
      .grid { display: grid; grid-template-columns: 1fr 1fr; gap: var(--space-1); }
      .card { background: var(--card-bg); border-radius: var(--card-radius); padding: var(--space-12px); }
      .label { color: var(--text-secondary); font-size: var(--text-label); }
      .value { color: var(--text-primary); font-size: var(--text-h2); line-height: var(--lh-h2); font-weight: var(--weight-semibold); margin-top: var(--space-4px); }
      .row { display: flex; justify-content: space-between; padding: var(--space-6px) 0; color: var(--text-secondary); }
      .row + .row { border-top: var(--border-subtle); }
      .row b { color: var(--text-primary); font-weight: var(--weight-medium); }
    </style>
    <div class="wrap">
      <div class="head">
        <div><div class="title">Live Pulse</div><div class="sub" id="build">Build ${build}</div></div>
        <span class="pill"><span class="dot"></span>Healthy</span>
      </div>
      <div class="grid">
        <div class="card"><div class="label">Runs today</div><div class="value">${12 + build}</div></div>
        <div class="card"><div class="label">Median run</div><div class="value">4m ${10 + build}s</div></div>
      </div>
      <div>
        <div class="row"><span>claude-1</span><b>${5 + build} runs</b></div>
        <div class="row"><span>codex-1</span><b>${3 + build} runs</b></div>
      </div>
    </div>\`;
  host.setReadiness("ready");
}
`;

const BROKEN = `export default function mount() { throw new Error("live-pulse: chart data missing"); }`;

test.beforeAll(async () => {
  await axe.start();
  axe.cli("bot", "add", "cos");
  await axe.api("POST", "/api/chats/pair", { with: "cos" });
});

test.afterAll(() => axe.stop());

async function sandboxEval<T>(app: ElectronApplication, expr: string): Promise<T | null> {
  return app.evaluate(async ({ webContents }, js) => {
    const wc = webContents.getAllWebContents().find((w) => w.getURL().startsWith("axe-component://sandbox/"));
    return wc ? ((await wc.executeJavaScript(js)) as T) : null;
  }, expr);
}

function inspect(paneId: string): Record<string, unknown> {
  const r = rc("do", "workspace.pane.inspect", `paneId=${paneId}`, "--json");
  expect(r.ok, r.err).toBe(true);
  return JSON.parse(r.out) as Record<string, unknown>;
}

test("hot-remounts a store component on a new bundle and reports sandbox diagnostics", async () => {
  test.setTimeout(180_000);
  const first = await uploadBundle(bundle(1));
  publish(first);

  const userData = mkdtempSync(join(tmpdir(), "axe-live-dev-userdata-"));
  const scale = process.env.AXE_LIVE_DEV_SCALE;
  const app = await electron.launch({
    args: [
      resolve(import.meta.dirname, "../.."),
      ...(process.platform === "linux" ? ["--no-sandbox"] : []),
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

  try {
    const page: Page = await app.firstWindow();
    await expect(page.getByRole("button", { name: "Switch chat (current: cos)" })).toBeVisible({ timeout: 30_000 });
    await expect.poll(() => rc("list").out, { timeout: 30_000 }).toContain(hostname());
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setBounds({ x: 0, y: 0, width: 1280, height: 800 }));
    expect(rc("set", "companion.form=hidden", "settings.theme=dark").ok).toBe(true);
    const notNow = page.getByRole("button", { name: "Not now" });
    if (await notNow.isVisible().catch(() => false)) await notNow.click();

    const opened = rc("do", "workspace.pane.open", "component=live-pulse", `manifest=${MANIFEST_REF}`, "waitReady=true", "--json");
    expect(opened.ok, opened.err).toBe(true);
    const paneId = (JSON.parse(opened.out) as { paneId: string }).paneId;
    await expect.poll(() => sandboxEval<string>(app, `document.getElementById("build")?.textContent ?? ""`), { timeout: 15_000 }).toBe("Build 1");

    // Quiet tokens reach the sandbox and follow the theme on <html>.
    expect(await sandboxEval<string>(app, `getComputedStyle(document.body).backgroundColor`)).toBe("rgb(36, 36, 36)");
    expect(await sandboxEval<string>(app, `getComputedStyle(document.documentElement).getPropertyValue("--text-primary").trim()`)).toBe("#f5f6f8");
    expect(inspect(paneId)).toMatchObject({ status: "ready", error: null, entryRef: first, blockedEvents: [] });
    const header = page.getByTestId(`pane-header-${paneId}`);
    await expect(header.getByRole("button", { name: "Reload component" })).toBeVisible();
    await page.waitForTimeout(400);
    shot("01-dark-pane");

    // Same semver, new bundle in the store: the header offers it, the pane does not swap by itself.
    const second = await uploadBundle(bundle(2));
    publish(second);
    const pill = page.getByTestId(`generated-update-${paneId}`);
    await expect(pill).toBeVisible({ timeout: 15_000 });
    expect(await sandboxEval<string>(app, `document.getElementById("build").textContent`)).toBe("Build 1");
    await page.waitForTimeout(300);
    shot("02-dark-update-available");
    await pill.click();
    await expect.poll(() => sandboxEval<string>(app, `document.getElementById("build")?.textContent ?? ""`), { timeout: 15_000 }).toBe("Build 2");
    await expect(pill).toBeHidden();
    expect(inspect(paneId)).toMatchObject({ status: "ready", entryRef: second });

    // Live dev publish through RC: a broken bundle at the same semver remounts and reports its error.
    const broken = await uploadBundle(BROKEN);
    publish(broken);
    const conf = rc("do", "workspace.pane.configure", `paneId=${paneId}`, `manifest=${MANIFEST_REF}`, "--json");
    expect(conf.ok, conf.err).toBe(true);
    expect(JSON.parse(conf.out)).toMatchObject({ paneId, entryRef: broken, applied: "remount" });
    await expect.poll(() => inspect(paneId).status, { timeout: 15_000 }).toBe("error");
    expect(inspect(paneId)).toMatchObject({ entryRef: broken, error: expect.stringContaining("chart data missing") });
    await expect(page.getByTestId(`generated-error-${paneId}`)).toBeVisible();
    await page.waitForTimeout(300);
    shot("03-dark-error");

    // Fix in the store, then ↻ Reload picks it up.
    publish(second);
    await header.getByRole("button", { name: "Reload component" }).click();
    await expect.poll(() => sandboxEval<string>(app, `document.getElementById("build")?.textContent ?? ""`), { timeout: 15_000 }).toBe("Build 2");
    expect(inspect(paneId)).toMatchObject({ status: "ready", error: null, entryRef: second });

    // Light theme: the sandbox follows.
    expect(rc("set", "settings.theme=light").ok).toBe(true);
    await expect.poll(() => sandboxEval<string>(app, `getComputedStyle(document.body).backgroundColor`), { timeout: 10_000 }).toBe("rgb(255, 255, 255)");
    await page.waitForTimeout(400);
    shot("04-light-pane");
    const third = await uploadBundle(bundle(3));
    publish(third);
    await expect(pill).toBeVisible({ timeout: 15_000 });
    await page.waitForTimeout(300);
    shot("05-light-update-available");
    publish(broken);
    expect(rc("do", "workspace.pane.configure", `paneId=${paneId}`, `manifest=${MANIFEST_REF}`).ok).toBe(true);
    await expect(page.getByTestId(`generated-error-${paneId}`)).toBeVisible({ timeout: 15_000 });
    await page.waitForTimeout(300);
    shot("06-light-error");
  } finally {
    await app.close();
  }
});
