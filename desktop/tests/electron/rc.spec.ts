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
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import WebSocket from "ws";
import { NODE_PROTOCOL } from "../../src/shared/protocol";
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
  await expect(shell).toHaveAttribute("data-form", "side", { timeout: 30_000 });

  // Listed once its socket registered.
  await expect.poll(() => rc("list").out, { timeout: 30_000 }).toContain(hostname());
  const list = rc("list");
  test.info().annotations.push({ type: "axe rc list", description: list.out.trim() });
  expect(list.out).toContain("axe_desktop_app");

  const shown = rc("show");
  expect(shown.ok, shown.err).toBe(true);
  test.info().annotations.push({ type: "axe rc show", description: shown.out.trim() });
  expect(shown.out).toContain('path companion.form = "side"');
  expect(shown.out).toContain("hidden|full|side");
  expect(shown.out).toContain("action search.open");

  expect(rc("set", "companion.form=hidden").ok).toBe(true);
  await expect(shell).toHaveAttribute("data-form", "hidden");
  await expect(page.getByTestId("hud-pill")).toHaveCount(0);

  // Obsolete focus form is explicitly rejected by RC validation.
  const badFocus = rc("set", "companion.form=focus");
  expect(badFocus.ok).toBe(false);
  expect(badFocus.err).toContain("rc_invalid");

  // Moves the companion: docked, on the left, 420 px wide.
  const set = rc("set", "companion.form=side", "companion.side=left", "companion.width=420");
  expect(set.ok, set.err).toBe(true);
  test.info().annotations.push({ type: "axe rc set", description: set.out.trim() });
  await expect(shell).toHaveAttribute("data-form", "side");
  await expect(shell).toHaveAttribute("data-side", "left");
  await page.evaluate(() => Promise.allSettled(document.getAnimations().map((a) => a.finished)));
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
  expect(rc("set", "companion.form=full").ok).toBe(true);
  await expect(shell).toHaveAttribute("data-form", "full");

  // Watch streams: two isolated streams (one filtered to companion.form, one to companion.width via AXE_RC_CLIENT).
  const wForm = spawnWatch(["companion.form", "--client", hostname()]);
  const wWidth = spawnWatch(["companion.width"], { AXE_RC_CLIENT: hostname() });
  await expect.poll(() => wForm.events.length, { timeout: 10_000 }).toBeGreaterThanOrEqual(1);
  await expect.poll(() => wWidth.events.length, { timeout: 10_000 }).toBeGreaterThanOrEqual(1);
  expect(wForm.events[0]).toMatchObject({ type: "snapshot", state: { "companion.form": "full" } });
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

  // Local UI change (⌘⇧B / Ctrl+Shift+B layout toggle): watched stream receives patch with higher rev.
  await page.keyboard.press(process.platform === "darwin" ? "Meta+Shift+KeyB" : "Control+Shift+KeyB");
  await expect(shell).toHaveAttribute("data-form", "full", { timeout: 10_000 });
  await expect.poll(() => wForm.events.length, { timeout: 10_000 }).toBeGreaterThanOrEqual(3);
  const localPatch = wForm.events[wForm.events.length - 1];
  expect(localPatch.type).toBe("patch");
  expect(localPatch.rev as number).toBeGreaterThan(revAfterSet);
  expect((localPatch.patch as Record<string, unknown>)["companion.form"]).toBe("full");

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

