/**
 * Remote control end to end: the built app connects to a real local axe
 * (`axe mono`) with `?rc=1`, and `axe rc` against that server lists it,
 * reads its manifest and state, moves the companion, opens search and gets
 * the app's own validation errors; once the app quits, a call fails at
 * once with `rc_offline`.
 *
 * Needs a display: on a headless Linux run it under `xvfb-run -a`.
 */
import { _electron as electron, expect, test } from "@playwright/test";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { axeBinary, LocalAxe } from "./axe-server";

const axe = new LocalAxe();
const userData = mkdtempSync(join(tmpdir(), "axe-desktop-userdata-"));

/** `axe rc ...` against the local server: exit status and output. */
function rc(...args: string[]) {
  const r = spawnSync(axeBinary(), ["rc", ...args], { env: { HOME: join(axe.dir, "home"), PATH: "/usr/bin:/bin", AXE_SERVER: axe.url, AXE_RETRY_SECS: "0" }, encoding: "utf8" });
  return { ok: r.status === 0, out: r.stdout, err: r.stderr };
}

/** Spawns `axe rc watch ... --json` and collects parsed NDJSON events. */
function spawnWatch(args: string[], extraEnv: Record<string, string> = {}) {
  const child = spawn(axeBinary(), ["rc", "watch", ...args, "--json"], {
    env: { HOME: join(axe.dir, "home"), PATH: "/usr/bin:/bin", AXE_SERVER: axe.url, AXE_RETRY_SECS: "0", ...extraEnv },
  });
  const events: Record<string, unknown>[] = [];
  let buf = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    buf += chunk;
    let idx: number;
    while ((idx = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (line) events.push(JSON.parse(line) as Record<string, unknown>);
    }
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });
  const exit = new Promise<number | null>((res) => child.on("close", (code) => res(code)));
  return { child, events, getStderr: () => stderr, exit };
}

test.beforeAll(async () => {
  await axe.start();
});

test.afterAll(() => axe.stop());

