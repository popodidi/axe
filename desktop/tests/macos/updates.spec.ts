/**
 * The packaged app's updates on a real Mac (axe-desktop-app.md §5 PR 5
 * Verify): `AXE_DESKTOP_APP=<path to Axe.app>` (a release build,
 * e.g. mounted from its `.dmg`; without it, the unpackaged build in out/).
 *
 * 1. Against a fake GitHub on loopback (`AXE_DESKTOP_UPDATE_API`) with a
 *    newer `v*` release: the unsigned build shows "Update available —
 *    Download DMG ↗" above the HUD and in the menu bar (with its badge),
 *    and Download DMG opens that release's `.dmg`.
 * 2. Against the real GitHub API (packaged only): a check completes on the
 *    real release list (nothing newer, an offer, or GitHub's rate limit
 *    reported), never a malformed-feed error.
 *
 * `AXE_DESKTOP_SHOTS=<dir>` keeps screenshots.
 */
import { _electron as electron, expect, test, type ElectronApplication } from "@playwright/test";
import { createServer, type Server } from "node:http";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { UpdateState } from "../../src/shared/updates";
import { FakeGithub } from "../../src/test/fake-github";

const APP = process.env.AXE_DESKTOP_APP;
const shots = process.env.AXE_DESKTOP_SHOTS;
if (shots) mkdirSync(shots, { recursive: true });
let server: Server;
let gh: FakeGithub;
let base = "";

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
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

test.afterAll(() => new Promise<void>((ok) => server.close(() => ok())));

async function launch(env: Record<string, string>, useServer = true): Promise<ElectronApplication> {
  const home = mkdtempSync(join(tmpdir(), "axe-desktop-updates-"));
  const app = await electron.launch({
    ...(APP ? { executablePath: join(APP, "Contents", "MacOS", "Axe"), args: [] } : { args: [resolve(import.meta.dirname, "../.."), ...(process.platform === "linux" ? ["--no-sandbox"] : [])] }),
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: home,
      DISPLAY: process.env.DISPLAY ?? "",
      XAUTHORITY: process.env.XAUTHORITY ?? "",
      ...(useServer ? { AXE_SERVER: "http://127.0.0.1:9" } : {}),
      AXE_TOKEN_FILE: join(home, "no-token"),
      AXE_DESKTOP_USER_DATA: join(home, "user-data"),
      AXE_DESKTOP_SUPERVISOR: "none",
      AXE_DESKTOP_TRAY: "1",
      AXE_DESKTOP_TEST_HOOKS: "1",
      ...env,
    },
  });
  await app.evaluate(({ shell }) => {
    const g = globalThis as { __opened?: string[] };
    g.__opened = [];
    shell.openExternal = async (url: string) => void g.__opened!.push(url);
  });
  return app;
}

type Hooks = {
  updates: { state: UpdateState; check(): Promise<UpdateState>; whenIdle(): Promise<void> };
  tray: { items(): { id: string; label: string }[]; badged: boolean };
};

test("first launch without AXE_SERVER opens responsive setup", async () => {
  gh = new FakeGithub(base, `${base}/popodidi/axe/releases/download`);
  const app = await launch({ AXE_DESKTOP_UPDATE_API: base }, false);
  try {
    if (APP) expect(await app.evaluate(({ app }) => app.getName())).toBe("Axe");
    const page = await app.firstWindow();
    await expect(page.getByTestId("profile-setup")).toBeVisible();
    await page.getByText("Remote Server", { exact: true }).click();
    await expect(page.getByLabel("Server URL")).toBeVisible();
    await page.getByText("This Mac (Local)", { exact: true }).click();
    await expect(page.getByLabel("Server URL")).toBeHidden();
  } finally {
    await app.close();
  }
});

test("a newer release on the feed: the unsigned build prompts and opens the DMG", async () => {
  // Above any build's version; its schema above any database's.
  const next = "99.0.0";
  gh = new FakeGithub(base, `${base}/popodidi/axe/releases/download`);
  gh.publish({ version: next, channel: "beta", schema: 999 });
  const app = await launch({ AXE_DESKTOP_UPDATE_API: base });
  const version = await app.evaluate(({ app }) => app.getVersion());
  const page = await app.firstWindow();
  const banner = page.getByTestId("update-banner");
  await expect(banner).toHaveText(`Update available (v${next})—Download DMG ↗`, { timeout: 30_000 });
  if (shots) await page.screenshot({ path: join(shots, "macos-update-banner.png") });
  const state = await app.evaluate(() => (globalThis as unknown as { __axeDesktop: Hooks }).__axeDesktop.updates.state);
  expect(state).toMatchObject({ mode: "unsigned", current: version, phase: "available", channel: "beta" });
  const tray = await app.evaluate(() => {
    const t = (globalThis as unknown as { __axeDesktop: Hooks }).__axeDesktop.tray;
    return { items: t.items(), badged: t.badged };
  });
  expect(tray.badged).toBe(true);
  expect(tray.items.find((i) => i.id === "update-download")?.label).toBe(`Update Available (v${next}) — Download DMG ↗`);
  await banner.getByRole("button", { name: "Download DMG ↗" }).click();
  await expect
    .poll(() => app.evaluate(() => (globalThis as { __opened?: string[] }).__opened))
    .toEqual([`${base}/popodidi/axe/releases/download/v${next}/Axe-${next}-arm64.dmg`]);
  await app.close();
});

test("the real GitHub feed: a check completes", async () => {
  test.skip(!APP, "the packaged app only (a development build does not check)");
  const app = await launch({});
  await app.firstWindow();
  const state = await app.evaluate(async () => {
    const u = (globalThis as unknown as { __axeDesktop: Hooks }).__axeDesktop.updates;
    await u.whenIdle();
    return u.check();
  });
  console.log(`real feed: ${JSON.stringify(state)}`);
  expect(state.mode).toBe("unsigned");
  if (state.phase === "error") expect(state.error).toMatch(/rate limit/);
  else expect(["up_to_date", "available", "held"]).toContain(state.phase);
  await app.close();
});