test("bot per-run consent, watching, driving, human-input pause, takeover, undo, settings and reduced motion", async () => {
  // Start an isolated auth-enabled axe mono so we can mint real bot run tokens via the API.
  const authDir = mkdtempSync(join(tmpdir(), "axe-rc-p3-e2e-"));
  const authHome = join(authDir, "home");
  const authUserData = mkdtempSync(join(tmpdir(), "axe-rc-p3-userdata-"));
  mkdirSync(authHome, { recursive: true });

  // Pick a free loopback port.
  const { createServer } = await import("node:net");
  const port = await new Promise<number>((res, rej) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => res(p));
    });
    s.on("error", rej);
  });
  const url = `http://127.0.0.1:${port}`;
  const mono = spawn(axeBinary(), ["mono", "--listen", `127.0.0.1:${port}`, "--auth"], {
    env: { HOME: authHome, PATH: "/usr/bin:/bin", AXE_SERVER: url },
    stdio: "ignore",
  });
  const tokenFile = join(authHome, ".config", "axe", "token");
  try {
    await expect
      .poll(
        async () => {
          try {
            return (await fetch(`${url}/healthz`)).ok;
          } catch {
            return false;
          }
        },
        { timeout: 30_000 },
      )
      .toBe(true);
    const ownerToken = readFileSync(tokenFile, "utf8").trim();
    const apiCall = async (method: string, path: string, token: string, body?: unknown) => {
      const res = await fetch(`${url}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          "x-axe-protocol": "2",
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      return { status: res.status, json };
    };
    const cliWith = (token: string, actor: string | null, ...args: string[]) => {
      const env: Record<string, string> = {
        HOME: authHome,
        PATH: "/usr/bin:/bin",
        AXE_SERVER: url,
        AXE_TOKEN: token,
        AXE_RETRY_SECS: "0",
      };
      if (actor) env.AXE_ACTOR = actor;
      const r = spawnSync(axeBinary(), args, { env, encoding: "utf8" });
      return { ok: r.status === 0, out: r.stdout, err: r.stderr };
    };
    const spawnCliWith = (token: string, actor: string | null, ...args: string[]) => {
      const env: Record<string, string> = {
        HOME: authHome,
        PATH: "/usr/bin:/bin",
        AXE_SERVER: url,
        AXE_TOKEN: token,
        AXE_RETRY_SECS: "0",
      };
      if (actor) env.AXE_ACTOR = actor;
      const child = spawn(axeBinary(), args, { env });
      let out = "";
      let err = "";
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (d: string) => (out += d));
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (d: string) => (err += d));
      const done = new Promise<{ ok: boolean; out: string; err: string }>((res) =>
        child.on("close", (code) => res({ ok: code === 0, out, err })),
      );
      return { child, done };
    };

    // A node of an old release (its level is also Axe Desktop's) waits for its upgrade: Desktop connects all the same.
    const old = await apiCall("POST", "/api/dispatcher/register", ownerToken, { id: "old-node", generation: "", protocol: 2 });
    // `MIN_NODE_PROTOCOL` (crates/axe-core/src/version.rs), which may stay below the current level.
    expect(old.json.server).toMatchObject({ min_protocol: 4 });

    // Register a dedicated test node so the local mono node never runs our fixture bot's wakes.
    const reg = await apiCall("POST", "/api/dispatcher/register", ownerToken, { id: "e2e-node", generation: "", protocol: NODE_PROTOCOL, relay_ids: true });
    expect(reg.status).toBe(200);
    const gen = reg.json.generation as string;
    // Its link: the server pushes work there. It has no room until a test run is minted.
    const link = new WebSocket(`${url.replace("http", "ws")}/api/dispatcher/connect?id=e2e-node&generation=${gen}`, { headers: { authorization: `Bearer ${ownerToken}` } });
    let onOffer: ((fence: number) => void) | null = null;
    link.on("message", (data) => {
      const q = JSON.parse(String(data)) as { kind?: string; rid?: unknown; fence_token?: number; work?: { bot?: string; context?: string } };
      const take = q.kind === "dispatch_bot" && q.work?.bot === "cos" && q.work.context === "background" ? onOffer : null;
      const answer = take ? { status: "accepted" } : q.kind?.startsWith("dispatch_") ? { status: "busy" } : { ok: true };
      link.send(JSON.stringify({ ...answer, ...(q.rid === undefined ? {} : { rid: q.rid }) }));
      if (take) {
        onOffer = null;
        take(q.fence_token as number);
      }
    });
    await new Promise<void>((ok, fail) => link.once("open", ok).once("error", fail));
    const room = (bots: number) => link.send(JSON.stringify({ kind: "node_telemetry", telemetry: { tasks_free: 0, bots_free: bots, tasks: false, bots: bots > 0 } }));
    room(0);
    const addBot = cliWith(ownerToken, null, "bot", "add", "cos", "--node", "e2e-node");
    expect(addBot.ok, addBot.err).toBe(true);

    let wakeSeq = 0;
    const mintBotRun = async (opId: string) => {
      wakeSeq += 1;
      const at = `2020-01-01T00:00:${String(wakeSeq).padStart(2, "0")}Z`;
      expect(cliWith(ownerToken, null, "bot", "wake", "cos", "--at", at, "--note", opId).ok).toBe(true);
      const offered = new Promise<number>((ok) => (onOffer = ok));
      room(1);
      const fence = await offered;
      room(0);
      const claim = await apiCall("POST", "/api/dispatcher/operation", ownerToken, {
        op: "bot_claim",
        operation_id: opId,
        dispatcher: "e2e-node",
        generation: gen,
        body: { bot: "cos", context: "background", claim: opId, fence },
      });
      expect(claim.status).toBe(200);
      const run = claim.json.run as number;
      const tok = await apiCall("POST", "/api/dispatcher/operation", ownerToken, {
        op: "run_token",
        operation_id: `${opId}-tok`,
        dispatcher: "e2e-node",
        generation: gen,
        body: { run, fence },
      });
      expect(tok.status).toBe(200);
      return { run, fence, token: tok.json.token as string, rcClients: claim.json.rc_clients };
    };

    const galleryDir = process.env.AXE_RC_GALLERY_DIR;
    const recordVideo = galleryDir ? { dir: galleryDir, size: { width: 1280, height: 800 } } : undefined;
    const app = await electron.launch({
      args: [resolve(import.meta.dirname, "../.."), ...(process.platform === "linux" ? ["--no-sandbox"] : [])],
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: join(authDir, "desktop-home"),
        DISPLAY: process.env.DISPLAY ?? "",
        XAUTHORITY: process.env.XAUTHORITY ?? "",
        AXE_SERVER: url,
        AXE_TOKEN: ownerToken,
        AXE_DESKTOP_USER_DATA: authUserData,
      },
      ...(recordVideo ? { recordVideo } : {}),
    });
    const page = await app.firstWindow();
    const shell = page.locator("[data-form]").first();
    await expect(shell).toHaveAttribute("data-form", "side", { timeout: 30_000 });
    await expect.poll(() => cliWith(ownerToken, null, "rc", "list").out, { timeout: 30_000 }).toContain(hostname());
    expect(cliWith(ownerToken, null, "rc", "set", "companion.form=full").ok).toBe(true);
    await expect(shell).toHaveAttribute("data-form", "full", { timeout: 10_000 });

    const run1 = await mintBotRun("rc-e2e-1");
    // Eligible connected Desktop was injected into bot_claim!
    expect(Array.isArray(run1.rcClients)).toBe(true);
    expect((run1.rcClients as { name: string }[])[0].name).toBe(hostname());

    // Ensure deterministic dark theme at wide viewport before capturing dark+wide consent.
    expect(cliWith(ownerToken, null, "rc", "set", "settings.theme=dark").ok).toBe(true);

    // Open global search (⌘K) first, then bot calls `axe rc set` (waiting for consent) ->
    // consent dialog stacks ABOVE ⌘K with all three choices while the CLI waits in flight!
    await page.keyboard.press(process.platform === "darwin" ? "Meta+k" : "Control+k");
    await expect(page.getByTestId("cmdk-panel")).toBeVisible();
    const pendingFirst = spawnCliWith(
      run1.token,
      "bot:cos",
      "rc",
      "--reason",
      "dock the companion beside the workspace",
      "set",
      "companion.form=side",
      "companion.width=420",
    );
    await expect(page.getByTestId("rc-consent-dialog")).toBeVisible({ timeout: 10_000 });
    await expect(page.getByTestId("rc-consent-once")).toBeVisible();
    await expect(page.getByTestId("rc-consent-run")).toBeVisible();
    await expect(page.getByTestId("rc-consent-always")).toBeVisible();
    await expect(page.getByTestId("rc-consent-deny")).toBeVisible();
    if (galleryDir) await page.screenshot({ path: join(galleryDir, "01-consent-dark-wide.png") });

    // 1. Allow once -> closes consent, executes THAT EXACT pending `set` once in run1,
    // shows attribution with Undo, and does NOT leave a persistent Driving pill!
    await page.getByTestId("rc-consent-once").click();
    await expect(page.getByTestId("rc-consent-dialog")).toBeHidden();
    const firstRes = await pendingFirst.done;
    expect(firstRes.ok, firstRes.err).toBe(true);
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("cmdk-panel")).toBeHidden();

    await expect(shell).toHaveAttribute("data-form", "side");
    await expect(page.getByTestId("rc-drive-frame")).toHaveAttribute("data-state", "idle");
    await expect(page.getByTestId("rc-drive-pill")).toBeHidden();
    await expect(page.getByTestId("rc-attribution")).toBeVisible();
    await expect(page.getByTestId("rc-undo-one")).toBeVisible();

    // 2. Next action in the same run prompts again -> click Allow this run!
    const pendingRunGrant = spawnCliWith(run1.token, "bot:cos", "rc", "--reason", "switch to light theme", "set", "settings.theme=light");
    await expect(page.getByTestId("rc-consent-dialog")).toBeVisible({ timeout: 10_000 });
    await page.getByTestId("rc-consent-run").click();
    await expect(page.getByTestId("rc-consent-dialog")).toBeHidden();
    const lightRes = await pendingRunGrant.done;
    expect(lightRes.ok, lightRes.err).toBe(true);

    // Under Allow this run, the bot is now Driving AND subsequent settings (theme dark) + show need NO extra prompt!
    await expect(page.getByTestId("rc-drive-frame")).toHaveAttribute("data-state", "driving");
    const drivingPill = page.getByTestId("rc-drive-pill");
    await expect(drivingPill).toHaveAttribute("data-tone", "driving");
    await expect(drivingPill).toContainText("cos · Driving");
    await expect(drivingPill).toHaveAttribute("title", /cos is controlling this window/);

    // Capture consent dialog in light theme + narrow viewport on a separate bot? We'll capture light theme settings/consent cleanly below.
    const darkRes = cliWith(run1.token, "bot:cos", "rc", "set", "settings.theme=dark");
    expect(darkRes.ok, darkRes.err).toBe(true);
    await expect(page.getByTestId("rc-consent-dialog")).toBeHidden();
    await page.evaluate(() => Promise.allSettled(document.getAnimations().map((a) => a.finished)));
    if (galleryDir) await page.screenshot({ path: join(galleryDir, "02-driving-after-allow-run.png") });

    // Private read is denied to bot; subsequent read in same run needs no prompt.
    const priv = cliWith(run1.token, "bot:cos", "rc", "show", "companion.messages");
    expect(priv.ok).toBe(false);
    expect(priv.err).toContain("rc_denied");
    const showOk = cliWith(run1.token, "bot:cos", "rc", "show", "--json");
    expect(showOk.ok, showOk.err).toBe(true);

    // Human input on workspace pauses driver (frame dim, Paused pill, bot write gets rc_user_active).
    await page.getByTestId("workspace").click({ position: { x: 120, y: 160 } });
    await expect(page.getByTestId("rc-drive-frame")).toHaveAttribute("data-state", "paused");
    await expect(page.getByTestId("rc-drive-pill")).toHaveAttribute("data-tone", "paused");
    const whilePaused = cliWith(run1.token, "bot:cos", "rc", "set", "companion.width=440");
    expect(whilePaused.ok).toBe(false);
    expect(whilePaused.err).toContain("rc_user_active");
    await page.getByTestId("rc-resume").click();
    await expect(page.getByTestId("rc-drive-frame")).toHaveAttribute("data-state", "driving");

    // Take over via ⌘. -> Taken over pill with Undo all, bot run ended permanently.
    await page.keyboard.press(process.platform === "darwin" ? "Meta+." : "Control+.");
    await expect(page.getByTestId("rc-drive-pill")).toHaveAttribute("data-tone", "taken_over");
    await expect(page.getByTestId("rc-drive-frame")).toHaveAttribute("data-state", "idle");
    const afterTakeOver = cliWith(run1.token, "bot:cos", "rc", "show");
    expect(afterTakeOver.ok).toBe(false);
    expect(afterTakeOver.err).toContain("rc_ended");

    // Undo all reverts theme/companion changes.
    await page.getByTestId("rc-undo-all").click();

    // Finish run1 on the server so cos's context can claim a fresh run2.
    const fin = await apiCall("POST", "/api/dispatcher/operation", ownerToken, {
      op: "bot_finish",
      operation_id: "rc-e2e-1-fin",
      dispatcher: "e2e-node",
      generation: gen,
      body: { run: run1.run, code: 0, reason: "exit", fence: run1.fence },
    });
    expect(fin.status).toBe(200);

    // Run2: Allow this run on read -> compact Watching pill (`cos · Watching` + Stop), then
    // bot_finish -> rc_run_ended clears Watching pill immediately with no "You took over" banner!
    const run2 = await mintBotRun("rc-e2e-2");
    const pendingWatchRead = spawnCliWith(run2.token, "bot:cos", "rc", "show", "--json");
    await expect(page.getByTestId("rc-consent-dialog")).toBeVisible({ timeout: 10_000 });
    await page.getByTestId("rc-consent-run").click();
    expect((await pendingWatchRead.done).ok).toBe(true);
    const watchingPill = page.getByTestId("rc-drive-pill");
    await expect(watchingPill).toHaveAttribute("data-tone", "watching");
    await expect(watchingPill).toContainText("cos · Watching");
    await expect(watchingPill).toHaveAttribute("title", /cos can see this window \(read only\)/);
    await expect(page.getByTestId("rc-drive-frame")).toHaveAttribute("data-state", "watching");

    // Finish run2 -> Watching pill and frame disappear immediately (R7 = B), no taken_over banner!
    const fin2 = await apiCall("POST", "/api/dispatcher/operation", ownerToken, {
      op: "bot_finish",
      operation_id: "rc-e2e-2-fin",
      dispatcher: "e2e-node",
      generation: gen,
      body: { run: run2.run, code: 0, reason: "exit", fence: run2.fence },
    });
    expect(fin2.status).toBe(200);
    await expect(page.getByTestId("rc-drive-pill")).toBeHidden({ timeout: 5_000 });
    await expect(page.getByTestId("rc-drive-frame")).toHaveAttribute("data-state", "idle");

    // Run3: backgrounded waiting CLI while run is alive, then bot_finish terminates the run ->
    // modal closes immediately and CLI fails cleanly without extending permission!
    const run3 = await mintBotRun("rc-e2e-3");
    const bgWait = spawnCliWith(run3.token, "bot:cos", "rc", "set", "companion.form=hidden");
    await expect(page.getByTestId("rc-consent-dialog")).toBeVisible({ timeout: 10_000 });
    const fin3 = await apiCall("POST", "/api/dispatcher/operation", ownerToken, {
      op: "bot_finish",
      operation_id: "rc-e2e-3-fin",
      dispatcher: "e2e-node",
      generation: gen,
      body: { run: run3.run, code: 0, reason: "exit", fence: run3.fence },
    });
    expect(fin3.status).toBe(200);
    await expect(page.getByTestId("rc-consent-dialog")).toBeHidden({ timeout: 5_000 });
    const bgRes = await bgWait.done;
    expect(bgRes.ok).toBe(false);

    // Run4: Always allow continues pending write AND persists; capture light+narrow consent too!
    expect(cliWith(ownerToken, null, "rc", "set", "settings.theme=light").ok).toBe(true);
    await page.setViewportSize({ width: 540, height: 760 });
    const run4 = await mintBotRun("rc-e2e-4");
    await page.emulateMedia({ reducedMotion: "reduce" });
    const pendingAlways = spawnCliWith(run4.token, "bot:cos", "rc", "--reason", "expand companion to full area", "set", "companion.form=full");
    await expect(page.getByTestId("rc-consent-dialog")).toBeVisible({ timeout: 10_000 });
    if (galleryDir) await page.screenshot({ path: join(galleryDir, "03-consent-light-narrow.png") });
    await page.getByTestId("rc-consent-always").click();
    expect((await pendingAlways.done).ok).toBe(true);
    await expect(shell).toHaveAttribute("data-form", "full");
    await expect(page.getByTestId("rc-drive-frame")).toHaveAttribute("data-state", "driving");
    await page.emulateMedia({ reducedMotion: "no-preference" });

    // Finish run4 and start run5: Always allow grants view + settings.theme across runs with ZERO prompts!
    const fin4 = await apiCall("POST", "/api/dispatcher/operation", ownerToken, {
      op: "bot_finish",
      operation_id: "rc-e2e-4-fin",
      dispatcher: "e2e-node",
      generation: gen,
      body: { run: run4.run, code: 0, reason: "exit", fence: run4.fence },
    });
    expect(fin4.status).toBe(200);
    const run5 = await mintBotRun("rc-e2e-5");
    expect(cliWith(run5.token, "bot:cos", "rc", "set", "settings.theme=dark").ok).toBe(true);
    expect(cliWith(run5.token, "bot:cos", "rc", "set", "settings.theme=light").ok).toBe(true);
    await expect(page.getByTestId("rc-consent-dialog")).toBeHidden();

    // The same grant opens Settings on Notification Rules and changes what is there: the panel and the server agree,
    // while the server still refuses the bot itself.
    await page.setViewportSize({ width: 1280, height: 800 });
    const bot5 = (...args: string[]) => {
      const r = cliWith(run5.token, "bot:cos", "rc", ...args);
      expect(r.ok, r.err).toBe(true);
      return r.out;
    };
    const still = () => page.evaluate(() => Promise.allSettled(document.getAnimations().map((a) => a.finished)));
    const sinks = async () => (await apiCall("GET", "/api/notification-sinks", ownerToken)).json.sinks as { sink: string; enabled: boolean; config: Record<string, unknown> }[];
    const telegramSink = async () => (await sinks()).find((s) => s.sink === "telegram");
    expect(bot5("do", "settings.open", "section=rules")).toContain("settings.open: done");
    const settings = page.getByRole("dialog", { name: "Settings" });
    await expect(settings.getByRole("heading", { name: "Notification Rules" })).toBeVisible();
    const fallback = settings.getByRole("switch", { name: "Telegram fallback" });
    await expect(fallback).not.toBeChecked();
    if (galleryDir) {
      await still();
      await page.screenshot({ path: join(galleryDir, "06-rules-opened.png") });
    }
    expect(bot5("set", "settings.rules.telegram=true", "settings.rules.telegramDelay=900")).toContain("settings.rules.telegram = true");
    await expect(fallback).toBeChecked();
    await expect(page.getByTestId("rc-attribution")).toContainText("cos turned the Telegram fallback on; set the Telegram fallback to send after 15 min unread");
    expect(await telegramSink()).toMatchObject({ enabled: true, config: { bot: "cos", delay_seconds: 900 } });
    await fallback.scrollIntoViewIfNeeded();
    if (galleryDir) {
      await still();
      await page.screenshot({ path: join(galleryDir, "07-telegram-on.png") });
    }
    bot5("set", "settings.rules.telegram=false");
    await expect(fallback).not.toBeChecked();
    expect(await telegramSink()).toMatchObject({ enabled: false });
    if (galleryDir) {
      await still();
      await page.screenshot({ path: join(galleryDir, "08-telegram-off.png") });
    }
    bot5("set", 'settings.rules.bots={"cos":"mentions"}', "settings.rules.chats=all", "settings.rules.escalations=true");
    expect(JSON.parse(bot5("show", "settings.rules", "--json")).state).toMatchObject({ "settings.rules.bots": { cos: "mentions" }, "settings.rules.chats": "all", "settings.rules.telegram": false });
    const unknownBot = cliWith(run5.token, "bot:cos", "rc", "set", "settings.rules.telegramBot=nobody");
    expect(unknownBot.ok).toBe(false);
    expect(unknownBot.err).toContain("unknown bot nobody");
    const direct = await apiCall("POST", "/api/notification-sinks", run5.token, { principal: "owner", sink: "telegram", enabled: true, config: { bot: "cos" } });
    expect(direct.status).toBe(403);
    bot5("do", "settings.open", "section=notifications");
    bot5("set", "settings.notifications.mute=hour", "settings.notifications.sound=subtle");
    await expect(settings.getByRole("button", { name: "Unmute" })).toBeVisible();
    if (galleryDir) {
      await still();
      await page.screenshot({ path: join(galleryDir, "09-this-mac.png") });
    }
    bot5("set", "settings.notifications.mute=off");
    bot5("do", "settings.close");
    await expect(settings).toBeHidden();
    await page.setViewportSize({ width: 540, height: 760 });

    // Settings > Remote Control in light+narrow and dark+wide; Revoke invalidates active run5 immediately!
    await page.getByRole("button", { name: /^Profile: / }).click();
    await page.getByRole("menuitem", { name: "Settings" }).click();
    await page.getByRole("button", { name: "Remote Control" }).click();
    await expect(page.getByTestId("rc-allowed-cos")).toBeVisible();
    if (galleryDir) await page.screenshot({ path: join(galleryDir, "04-settings-light-narrow.png") });

    await page.setViewportSize({ width: 1280, height: 800 });
    expect(cliWith(ownerToken, null, "rc", "set", "settings.theme=dark").ok).toBe(true);
    await page.waitForTimeout(150);
    if (galleryDir) await page.screenshot({ path: join(galleryDir, "05-settings-dark-wide.png") });

    await page.getByTestId("rc-revoke-cos").click();
    await expect(page.getByTestId("rc-allowed-empty")).toBeVisible();
    const afterRevoke = cliWith(run5.token, "bot:cos", "rc", "show");
    expect(afterRevoke.ok).toBe(false);
    expect(afterRevoke.err).toContain("rc_ended");

    await page.getByRole("switch", { name: /Allow remote control/i }).click();
    const whenOff = cliWith(run5.token, "bot:cos", "rc", "show");
    expect(whenOff.ok).toBe(false);
    expect(whenOff.err).toContain("rc_denied");

    await app.close();
  } finally {
    mono.kill("SIGINT");
  }
});