test("axe rc lists the app, reads and moves its companion, and fails fast once it is gone", async () => {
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
    },
  });
  const page = await app.firstWindow();
  const shell = page.locator("[data-form]").first();
  await expect(shell).toHaveAttribute("data-form", "card", { timeout: 30_000 });

  // Listed once its socket registered.
  await expect.poll(() => rc("list").out, { timeout: 30_000 }).toContain(hostname());
  const list = rc("list");
  test.info().annotations.push({ type: "axe rc list", description: list.out.trim() });
  expect(list.out).toContain("axe_desktop_app");

  const shown = rc("show");
  expect(shown.ok, shown.err).toBe(true);
  test.info().annotations.push({ type: "axe rc show", description: shown.out.trim() });
  expect(shown.out).toContain('path companion.form = "card"');
  expect(shown.out).toContain("pill|card|focus|side");
  expect(shown.out).toContain("action search.open");

  // Moves the companion: docked, on the left, 420 px wide.
  const set = rc("set", "companion.form=side", "companion.side=left", "companion.width=420");
  expect(set.ok, set.err).toBe(true);
  test.info().annotations.push({ type: "axe rc set", description: set.out.trim() });
  await expect(shell).toHaveAttribute("data-form", "side");
  await expect(shell).toHaveAttribute("data-side", "left");
  await page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished)));
  await page.screenshot({ path: test.info().outputPath("rc-side-left.png") });
  // Saved with the profile, as Settings saves it.
  const profiles = await page.evaluate(() => (window as unknown as { axe: { getProfiles(): Promise<{ profiles: { client: { companionSide?: string; sideWidth?: number } }[] }> } }).axe.getProfiles());
  expect(profiles.profiles[0].client).toMatchObject({ companionSide: "left", sideWidth: 420 });

  // The app validates: out of range, unknown path.
  const bad = rc("set", "companion.width=900");
  expect(bad.ok).toBe(false);
  expect(bad.err).toContain("rc_invalid");
  const unknown = rc("set", "companion.sid=left");
  expect(unknown.err).toContain("rc_unknown");
  expect(unknown.err).toContain("companion.side");

  expect(rc("do", "search.open").out).toContain("search.open: done");
  await expect(page.getByTestId("cmdk-panel")).toBeVisible();
  await page.keyboard.press("Escape");
  expect(rc("set", "companion.form=card").ok).toBe(true);
  await expect(shell).toHaveAttribute("data-form", "card");

  // Watch streams: two isolated streams (one filtered to companion.form, one to companion.width via AXE_RC_CLIENT).
  const wForm = spawnWatch(["companion.form", "--client", hostname()]);
  const wWidth = spawnWatch(["companion.width"], { AXE_RC_CLIENT: hostname() });
  await expect.poll(() => wForm.events.length, { timeout: 10_000 }).toBeGreaterThanOrEqual(1);
  await expect.poll(() => wWidth.events.length, { timeout: 10_000 }).toBeGreaterThanOrEqual(1);
  expect(wForm.events[0]).toMatchObject({ type: "snapshot", state: { "companion.form": "card" } });
  expect(wForm.events[0].state).not.toHaveProperty("companion.width");
  expect(wWidth.events[0]).toMatchObject({ type: "snapshot", state: { "companion.width": 420 } });
  expect(wWidth.events[0].state).not.toHaveProperty("companion.form");

  // State change via owner `axe rc set`: form stream receives patch, width stream stays isolated.
  expect(rc("set", "companion.form=side").ok).toBe(true);
  await expect.poll(() => wForm.events.length, { timeout: 10_000 }).toBeGreaterThanOrEqual(2);
  expect(wForm.events[1]).toMatchObject({ type: "patch", patch: { "companion.form": "side" } });
  const revAfterSet = wForm.events[1].rev as number;
  expect(revAfterSet).toBeGreaterThan(wForm.events[0].rev as number);
  expect(wWidth.events).toHaveLength(1);

  // Local UI change (⌘B / Ctrl+B dock toggle): watched stream receives patch with higher rev.
  await page.keyboard.press(process.platform === "darwin" ? "Meta+b" : "Control+b");
  await expect(shell).toHaveAttribute("data-form", "card", { timeout: 10_000 });
  await expect.poll(() => wForm.events.length, { timeout: 10_000 }).toBeGreaterThanOrEqual(3);
  const localPatch = wForm.events[wForm.events.length - 1];
  expect(localPatch.type).toBe("patch");
  expect(localPatch.rev as number).toBeGreaterThan(revAfterSet);
  expect((localPatch.patch as Record<string, unknown>)["companion.form"]).toBe("card");

  // Cancelling wWidth cleans up cleanly; subsequent width changes do not disturb wForm.
  wWidth.child.kill("SIGTERM");
  await wWidth.exit;
  expect(rc("set", "companion.width=460").ok).toBe(true);
  await page.waitForTimeout(100);
  expect(wForm.events).toHaveLength(3);

  await app.close();
  // Disconnect ends the open watch stream with a terminal `offline` event.
  expect(await wForm.exit).toBe(0);
  expect(wForm.events[wForm.events.length - 1]).toMatchObject({ type: "offline", code: "rc_offline" });

  // Gone: off the list, and calls (including watch) fail at once (R5), not after a wait.
  await expect.poll(() => rc("list").out, { timeout: 15_000 }).not.toContain(hostname());
  const t = Date.now();
  const off = rc("set", "companion.form=side");
  test.info().annotations.push({ type: "axe rc set (offline)", description: `${off.err.trim()} (${Date.now() - t} ms)` });
  expect(off.ok).toBe(false);
  expect(off.err).toContain("rc_offline");
  expect(Date.now() - t).toBeLessThan(3000);
  const offWatch = rc("watch", "--json");
  expect(offWatch.ok).toBe(false);
  expect(offWatch.err).toContain("rc_offline");
});
