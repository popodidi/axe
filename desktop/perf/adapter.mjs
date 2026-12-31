#!/usr/bin/env node
/**
 * Project-local offline frontend profiling adapter for Axe Desktop (desktop/).
 *
 * Implements the Frontend Profiling Adapter Contract v1.0.0:
 *   preflight, launch, workloads, executeAction, collectors, replay, cleanup
 *
 * Launches the real built Electron app (`desktop/out`) against a scratch local
 * `axe mono` server populated with synthetic chats/messages (never live data).
 * On headless Linux, run under `xvfb-run -a`.
 *
 * Usage:
 *   xvfb-run -a node desktop/perf/adapter.mjs preflight
 *   node desktop/perf/adapter.mjs workloads
 *   xvfb-run -a node desktop/perf/adapter.mjs run --out <dir> --skill-dir <path> [--seed 42] [--idle-s 15] [--cycles 12] [--seeded-defect]
 */
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import os from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron } from "@playwright/test";
import { createSourceMapResolver } from "./sourcemap.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const DESKTOP_DIR = resolve(__dirname, "..");
const REPO_ROOT = resolve(DESKTOP_DIR, "..");
const OUT_DIR = resolve(DESKTOP_DIR, "out");
const ADAPTER_JSON_PATH = resolve(__dirname, "adapter.json");

function gitSha() {
  try {
    return execFileSync("git", ["-C", REPO_ROOT, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  } catch {
    return "uncommitted";
  }
}

function whichBinary(name) {
  try {
    return execFileSync("which", [name], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return null;
  }
}

function resolveAxeBinary() {
  const candidates = [
    process.env.AXE_BIN,
    resolve(REPO_ROOT, "target/debug/axe"),
    resolve(REPO_ROOT, "target/release/axe"),
    whichBinary("axe"),
  ].filter(Boolean);
  const found = candidates.find((p) => existsSync(p));
  if (!found) {
    throw new Error("No axe binary found. Build with cargo or ensure `axe` is on PATH / AXE_BIN.");
  }
  return found;
}

function findSourceMaps(rootDir) {
  const maps = [];
  if (!existsSync(rootDir)) return maps;
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".js.map")) maps.push(full);
    }
  };
  walk(rootDir);
  return maps;
}

function computeStats(values) {
  const sv = [...values].map(Number).sort((a, b) => a - b);
  const q = (p) => {
    if (sv.length === 1) return sv[0];
    const pos = p * (sv.length - 1);
    const lo = Math.floor(pos);
    const hi = Math.min(lo + 1, sv.length - 1);
    return sv[lo] + (pos - lo) * (sv[hi] - sv[lo]);
  };
  const out = {
    median: Number(q(0.5).toFixed(3)),
    iqr: [Number(q(0.25).toFixed(3)), Number(q(0.75).toFixed(3))],
    min: Number(sv[0].toFixed(3)),
    max: Number(sv[sv.length - 1].toFixed(3)),
    sample_n: sv.length,
  };
  if (sv.length >= 30) out.p99 = Number(q(0.99).toFixed(3));
  return out;
}

// Extra renderer-latency windows for renderer_loaf_ms and input_delay_ms. One
// window yields only a few long frames of mixed origin (app start, the first
// chat render, smaller switch frames), so its median moves by tens of ms
// between identical runs.
const LATENCY_EXTRA_WINDOWS = 3;

// Twin chats first shown in each window and switches back to each one
// (renderer_revisit_cost_pct).
const REVISIT_TWINS = ["audit", "triage"];
const REVISITS_PER_TWIN = 3;

function linearSlope(xs, ys) {
  const n = xs.length;
  if (n < 2) return 0;
  const mx = xs.reduce((a, b) => a + b, 0) / n;
  const my = ys.reduce((a, b) => a + b, 0) / n;
  let num = 0;
  let den = 0;
  for (let i = 0; i < n; i++) {
    num += (xs[i] - mx) * (ys[i] - my);
    den += (xs[i] - mx) ** 2;
  }
  return den === 0 ? 0 : num / den;
}

function dirSizeBytes(dir) {
  if (!existsSync(dir)) return 0;
  let total = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) total += dirSizeBytes(p);
    else total += statSync(p).size;
  }
  return total;
}

function writeCheckpoint(outDir, runId, phase, budgetStatus = "ok", extra = {}) {
  const cpPath = join(outDir, "checkpoint.json");
  const cp = existsSync(cpPath) ? JSON.parse(readFileSync(cpPath, "utf8")) : { run_id: runId, phases: {} };
  cp.run_id = runId;
  cp.last_completed_phase = phase;
  cp.budget_status = budgetStatus;
  cp.phases[phase] = { completed_at: new Date().toISOString(), budget_status: budgetStatus, ...extra };
  writeFileSync(cpPath, JSON.stringify(cp, null, 2) + "\n", "utf8");
}

function freePort() {
  return new Promise((res, rej) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const addr = s.address();
      s.close(() => res(addr.port));
    });
    s.on("error", rej);
  });
}

// One stderr line per step, so a stalled run shows where it stopped.
const T0 = Date.now();
function progress(msg) {
  process.stderr.write(`perf ${((Date.now() - T0) / 1000).toFixed(1)}s ${msg}\n`);
}

async function startScratchAxe({ seedMessages = 100 } = {}) {
  progress("scratch: start");
  const bin = resolveAxeBinary();
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const dir = mkdtempSync(join(os.tmpdir(), "axe-desktop-perf-"));
  const home = join(dir, "home");
  mkdirSync(home, { recursive: true });
  const env = { HOME: home, PATH: process.env.PATH || "/usr/bin:/bin", AXE_SERVER: url, DO_NOT_TRACK: "1" };
  const log = openSync(join(dir, "mono.log"), "a");
  const proc = spawn(bin, ["mono", "--listen", `127.0.0.1:${port}`], { env, stdio: ["ignore", log, log] });

  const deadline = Date.now() + 30_000;
  for (;;) {
    try {
      if ((await fetch(`${url}/healthz`)).ok) break;
    } catch {
      // waiting for server
    }
    if (Date.now() > deadline) throw new Error("Local scratch axe mono did not start within 30s");
    await new Promise((r) => setTimeout(r, 150));
  }

  const cli = (...args) => {
    const r = spawnSync(bin, args, { env, encoding: "utf8" });
    if (r.status !== 0) throw new Error(`axe ${args.join(" ")}: ${r.stderr}`);
    return r.stdout;
  };

  const api = async (method, path, body) => {
    const res = await fetch(url + path, {
      method,
      headers: { "content-type": "application/json", "x-axe-protocol": "2" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${await res.text()}`);
    return res.json();
  };

  const emittedEvents = [];

  // Seed synthetic bots and large-state chat history (respecting per-bot 60/min rate limit)
  const botNames = ["cos", "ops", "research", "build", "audit", "triage"];
  const chats = {};
  for (const name of botNames) {
    cli("bot", "add", name);
    chats[name] = await api("POST", "/api/chats/pair", { with: name });
  }

  // cos holds the large history. audit and triage hold twins of it (same
  // shapes and lengths, different text, so no render cache entry is shared):
  // their first renders are the reference a revisit is measured against.
  const cosChatId = chats.cos.id;
  for (const [name, label] of [
    ["cos", "primary"],
    ["audit", "audit twin"],
    ["triage", "triage twin"],
  ]) {
    let botPosts = 0;
    for (let i = 1; i <= seedMessages; i++) {
      const isBot = i % 5 === 0 && botPosts < 20;
      if (isBot) botPosts += 1;
      const text =
        i % 5 === 0
          ? `Synthetic report **#${i}**:\n\n\`\`\`ts\nexport const ${label === "primary" ? "metric" : name.slice(0, 6)}${i} = { latencyMs: ${(12 + (i % 17)).toFixed(1)}, ok: true };\n\`\`\`\n\n| Check | Status |\n|---|---|\n| build | green |\n| seed | ${i} |`
          : `Synthetic message #${i} in ${label} chat: verifying real-clock rendering, scrolling, and markdown formatting under load.`;
      await api("POST", `/api/chats/${chats[name].id}/messages`, {
        text,
        client: "perf-seed",
        ...(isBot ? { actor: `bot:${name}` } : {}),
      });
    }
  }

  // Seed messages in secondary chats
  const otherCount = Math.min(15, seedMessages);
  for (const other of ["ops", "research"]) {
    for (let i = 1; i <= otherCount; i++) {
      await api("POST", `/api/chats/${chats[other].id}/messages`, {
        text: `Synthetic ${other} update #${i}: status check and summary.`,
        client: "perf-seed",
        actor: `bot:${other}`,
      });
    }
  }

  return {
    url,
    dir,
    chats,
    emittedEvents,
    api,
    async postBotStreamChunk(botName, seq) {
      const chatId = chats[botName]?.id ?? cosChatId;
      const text = `Live synthetic update #${seq} from **${botName}**: \`delta=${seq * 3}\` — verifying concurrent UI responsiveness.`;
      await api("POST", `/api/chats/${chatId}/messages`, {
        text,
        client: "perf-stream",
        actor: `bot:${botName}`,
      });
      emittedEvents.push({
        ts_ms: Number(process.hrtime.bigint()) / 1e6,
        seq,
        bot: botName,
        chat_id: chatId,
      });
    },
    async stop() {
      progress("scratch: stop");
      try {
        proc.kill("SIGINT");
      } catch {
        // ignore
      }
      await new Promise((r) => setTimeout(r, 300));
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    },
  };
}

/** Contract Hook 1: preflight() */
export async function preflight() {
  if (!existsSync(join(OUT_DIR, "main", "index.js")) || !existsSync(join(OUT_DIR, "renderer", "index.html"))) {
    throw new Error(`Built Axe Desktop not found at ${OUT_DIR}. Run: PROFILE_BUILD=1 npm -w desktop run build`);
  }
  const desktopPkg = JSON.parse(readFileSync(join(DESKTOP_DIR, "package.json"), "utf8"));
  const maps = findSourceMaps(OUT_DIR);
  const traceProcBin = whichBinary("trace_processor");
  const axeBin = resolveAxeBinary();
  const axeVersion = execFileSync(axeBin, ["--version"], { encoding: "utf8" }).trim();

  const scratch = await startScratchAxe({ seedMessages: 4 });
  const userData = mkdtempSync(join(os.tmpdir(), "axe-desktop-pf-"));
  let versions = { node: process.versions.node, react: desktopPkg.dependencies.react, axe: axeVersion };
  let supportedEntryTypes = [];
  let gpuRenderer = "software-xvfb";
  let hasAppMetrics = false;
  let hasContentTracing = false;
  let idleWakeupsExposed = false;

  try {
    const app = await electron.launch({
      args: [DESKTOP_DIR, ...(process.platform === "linux" ? ["--no-sandbox"] : [])],
      env: {
        PATH: process.env.PATH || "/usr/bin:/bin",
        HOME: join(scratch.dir, "desktop-home"),
        DISPLAY: process.env.DISPLAY || "",
        XAUTHORITY: process.env.XAUTHORITY || "",
        AXE_SERVER: scratch.url,
        AXE_TOKEN_FILE: join(scratch.dir, "no-token"),
        AXE_DESKTOP_USER_DATA: userData,
      },
    });
    try {
      const page = await app.firstWindow();
      await page.waitForSelector('[data-pane="primary"]', { timeout: 30_000 });
      const mainProbe = await app.evaluate(({ app: electronApp, contentTracing }) => {
        const m1 = electronApp.getAppMetrics();
        return {
          electron: process.versions.electron,
          chrome: process.versions.chrome,
          hasAppMetrics: Array.isArray(m1) && m1.length > 0,
          hasContentTracing: typeof contentTracing?.startRecording === "function",
          wakeupsNonZero: m1.some((p) => (p.cpu?.idleWakeupsPerSecond || 0) > 0),
        };
      });
      versions = {
        ...versions,
        electron: mainProbe.electron,
        chromium: mainProbe.chrome,
      };
      hasAppMetrics = mainProbe.hasAppMetrics;
      hasContentTracing = mainProbe.hasContentTracing;
      idleWakeupsExposed = mainProbe.wakeupsNonZero;

      const rendererProbe = await page.evaluate(() => {
        const types = typeof PerformanceObserver !== "undefined" && Array.isArray(PerformanceObserver.supportedEntryTypes)
          ? [...PerformanceObserver.supportedEntryTypes]
          : [];
        let glRenderer = "none";
        try {
          const c = document.createElement("canvas");
          const gl = c.getContext("webgl") || c.getContext("experimental-webgl");
          if (gl) {
            const ext = gl.getExtension("WEBGL_debug_renderer_info");
            glRenderer = ext ? String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)) : String(gl.getParameter(gl.RENDERER));
          }
        } catch {
          glRenderer = "unavailable";
        }
        return { types, glRenderer };
      });
      supportedEntryTypes = rendererProbe.types;
      gpuRenderer = rendererProbe.glRenderer;
    } finally {
      await app.close();
    }
  } finally {
    await scratch.stop();
    rmSync(userData, { recursive: true, force: true });
  }

  const isSoftwareGpu = /swiftshader|llvmpipe|software|none|unavailable/i.test(gpuRenderer);
  const hasLoaf = supportedEntryTypes.includes("long-animation-frame");
  const hasEvent = supportedEntryTypes.includes("event");

  const metric_availability = {
    loaf_blocking: hasLoaf
      ? { status: "available", source: "PerformanceLongAnimationFrameTiming", unit: "ms" }
      : { status: "unavailable", unit: "ms", reason: "long-animation-frame not supported" },
    input_delay: hasEvent
      ? { status: "available", source: "PerformanceEventTiming", unit: "ms" }
      : { status: "unavailable", unit: "ms", reason: "event timing not supported" },
    cdp_performance_metrics: { status: "available", source: "CDP Performance.getMetrics", unit: "ms/bytes/count" },
    cdp_cpu_profile: { status: "available", source: "CDP Profiler.start/stop", unit: "ms" },
    cdp_tracing: { status: "available", source: "CDP Tracing.start/end", unit: "ms" },
    electron_app_metrics: hasAppMetrics
      ? { status: "available", source: "Electron app.getAppMetrics()", unit: "pct_of_1_core/KB" }
      : { status: "unavailable", unit: "pct_of_1_core", reason: "app.getAppMetrics() returned empty" },
    electron_content_tracing: hasContentTracing
      ? { status: "available", source: "Electron contentTracing", unit: "ms" }
      : { status: "unavailable", unit: "ms", reason: "contentTracing API unavailable" },
    main_loop_drift_ms: { status: "available", source: "Electron Main 20ms hrtime interval drift", unit: "ms" },
    ipc_local_batch_ms: { status: "available", source: "Renderer 10x concurrent window.axe.getState() IPC", unit: "ms" },
    electron_private_bytes: {
      status: "unavailable",
      unit: "KB",
      reason: `Electron memory.privateBytes is Windows-only (host OS is ${os.platform()})`,
    },
    idle_wakeups_per_sec: idleWakeupsExposed
      ? { status: "available", source: "Electron ProcessMetric.cpu.idleWakeupsPerSecond", unit: "wakeups/s" }
      : { status: "partial", unit: "wakeups/s", reason: "Linux headless VM may report 0 for Electron idleWakeupsPerSecond (macOS/hardware powermetrics unavailable)" },
    hardware_gpu_presentation: isSoftwareGpu
      ? { status: "unavailable", unit: "ms", reason: `Headless xvfb/software renderer (${gpuRenderer}) cannot measure hardware GPU / ProMotion presentation` }
      : { status: "available", source: "Compositor", unit: "ms" },
    macos_native_metrics: {
      status: "unavailable",
      unit: "ms",
      reason: `Host is ${os.platform()}-${os.arch()} (headless Linux VM); macOS AppKit/ProMotion/powermetrics unavailable`,
    },
    react_profiling_tracks: {
      status: "unavailable",
      unit: "ms",
      reason: "Standard production React bundle without react-dom/profiling alias",
    },
    perfetto_event_latency: traceProcBin
      ? { status: "available", source: "trace_processor", unit: "ms" }
      : { status: "unavailable", unit: "ms", reason: "trace_processor binary not installed on host" },
  };

  return {
    ok: true,
    target_commit: gitSha(),
    build: {
      target: "Axe Desktop (desktop/)",
      profile_build: maps.length > 0,
      source_maps: maps.length > 0 ? "hidden" : "none",
      source_map_count: maps.length,
      react_profiling: false,
      versions,
    },
    environment: {
      os: `${os.platform()}-${os.arch()}`,
      cpu_cores_logical: os.cpus().length,
      gpu_backend: isSoftwareGpu ? `software-xvfb (${gpuRenderer})` : gpuRenderer,
      display_hz: 60,
      window_visibility: "xvfb-virtual-display",
      power_source: "unknown",
    },
    supported_entry_types: supportedEntryTypes,
    metric_availability,
  };
}

/** Contract Hook 2: workloads() */
export function workloads() {
  const cfg = JSON.parse(readFileSync(ADAPTER_JSON_PATH, "utf8"));
  return cfg.workloads;
}

/** Contract Hook 3: launch(mode) */
export async function launch(mode, { scratch, runId, seededDefect = false }) {
  progress(`launch: ${mode}`);
  const userData = mkdtempSync(join(os.tmpdir(), "axe-desktop-ud-"));
  const driverOriginNs = Number(process.hrtime.bigint());
  const app = await electron.launch({
    args: [DESKTOP_DIR, ...(process.platform === "linux" ? ["--no-sandbox"] : [])],
    env: {
      PATH: process.env.PATH || "/usr/bin:/bin",
      HOME: join(scratch.dir, "desktop-home"),
      DISPLAY: process.env.DISPLAY || "",
      XAUTHORITY: process.env.XAUTHORITY || "",
      AXE_SERVER: scratch.url,
      AXE_TOKEN_FILE: join(scratch.dir, "no-token"),
      AXE_DESKTOP_USER_DATA: userData,
    },
  });
  const page = await app.firstWindow();
  await page.waitForSelector('[data-pane="primary"]', { timeout: 30_000 });
  // Every launch is a first run, so Desktop offers notifications in a card over
  // the canvas and the chat. Answer it before anything is measured.
  const offer = page.getByTestId("notify-offer");
  await offer.getByRole("button", { name: "Not now" }).click({ timeout: 30_000 });
  await offer.waitFor({ state: "detached", timeout: 5_000 });
  await page.waitForTimeout(500);

  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Performance.enable");

  if (mode !== "control") {
    await page.evaluate(() => {
      const store = { loafs: [], events: [] };
      window.__axePerf = store;
      if (PerformanceObserver.supportedEntryTypes?.includes("long-animation-frame")) {
        new PerformanceObserver((list) => {
          for (const e of list.getEntries()) {
            const scripts = (e.scripts || []).map((s) => ({
              invoker: s.invoker || "",
              sourceURL: s.sourceURL || "",
              sourceFunctionName: s.sourceFunctionName || "",
              duration: Number((s.duration || 0).toFixed(3)),
            }));
            store.loafs.push({
              startTime: Number(e.startTime.toFixed(3)),
              duration: Number(e.duration.toFixed(3)),
              blockingDuration: Number((e.blockingDuration || 0).toFixed(3)),
              scripts,
            });
          }
        }).observe({ type: "long-animation-frame", buffered: true });
      }
      if (PerformanceObserver.supportedEntryTypes?.includes("event")) {
        new PerformanceObserver((list) => {
          for (const e of list.getEntries()) {
            if (e.duration >= 16) {
              store.events.push({
                name: e.name,
                startTime: Number(e.startTime.toFixed(3)),
                duration: Number(e.duration.toFixed(3)),
                inputDelay: Number(Math.max(0, e.processingStart - e.startTime).toFixed(3)),
              });
            }
          }
        }).observe({ type: "event", durationThreshold: 16, buffered: true });
      }
    });
  }

  const traceSyncMark = `perf:sync:${runId}`;
  const rendererTimeOriginMs = await page.evaluate((mark) => {
    performance.mark(mark);
    return performance.timeOrigin;
  }, traceSyncMark);

  if (seededDefect) {
    // Isolated synthetic defects ONLY enabled when explicitly testing detection (--seeded-defect).
    await page.evaluate(() => {
      window.__seededLeak = [];
      document.addEventListener(
        "keydown",
        () => {
          const end = performance.now() + 68;
          while (performance.now() < end) {
            // Intentional busy-wait for detection validation.
          }
        },
        true,
      );
      window.__seededIdleTimer = setInterval(() => {
        const end = performance.now() + 3;
        while (performance.now() < end) {
          // Intentional idle CPU burn for detection validation.
        }
      }, 40);
    });
  }

  progress(`launch: ${mode} ready`);
  return {
    mode,
    app,
    page,
    cdp,
    userData,
    clock_domains: {
      driver_origin_ns: driverOriginNs,
      renderer_time_origin_ms: Number(rendererTimeOriginMs.toFixed(3)),
      trace_sync_mark: traceSyncMark,
    },
  };
}

/** Contract Hook 4: collectors(mode) */
export function collectors(mode) {
  if (mode === "control") return ["semantic_marks"];
  if (mode === "discovery") return ["loaf", "event_timing", "cdp_performance_metrics", "electron_app_metrics", "semantic_marks"];
  return ["loaf", "event_timing", "cdp_performance_metrics", "electron_app_metrics", "electron_content_tracing", "cdp_tracing", "cdp_cpu_profiler"];
}

/** Contract Hook 5: executeAction(ctx, action) */
export async function executeAction(ctx, action) {
  const { page } = ctx;
  const t0 = Number(process.hrtime.bigint()) / 1e6;

  if (action.type === "type_composer") {
    const composer = page.getByLabel("Message", { exact: true });
    if ((await composer.count()) > 0) {
      await composer.click();
      await composer.type(action.text, { delay: action.cadenceMs ?? 65 });
      if (action.submit) await composer.press("Enter");
    }
  } else if (action.type === "open_cmdk") {
    await page.keyboard.press(process.platform === "darwin" ? "Meta+k" : "Control+k");
    await page.waitForTimeout(80);
  } else if (action.type === "close_overlay") {
    await page.keyboard.press("Escape");
    await page.waitForTimeout(60);
  } else if (action.type === "switch_chat") {
    const switcher = page.getByRole("button", { name: /Switch chat/ }).first();
    if ((await switcher.count()) > 0) {
      await switcher.click();
      await page.waitForTimeout(60);
      const item = page.getByRole("option", { name: new RegExp(action.botName, "i") }).first();
      if ((await item.count()) > 0) {
        await item.click();
      } else {
        await page.keyboard.press("Escape");
      }
      await page.waitForTimeout(80);
    }
  } else if (action.type === "open_thread") {
    const art = page.locator('[data-pane="primary"] article').last();
    if ((await art.count()) > 0) {
      await art.hover();
      const btn = art.getByRole("button", { name: "Reply in thread" });
      if ((await btn.count()) > 0) {
        await btn.click();
        await page.waitForTimeout(80);
      }
    }
  } else if (action.type === "scroll_chat") {
    await page.evaluate(() => {
      const pane = document.querySelector('[data-pane="primary"]');
      if (pane) pane.scrollTop = Math.max(0, pane.scrollTop - 600);
    });
    await page.waitForTimeout(60);
  }

  const t1 = Number(process.hrtime.bigint()) / 1e6;
  return {
    action_id: action.actionId,
    type: action.type,
    started_ms: Number(t0.toFixed(3)),
    completed_ms: Number(t1.toFixed(3)),
    duration_ms: Number((t1 - t0).toFixed(3)),
    state_before: "primary",
    state_after: "primary",
    active_background: action.activeBackground ?? false,
  };
}

async function readPerfMetrics(cdp) {
  const { metrics } = await cdp.send("Performance.getMetrics");
  const map = {};
  for (const m of metrics) map[m.name] = m.value;
  return map;
}

async function readAppMetrics(app) {
  return app.evaluate(({ app: electronApp }) =>
    electronApp.getAppMetrics().map((m) => ({
      pid: m.pid,
      type: m.type,
      cpu_pct: Number((m.cpu?.percentCPUUsage || 0).toFixed(3)),
      idle_wakeups_per_s: m.cpu?.idleWakeupsPerSecond ?? null,
      working_set_kb: m.memory?.workingSetSize ?? null,
      peak_working_set_kb: m.memory?.peakWorkingSetSize ?? null,
    })),
  );
}

// Resolves once the switcher names `botName` and the primary pane holds a
// nonzero message count for two frames (a chat's history fills in a chunk
// per frame), or after about two seconds.
async function settleChat(page, botName) {
  await page.evaluate(
    (label) =>
      new Promise((done) => {
        const shown = () => document.querySelector(`[aria-label="${label}"]`) !== null;
        const count = () => document.querySelectorAll('[data-pane="primary"] article').length;
        let last = -1;
        let held = 0;
        let frames = 0;
        const tick = () => {
          const n = shown() ? count() : 0;
          held = n > 0 && n === last ? held + 1 : 0;
          last = n;
          frames += 1;
          if (held >= 2 || frames >= 120) done(n);
          else requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      }),
    `Switch chat (current: ${botName})`,
  );
}

async function drainPageObservers(page) {
  return page.evaluate(() => {
    const p = window.__axePerf;
    if (!p) return { loafs: [], events: [] };
    return { loafs: p.loafs.splice(0), events: p.events.splice(0) };
  });
}

// The bot whose chat is on screen, read from the chat switcher's label. The
// typing workload streams into it so the stream is rendered while measured.
async function visibleChatBot(page, chats) {
  const switcher = page.getByRole("button", { name: /^Switch chat \(current: / }).first();
  const label = (await switcher.getAttribute("aria-label", { timeout: 10_000 })) || "";
  const name = /\(current: (.+)\)$/.exec(label)?.[1];
  if (!name || !chats[name]) throw new Error(`visible chat not recognized from switcher label ${JSON.stringify(label)}`);
  return name;
}

async function runSequence(ctx, { scratch, mode, runStartMs, seededDefect = false, cycles = 12, idleSeconds = 15, windowOnly = false }) {
  const actions = [];
  const observations = [];
  const pushObs = (row) => observations.push(row);
  const mainDriftWindowMax = [];
  const ipcBatchSamples = [];
  const loafDurations = [];
  let revisitCostPct = null;
  const inputDelays = [];

  // 1. Typing under concurrent live WebSocket bot stream into the visible chat
  // (+ Main-loop drift & local IPC batch probes)
  const visibleBot = await visibleChatBot(ctx.page, scratch.chats);
  progress(`${mode}: typing under a stream into ${visibleBot}`);
  let streamSeq = 0;
  let streamActive = true;
  const streamLoop = (async () => {
    while (streamActive) {
      streamSeq += 1;
      try {
        await scratch.postBotStreamChunk(visibleBot, streamSeq);
      } catch {
        // ignore if closing
      }
      await new Promise((r) => setTimeout(r, 120));
    }
  })();

  try {
    const phrases = [
      "Checking composer latency ",
      "under live websocket stream ",
      "with real monotonic clocks ",
      "and markdown rendering ",
      "across steady state ",
    ];
    for (let i = 0; i < phrases.length; i++) {
      if (mode !== "control") {
        await ctx.app.evaluate(() => {
          const drifts = [];
          let last = Number(process.hrtime.bigint()) / 1e6;
          globalThis.__axeMainDriftTimer = setInterval(() => {
            const now = Number(process.hrtime.bigint()) / 1e6;
            drifts.push(Math.max(0, now - last - 20));
            last = now;
          }, 20);
          globalThis.__axeMainDrifts = drifts;
        });
      }
      const act = await executeAction(ctx, {
        actionId: "composer:type",
        type: "type_composer",
        text: phrases[i],
        cadenceMs: 65,
        submit: i === phrases.length - 1,
        activeBackground: true,
      });
      actions.push(act);
      pushObs({
        ts_ms: Number((act.completed_ms - runStartMs).toFixed(3)),
        iter: i,
        category: "rendering_input_delay",
        signature: "composer:type_under_stream",
        action_id: act.action_id,
        value_ms: act.duration_ms,
        threshold_ms: 3500,
      });
      if (mode !== "control") {
        const drifts = await ctx.app.evaluate(() => {
          clearInterval(globalThis.__axeMainDriftTimer);
          return globalThis.__axeMainDrifts || [];
        });
        const maxDrift = drifts.length ? Number(Math.max(...drifts).toFixed(3)) : 0;
        mainDriftWindowMax.push(maxDrift);
        if (maxDrift > 16) {
          pushObs({
            ts_ms: Number((act.completed_ms - runStartMs).toFixed(3)),
            iter: i,
            category: "main_loop_stall",
            signature: "electron_main:event_loop_drift",
            action_id: act.action_id,
            value_ms: maxDrift,
            threshold_ms: 16,
          });
        }
        const ipcMs = await ctx.page.evaluate(async () => {
          if (!window.axe?.getState) return null;
          const t0 = performance.now();
          await Promise.all(Array.from({ length: 10 }, () => window.axe.getState()));
          return Number((performance.now() - t0).toFixed(3));
        });
        if (typeof ipcMs === "number") {
          ipcBatchSamples.push(ipcMs);
          if (ipcMs > 16) {
            pushObs({
              ts_ms: Number((act.completed_ms - runStartMs).toFixed(3)),
              iter: i,
              category: "ipc_serialization",
              signature: "ipc:local_10x_batch",
              action_id: act.action_id,
              value_ms: ipcMs,
              threshold_ms: 16,
            });
          }
        }
      }
    }
    await ctx.page.waitForTimeout(200);
  } finally {
    streamActive = false;
    await streamLoop;
  }

  // 2. Seeded chat navigation & Cmd/Ctrl+K switcher
  progress(`${mode}: chat switch`);
  for (let i = 0; i < 4; i++) {
    const targetBot = i % 2 === 0 ? "ops" : "cos";
    const act = await executeAction(ctx, { actionId: `chat:switch:${targetBot}`, type: "switch_chat", botName: targetBot });
    actions.push(act);
    pushObs({
      ts_ms: Number((act.completed_ms - runStartMs).toFixed(3)),
      iter: i,
      category: "navigation_latency",
      signature: `chat:switch:${targetBot}`,
      action_id: act.action_id,
      value_ms: act.duration_ms,
      threshold_ms: 400,
    });
  }
  await executeAction(ctx, { actionId: "chat:scroll", type: "scroll_chat" });

  // Drain LoAF + Event Timing
  progress(`${mode}: drain`);
  if (mode !== "control") {
    const drained = await drainPageObservers(ctx.page);
    for (const loaf of drained.loafs) {
      loafDurations.push(loaf.duration);
      const topScript = loaf.scripts[0];
      pushObs({
        ts_ms: Number(loaf.startTime.toFixed(3)),
        iter: 3,
        category: "rendering_input_delay",
        signature: topScript?.sourceFunctionName || topScript?.invoker || "loaf:main_thread",
        action_id: "composer:type",
        value_ms: loaf.duration,
        blocking_ms: loaf.blockingDuration,
        threshold_ms: 50,
        scripts: loaf.scripts.slice(0, 3),
      });
    }
    for (const ev of drained.events) {
      inputDelays.push(ev.inputDelay);
      pushObs({
        ts_ms: Number(ev.startTime.toFixed(3)),
        iter: 3,
        category: "rendering_input_delay",
        signature: `event:${ev.name}`,
        action_id: `event:${ev.name}`,
        value_ms: ev.duration,
        input_delay_ms: ev.inputDelay,
        threshold_ms: 50,
      });
    }
  }
  // 2b. Revisit cost: renderer script time of a switch back to a chat already
  // shown, as a percentage of its first render. The twin chats have cos's
  // message shapes and are first shown here; each switch runs from
  // before the switch until its messages stop changing. A ratio within the
  // window cancels runner speed, which moves the absolute times by about 40%
  // between hosted runs. The steps come after the drain (their frames are
  // dropped), so renderer_loaf_ms and input_delay_ms keep the same samples.
  if (mode !== "control") {
    progress(`${mode}: revisit switches`);
    const switchScriptMs = async (botName) => {
      const before = await readPerfMetrics(ctx.cdp);
      await executeAction(ctx, { actionId: `chat:revisit:${botName}`, type: "switch_chat", botName });
      await settleChat(ctx.page, botName);
      const after = await readPerfMetrics(ctx.cdp);
      return (after.ScriptDuration - before.ScriptDuration) * 1000;
    };
    const firstMs = [];
    for (const twin of REVISIT_TWINS) firstMs.push(await switchScriptMs(twin));
    const revisitMs = [];
    for (let r = 0; r < REVISITS_PER_TWIN; r++) {
      for (const twin of REVISIT_TWINS) {
        await switchScriptMs("ops");
        revisitMs.push(await switchScriptMs(twin));
      }
    }
    const firstMedian = computeStats(firstMs).median;
    if (firstMedian > 0) revisitCostPct = Number(((computeStats(revisitMs).median / firstMedian) * 100).toFixed(3));
    await drainPageObservers(ctx.page);
  }

  // An extra renderer-latency window needs only the typing and chat steps above.
  if (windowOnly) return { actions, observations, rendererLatency: { loafDurations, revisitCostPct, inputDelays } };

  // 3. Repeated mount/unmount cycles (Cmd/Ctrl+K + thread pane) with boundary GC ONLY
  progress(`${mode}: mount cycles`);
  const cycleSnapshots = [];
  if (mode !== "control") {
    await ctx.cdp.send("HeapProfiler.enable");
    for (let c = 0; c < cycles; c++) {
      actions.push(await executeAction(ctx, { actionId: "thread:open", type: "open_thread" }));
      if (seededDefect) {
        await ctx.page.evaluate(() => {
          const frag = document.createElement("div");
          frag.textContent = "x".repeat(250_000);
          window.__seededLeak.push(frag);
        });
      }
      actions.push(await executeAction(ctx, { actionId: "thread:close", type: "close_overlay" }));
      actions.push(await executeAction(ctx, { actionId: "cmdk:open", type: "open_cmdk" }));
      actions.push(await executeAction(ctx, { actionId: "cmdk:close", type: "close_overlay" }));

      await ctx.cdp.send("HeapProfiler.collectGarbage");
      const m = await readPerfMetrics(ctx.cdp);
      const procMetrics = await readAppMetrics(ctx.app);
      cycleSnapshots.push({
        cycle: c,
        warmup: c < 2,
        js_heap_used_bytes: Math.round(m.JSHeapUsedSize || 0),
        nodes: Math.round(m.Nodes || 0),
        listeners: Math.round(m.JSEventListeners || 0),
        processes_working_set_kb: procMetrics.map((p) => ({ type: p.type, pid: p.pid, working_set_kb: p.working_set_kb })),
      });
    }
    const steady = cycleSnapshots.filter((s) => !s.warmup);
    const xs = steady.map((s) => s.cycle);
    const heapSlopeKb = linearSlope(xs, steady.map((s) => s.js_heap_used_bytes / 1024));
    const nodeSlope = linearSlope(xs, steady.map((s) => s.nodes));
    const listenerSlope = linearSlope(xs, steady.map((s) => s.listeners));
    if (heapSlopeKb > 150 || nodeSlope > 20 || listenerSlope > 10) {
      pushObs({
        ts_ms: Number((Number(process.hrtime.bigint()) / 1e6 - runStartMs).toFixed(3)),
        iter: 5,
        category: "memory_retention",
        signature: "thread_cmdk:mount_unmount_retention",
        action_id: "thread:open",
        value_ms: Number(heapSlopeKb.toFixed(2)),
        threshold_ms: 150,
        force_keep: true,
        heap_slope_kb_per_cycle: Number(heapSlopeKb.toFixed(2)),
        node_slope_per_cycle: Number(nodeSlope.toFixed(2)),
        listener_slope_per_cycle: Number(listenerSlope.toFixed(2)),
      });
    }
  }

  // 4. Idle dwell: per-process Electron app.getAppMetrics() + CDP TaskDuration delta
  progress(`${mode}: idle dwell`);
  let idleReport = null;
  if (mode !== "control" && idleSeconds > 0) {
    await ctx.page.waitForTimeout(500);
    // First call resets Electron's global sampling interval (discarded per methodology).
    await readAppMetrics(ctx.app);
    const m0 = await readPerfMetrics(ctx.cdp);
    const wall0 = Number(process.hrtime.bigint()) / 1e9;
    const perProcessSamples = {};

    for (let s = 0; s < idleSeconds; s++) {
      await ctx.page.waitForTimeout(1000);
      const pm = await readAppMetrics(ctx.app);
      for (const proc of pm) {
        const key = `${proc.type}:${proc.pid}`;
        if (!perProcessSamples[key]) perProcessSamples[key] = { type: proc.type, pid: proc.pid, cpu_samples: [], ws_kb: [] };
        perProcessSamples[key].cpu_samples.push(proc.cpu_pct);
        if (proc.working_set_kb != null) perProcessSamples[key].ws_kb.push(proc.working_set_kb);
      }
    }

    const wall1 = Number(process.hrtime.bigint()) / 1e9;
    const m1 = await readPerfMetrics(ctx.cdp);
    const wallSec = Math.max(0.001, wall1 - wall0);
    const taskDelta = Math.max(0, (m1.TaskDuration || 0) - (m0.TaskDuration || 0));
    const scriptDelta = Math.max(0, (m1.ScriptDuration || 0) - (m0.ScriptDuration || 0));
    const layoutDelta = Math.max(0, (m1.LayoutDuration || 0) - (m0.LayoutDuration || 0));
    const rendererCdpCpuPct = Number(((taskDelta / wallSec) * 100).toFixed(3));

    const processSummary = Object.values(perProcessSamples).map((p) => ({
      type: p.type,
      pid: p.pid,
      cpu_pct_1core: computeStats(p.cpu_samples),
      working_set_kb_median: p.ws_kb.length ? computeStats(p.ws_kb).median : null,
    }));

    idleReport = {
      dwell_s: Number(wallSec.toFixed(2)),
      renderer_cdp_task_cpu_pct_1core: rendererCdpCpuPct,
      renderer_cdp_script_cpu_pct_1core: Number(((scriptDelta / wallSec) * 100).toFixed(3)),
      renderer_cdp_layout_cpu_pct_1core: Number(((layoutDelta / wallSec) * 100).toFixed(3)),
      processes: processSummary,
    };

    const tabProc = processSummary.find((p) => p.type === "Tab");
    const effectiveIdleCpu = Math.max(rendererCdpCpuPct, tabProc?.cpu_pct_1core?.median ?? 0);
    if (effectiveIdleCpu > 1.0) {
      pushObs({
        ts_ms: Number((Number(process.hrtime.bigint()) / 1e6 - runStartMs).toFixed(3)),
        iter: 5,
        category: "idle_cpu",
        signature: "idle:renderer_tab_process",
        action_id: "app:idle_dwell",
        value_ms: Number(effectiveIdleCpu.toFixed(3)),
        threshold_ms: 1.0,
        force_keep: true,
        is_background: true,
      });
    }
  }

  const mainLoopAndIpc =
    mode === "control"
      ? null
      : {
          main_loop_drift_ms: mainDriftWindowMax.length ? computeStats(mainDriftWindowMax) : null,
          main_loop_repeatability: {
            reproduced: mainDriftWindowMax.filter((v) => v > 16).length,
            attempted: mainDriftWindowMax.length,
          },
          ipc_local_batch_ms: ipcBatchSamples.length ? computeStats(ipcBatchSamples) : null,
          ipc_repeatability: {
            reproduced: ipcBatchSamples.filter((v) => v > 16).length,
            attempted: ipcBatchSamples.length,
          },
        };

  return {
    actions,
    observations,
    cycleSnapshots,
    idleReport,
    mainLoopAndIpc,
    rendererLatency: { loafDurations, revisitCostPct, inputDelays },
  };
}

/** Contract Hook 6: replay(recipe) */
export async function replay(recipe) {
  const { scratch, runId, findingId = "F-001", seededDefect = false, repeats = 5, captureDiagnostic = false, rawDir = null } = recipe;
  const samples = [];
  let traceFile = null;
  let cpuProfileFile = null;
  let contentTraceFile = null;

  for (let r = 0; r < repeats; r++) {
    const mode = captureDiagnostic && r === 0 ? "diagnostic" : "discovery";
    const ctx = await launch(mode, { scratch, runId: `${runId}-r${r}`, seededDefect });
    try {
      let traceEvents = [];
      let tracingDone = null;
      if (mode === "diagnostic") {
        await ctx.cdp.send("Profiler.enable");
        await ctx.cdp.send("Profiler.setSamplingInterval", { interval: 200 });
        await ctx.cdp.send("Profiler.start");
        ctx.cdp.on("Tracing.dataCollected", (e) => {
          if (Array.isArray(e.value)) traceEvents.push(...e.value);
        });
        tracingDone = new Promise((res) => ctx.cdp.once("Tracing.tracingComplete", res));
        await ctx.cdp.send("Tracing.start", {
          categories: "devtools.timeline,blink.user_timing,v8.execute,benchmark,latencyInfo",
          transferMode: "ReportEvents",
        });
        if (rawDir) {
          mkdirSync(rawDir, { recursive: true });
          contentTraceFile = join(rawDir, `${findingId}.electron-content-trace.json`);
          await ctx.app.evaluate(async ({ contentTracing }) => {
            await contentTracing.startRecording({
              included_categories: ["devtools.timeline", "blink.user_timing", "v8.execute", "electron"],
            });
          });
        }
      }

      const visibleBot = await visibleChatBot(ctx.page, scratch.chats);
      let active = true;
      let seq = 1000 + r * 100;
      const streamLoop = (async () => {
        while (active) {
          seq += 1;
          try {
            await scratch.postBotStreamChunk(visibleBot, seq);
          } catch {
            // ignore
          }
          await new Promise((res) => setTimeout(res, 120));
        }
      })();

      let maxDur = 0;
      try {
        await executeAction(ctx, {
          actionId: "composer:type",
          type: "type_composer",
          text: "Replay diagnostic burst ",
          cadenceMs: 65,
          submit: true,
          activeBackground: true,
        });
        await ctx.page.waitForTimeout(180);
      } finally {
        active = false;
        await streamLoop;
      }

      const drained = await drainPageObservers(ctx.page);
      for (const l of drained.loafs) maxDur = Math.max(maxDur, l.duration);
      for (const e of drained.events) maxDur = Math.max(maxDur, e.duration);
      samples.push(Number(maxDur.toFixed(3)));

      if (mode === "diagnostic" && rawDir) {
        const { profile } = await ctx.cdp.send("Profiler.stop");
        await ctx.cdp.send("Tracing.end");
        await tracingDone;
        if (contentTraceFile) {
          await ctx.app.evaluate(async ({ contentTracing }, dest) => {
            await contentTracing.stopRecording(dest);
          }, contentTraceFile);
        }
        traceFile = join(rawDir, `${findingId}.trace.json`);
        cpuProfileFile = join(rawDir, `${findingId}.cpuprofile`);
        writeFileSync(traceFile, JSON.stringify({ traceEvents }), "utf8");
        writeFileSync(cpuProfileFile, JSON.stringify(profile), "utf8");
      }
    } finally {
      await cleanup(ctx);
    }
  }
  return { samples, traceFile, cpuProfileFile, contentTraceFile };
}

/** Contract Hook 7: cleanup(ctx) */
export async function cleanup(ctx) {
  if (!ctx) return;
  progress(`cleanup: ${ctx.mode ?? "scratch"}`);
  try {
    if (ctx.app) await ctx.app.close();
    progress("cleanup: app closed");
  } catch {
    // ignore
  }
  try {
    if (ctx.userData) rmSync(ctx.userData, { recursive: true, force: true });
  } catch {
    // ignore
  }
  try {
    if (ctx.scratch) await ctx.scratch.stop();
  } catch {
    // ignore
  }
}

function mapTopCpuFrames(cpuProfilePath, resolver) {
  if (!cpuProfilePath || !existsSync(cpuProfilePath)) return [];
  const raw = JSON.parse(readFileSync(cpuProfilePath, "utf8"));
  const nodes = new Map((raw.nodes || []).map((n) => [n.id, n]));
  const selfUs = new Map();
  const samples = raw.samples || [];
  const deltas = raw.timeDeltas || [];
  for (let i = 0; i < samples.length && i < deltas.length; i++) {
    selfUs.set(samples[i], (selfUs.get(samples[i]) || 0) + Math.max(0, deltas[i]));
  }
  const rows = [];
  for (const [nid, us] of selfUs.entries()) {
    const cf = nodes.get(nid)?.callFrame;
    if (!cf || !cf.url || ["(idle)", "(program)", "(root)"].includes(cf.functionName)) continue;
    const mapped = resolver.resolveFrame(cf.url, (cf.lineNumber || 0) + 1, cf.columnNumber || 0);
    rows.push({
      function: cf.functionName || "(anonymous)",
      url: cf.url,
      self_ms: Number((us / 1000).toFixed(3)),
      mapped,
    });
  }
  rows.sort((a, b) => b.self_ms - a.self_ms);
  return rows.slice(0, 12);
}

async function runFullProfile(opts) {
  const wallStart = Date.now();
  const outDir = resolve(opts.out);
  const skillDir = opts.skillDir ? resolve(opts.skillDir) : "";
  const gateScript = resolve(REPO_ROOT, "scripts", "perf_gate.py");
  if (!opts.gateMode && !skillDir) {
    throw new Error("Provide --skill-dir <path> for discovery mode, or pass --gate-mode for self-contained release-gate mode.");
  }
  const bundleDir = join(outDir, "evidence-bundle");
  const rawDir = join(outDir, "raw");
  mkdirSync(bundleDir, { recursive: true });

  const runId = `${new Date().toISOString().replace(/[-:T.Z]/g, "").slice(0, 14)}-axe-desktop-s${opts.seed}${opts.seededDefect ? "-seeded" : ""}`;
  const pf = await preflight();
  writeCheckpoint(outDir, runId, "preflight");

  const scratch = await startScratchAxe({ seedMessages: 100 });
  const runStartMs = Number(process.hrtime.bigint()) / 1e6;
  let controlRes;
  let discoveryRes;
  let latencyWindows;
  let clockDomains;

  try {
    // Control pass
    const ctrlCtx = await launch("control", { scratch, runId: `${runId}-ctrl`, seededDefect: opts.seededDefect });
    try {
      controlRes = await runSequence(ctrlCtx, {
        scratch,
        mode: "control",
        runStartMs,
        seededDefect: opts.seededDefect,
        cycles: 0,
        idleSeconds: 0,
      });
    } finally {
      await cleanup(ctrlCtx);
    }

    // Discovery pass
    const discCtx = await launch("discovery", { scratch, runId, seededDefect: opts.seededDefect });
    clockDomains = discCtx.clock_domains;
    try {
      discoveryRes = await runSequence(discCtx, {
        scratch,
        mode: "discovery",
        runStartMs,
        seededDefect: opts.seededDefect,
        cycles: opts.cycles,
        idleSeconds: opts.idleSeconds,
      });
    } finally {
      await cleanup(discCtx);
    }

    // Each extra window repeats the main pass's setup on a fresh scratch
    // server (seed chats, control pass, then discovery), so its chats hold the
    // same messages as the main window's; reusing the server would grow them.
    latencyWindows = [discoveryRes.rendererLatency];
    for (let k = 1; k <= LATENCY_EXTRA_WINDOWS; k++) {
      const extraScratch = await startScratchAxe({ seedMessages: 100 });
      try {
        for (const mode of ["control", "discovery"]) {
          const extraCtx = await launch(mode, { scratch: extraScratch, runId: `${runId}-win${k}-${mode}`, seededDefect: opts.seededDefect });
          try {
            const res = await runSequence(extraCtx, { scratch: extraScratch, mode, runStartMs, seededDefect: opts.seededDefect, cycles: 0, idleSeconds: 0, windowOnly: true });
            if (mode === "discovery") latencyWindows.push(res.rendererLatency);
          } finally {
            await cleanup(extraCtx);
          }
        }
      } finally {
        await extraScratch.stop();
      }
    }

    writeCheckpoint(outDir, runId, "discovery", "ok", {
      actions: discoveryRes.actions.length,
      observations: discoveryRes.observations.length,
    });

    const obsPath = join(outDir, "observations.jsonl");
    const ctrlPath = join(outDir, "control.jsonl");
    writeFileSync(obsPath, discoveryRes.observations.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
    writeFileSync(ctrlPath, controlRes.observations.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
    writeFileSync(join(bundleDir, "actions.jsonl"), discoveryRes.actions.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
    writeFileSync(join(bundleDir, "backend-events.jsonl"), scratch.emittedEvents.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
    writeFileSync(
      join(bundleDir, "cycles-and-idle.json"),
      JSON.stringify(
        {
          cycles: discoveryRes.cycleSnapshots,
          idle: discoveryRes.idleReport,
          main_loop_and_ipc: discoveryRes.mainLoopAndIpc,
        },
        null,
        2,
      ) + "\n",
      "utf8",
    );

    // Phase 2: Triage (shared skill in discovery mode, self-contained perf_gate.py in --gate-mode)
    if (opts.gateMode && !skillDir) {
      execFileSync(
        "python3",
        [
          gateScript,
          "summarize",
          "--input",
          obsPath,
          "--control",
          ctrlPath,
          "--out",
          outDir,
          "--run-id",
          runId,
          "--warmup-s",
          "0",
          "--warmup-iters",
          "2",
        ],
        { stdio: "inherit" },
      );
    } else {
      execFileSync(
        "uv",
        [
          "run",
          join(skillDir, "scripts", "summarize_run.py"),
          "--input",
          obsPath,
          "--control",
          ctrlPath,
          "--out",
          outDir,
          "--run-id",
          runId,
          "--warmup-s",
          "0",
          "--warmup-iters",
          "2",
        ],
        { stdio: "inherit" },
      );
    }

    const summary = JSON.parse(readFileSync(join(outDir, "summary.json"), "utf8"));
    const selected = summary.selected_candidates || [];
    const findings = [];
    let diagnosticAttemptsUsed = 0;
    const resolver = createSourceMapResolver(join(OUT_DIR, "renderer"), "desktop");

    for (let idx = 0; idx < Math.min(selected.length, 5); idx++) {
      const cand = selected[idx];
      const fid = `F-${String(idx + 1).padStart(3, "0")}`;
      if (cand.category === "rendering_input_delay" || cand.category === "navigation_latency") {
        const rep = await replay({
          scratch,
          runId,
          findingId: fid,
          seededDefect: opts.seededDefect,
          repeats: 5,
          captureDiagnostic: true,
          rawDir,
        });
        diagnosticAttemptsUsed += 1;
        const reproduced = rep.samples.filter((v) => v > 50).length;
        const frames = mapTopCpuFrames(rep.cpuProfileFile, resolver);
        const appFrame = frames.find((f) => f.mapped && !f.mapped.path.startsWith("node_modules/"));
        const locators = appFrame
          ? [
              {
                repo: "popodidi/axe",
                commit: pf.target_commit,
                path: appFrame.mapped.path,
                lines: [Math.max(1, appFrame.mapped.line - 5), appFrame.mapped.line + 10],
                source_map_status: "mapped",
              },
            ]
          : [];
        const diagStats = computeStats(rep.samples.length ? rep.samples : [cand.stats_ms.median]);
        const finding = {
          id: fid,
          category: cand.category,
          title: `Renderer main-thread stall during ${cand.signature}`,
          severity: cand.stats_ms.median >= 100 ? "high" : "medium",
          attribution_status: reproduced >= 3 ? (appFrame ? "proven" : "unknown") : "dismissed",
          confidence: reproduced >= 3 ? "high" : "low",
          repeatability: { reproduced, attempted: 5 },
          occurrences: cand.occurrences,
          discovery_impact_ms: cand.stats_ms,
          diagnostic_timing_ms: diagStats,
          affected_actions: cand.affected_actions.length ? cand.affected_actions : [cand.signature],
          dossier_ref: `dossiers.md#${fid.toLowerCase()}`,
          source_locators: locators,
          evidence_bundle_refs: [{ type: "cycles_and_idle", path: "evidence-bundle/cycles-and-idle.json" }],
          raw_capture_status: "not_captured",
          repro_recipe: `PROFILE_BUILD=1 npm -w desktop run build && xvfb-run -a node desktop/perf/adapter.mjs run --out /tmp/perf-desktop --skill-dir <skill> --seed ${opts.seed}`,
        };
        if (rep.traceFile) finding.raw_trace_path = `raw/${rep.traceFile.split("/").pop()}`;
        if (rep.cpuProfileFile) finding.raw_cpuprofile_path = `raw/${rep.cpuProfileFile.split("/").pop()}`;
        findings.push(finding);
      } else if (cand.category === "memory_retention") {
        findings.push({
          id: fid,
          category: "memory_retention",
          title: "Post-GC memory/DOM retention slope across thread & Cmd+K cycles",
          severity: "medium",
          attribution_status: opts.seededDefect ? "proven" : "correlated_not_proven",
          confidence: "medium",
          repeatability: { reproduced: 1, attempted: 1 },
          occurrences: cand.occurrences,
          discovery_impact_ms: cand.stats_ms,
          affected_actions: ["thread:open", "cmdk:open"],
          dossier_ref: `dossiers.md#${fid.toLowerCase()}`,
          source_locators: [
            {
              repo: "popodidi/axe",
              commit: pf.target_commit,
              path: "desktop/src/renderer/components/chat-surface.tsx",
              lines: [1, 20],
              source_map_status: "mapped",
            },
          ],
          evidence_bundle_refs: [{ type: "cycles_and_idle", path: "evidence-bundle/cycles-and-idle.json" }],
          raw_capture_status: "not_captured",
        });
      } else if (cand.category === "idle_cpu") {
        // Capture a targeted 3s diagnostic idle CPU profile + trace for code-level attribution
        let idleTrace = null;
        let idleCpu = null;
        let idleLocators = [];
        const idleCtx = await launch("diagnostic", { scratch, runId: `${runId}-idle-diag`, seededDefect: opts.seededDefect });
        try {
          mkdirSync(rawDir, { recursive: true });
          let traceEvents = [];
          await idleCtx.cdp.send("Profiler.enable");
          await idleCtx.cdp.send("Profiler.setSamplingInterval", { interval: 200 });
          await idleCtx.cdp.send("Profiler.start");
          idleCtx.cdp.on("Tracing.dataCollected", (e) => {
            if (Array.isArray(e.value)) traceEvents.push(...e.value);
          });
          const tracingDone = new Promise((res) => idleCtx.cdp.once("Tracing.tracingComplete", res));
          await idleCtx.cdp.send("Tracing.start", {
            categories: "devtools.timeline,blink.user_timing,v8.execute,benchmark",
            transferMode: "ReportEvents",
          });
          await idleCtx.page.waitForTimeout(3000);
          const { profile } = await idleCtx.cdp.send("Profiler.stop");
          await idleCtx.cdp.send("Tracing.end");
          await tracingDone;
          idleTrace = join(rawDir, `${fid}.trace.json`);
          idleCpu = join(rawDir, `${fid}.cpuprofile`);
          writeFileSync(idleTrace, JSON.stringify({ traceEvents }), "utf8");
          writeFileSync(idleCpu, JSON.stringify(profile), "utf8");
          diagnosticAttemptsUsed += 1;
          const frames = mapTopCpuFrames(idleCpu, resolver);
          const appFrames = frames.filter((f) => f.mapped && !f.mapped.path.startsWith("node_modules/")).slice(0, 2);
          idleLocators = appFrames.map((af) => ({
            repo: "popodidi/axe",
            commit: pf.target_commit,
            path: af.mapped.path,
            lines: [Math.max(1, af.mapped.line - 5), af.mapped.line + 10],
            source_map_status: "mapped",
          }));
        } finally {
          await cleanup(idleCtx);
        }
        const idleFinding = {
          id: fid,
          category: "idle_cpu",
          title: `Elevated renderer idle CPU (${discoveryRes.idleReport?.renderer_cdp_task_cpu_pct_1core ?? 0}% of 1 core)`,
          severity: "medium",
          attribution_status: idleLocators.length > 0 ? "proven" : "correlated_not_proven",
          confidence: idleLocators.length > 0 ? "high" : "medium",
          repeatability: { reproduced: 1, attempted: 1 },
          occurrences: cand.occurrences,
          discovery_impact_ms: cand.stats_ms,
          affected_actions: ["app:idle_dwell"],
          dossier_ref: `dossiers.md#${fid.toLowerCase()}`,
          source_locators: idleLocators,
          evidence_bundle_refs: [{ type: "cycles_and_idle", path: "evidence-bundle/cycles-and-idle.json" }],
          raw_capture_status: "not_captured",
          repro_recipe: `PROFILE_BUILD=1 npm -w desktop run build && xvfb-run -a node desktop/perf/adapter.mjs run --out /tmp/perf-desktop --skill-dir <skill> --seed ${opts.seed} --idle-s ${opts.idleSeconds}`,
        };
        if (idleTrace) idleFinding.raw_trace_path = `raw/${idleTrace.split("/").pop()}`;
        if (idleCpu) idleFinding.raw_cpuprofile_path = `raw/${idleCpu.split("/").pop()}`;
        findings.push(idleFinding);
      }
    }

    writeCheckpoint(outDir, runId, "diagnose", "ok", { findings: findings.length, diagnostic_attempts_used: diagnosticAttemptsUsed });

    const wallSecondsUsed = Number(((Date.now() - wallStart) / 1000).toFixed(2));
    const diskPeakMb = Number((dirSizeBytes(outDir) / (1024 * 1024)).toFixed(3));

    const ctrlSigs = new Set(controlRes.observations.map((r) => r.signature));
    const ctrlVals = controlRes.observations.filter((r) => (r.iter ?? 0) >= 2).map((r) => r.value_ms);
    const discActionVals = discoveryRes.observations
      .filter((r) => (r.iter ?? 0) >= 2 && ctrlSigs.has(r.signature))
      .map((r) => r.value_ms);
    const overheadDiscovery =
      ctrlVals.length && discActionVals.length
        ? Number((((computeStats(discActionVals).median - computeStats(ctrlVals).median) / Math.max(0.001, computeStats(ctrlVals).median)) * 100).toFixed(2))
        : null;

    const steadyCycles = (discoveryRes.cycleSnapshots || []).filter((c) => !c.warmup);
    const heapSlopeKb =
      steadyCycles.length >= 2
        ? Number(
            linearSlope(
              steadyCycles.map((c) => c.cycle),
              steadyCycles.map((c) => c.js_heap_used_bytes / 1024),
            ).toFixed(3),
          )
        : null;
    const idleCpuVal = discoveryRes.idleReport?.renderer_cdp_task_cpu_pct_1core ?? null;
    // renderer_loaf_ms is the median of the windows' own LoAF medians: the
    // baseline is the median of single-window run medians, so this estimates
    // the same quantity. A median over all windows' frames pooled instead
    // jumps between the short and long frame groups with their mix.
    const windowMedians = latencyWindows.map((w) => (w.loafDurations.length ? computeStats(w.loafDurations).median : 0));
    const loafStats = { ...computeStats(windowMedians), window_medians: windowMedians };
    // renderer_revisit_cost_pct is the median of the windows' revisit costs.
    // A render that stops reusing work for a chat it already showed (such as
    // the markdown re-parse #694 removed) raises it towards 100%, even when a
    // chunked render keeps every frame under the 50 ms long-frame line.
    const revisitCosts = latencyWindows.map((w) => w.revisitCostPct).filter((v) => v !== null);
    const revisitStats = revisitCosts.length ? { ...computeStats(revisitCosts), window_values: revisitCosts } : null;
    const inputDelays = latencyWindows.flatMap((w) => w.inputDelays);
    const inputDelayStats = inputDelays.length ? computeStats(inputDelays) : { median: 0, iqr: [0, 0], min: 0, max: 0, sample_n: 1 };

    const manifest = {
      schema_version: "0.2.0",
      run_id: runId,
      synthetic: Boolean(opts.seededDefect),
      mode: diagnosticAttemptsUsed > 0 ? "discover+diagnose" : "discovery",
      budget_status: "ok",
      provenance: {
        shared_skill_version: opts.gateMode && !skillDir ? "standalone-gate" : opts.skillVersion || "unknown",
        adapter_revision: `popodidi/axe:desktop/perf/adapter.mjs@${pf.target_commit.slice(0, 12)}`,
        target_repo: "popodidi/axe",
        target_commit: pf.target_commit,
      },
      build: pf.build,
      environment: pf.environment,
      workload: {
        adapter: "axe-desktop-electron",
        strategy: "concurrent+seeded+cycles+idle",
        seed: opts.seed,
        fixture_profile: "synthetic-6-bots-140-messages-live-ws",
        pacing: { action_ms: 65, background_ws_ms: 120, idle_dwell_s: opts.idleSeconds },
        warmup_discarded: { iterations: 2, seconds: 0 },
        clock_domains: clockDomains,
      },
      metric_availability: pf.metric_availability,
      metrics: {
        ...(discoveryRes.mainLoopAndIpc?.main_loop_drift_ms
          ? {
              main_loop_drift_ms: {
                status: "available",
                unit: "ms",
                median: discoveryRes.mainLoopAndIpc.main_loop_drift_ms.median,
                stats: discoveryRes.mainLoopAndIpc.main_loop_drift_ms,
                repeatability: discoveryRes.mainLoopAndIpc.main_loop_repeatability,
              },
            }
          : {}),
        ...(discoveryRes.mainLoopAndIpc?.ipc_local_batch_ms
          ? {
              ipc_local_batch_ms: {
                status: "available",
                unit: "ms",
                median: discoveryRes.mainLoopAndIpc.ipc_local_batch_ms.median,
                stats: discoveryRes.mainLoopAndIpc.ipc_local_batch_ms,
                repeatability: discoveryRes.mainLoopAndIpc.ipc_repeatability,
              },
            }
          : {}),
        ...(idleCpuVal !== null
          ? {
              idle_cpu_pct: {
                status: "available",
                unit: "pct_of_1_core",
                median: idleCpuVal,
                stats: { median: idleCpuVal, iqr: [idleCpuVal, idleCpuVal], min: idleCpuVal, max: idleCpuVal, sample_n: 1 },
              },
            }
          : {}),
        ...(heapSlopeKb !== null
          ? {
              post_gc_heap_slope_kb: {
                status: "available",
                unit: "kb_per_cycle",
                median: heapSlopeKb,
                stats: { median: heapSlopeKb, iqr: [heapSlopeKb, heapSlopeKb], min: heapSlopeKb, max: heapSlopeKb, sample_n: steadyCycles.length },
              },
            }
          : {}),
        renderer_loaf_ms: {
          status: "available",
          unit: "ms",
          median: loafStats.median,
          stats: loafStats,
        },
        renderer_revisit_cost_pct: revisitStats
          ? { status: "available", unit: "pct_of_first_render", median: revisitStats.median, stats: revisitStats }
          : { status: "unavailable", unit: "pct_of_first_render", reason: "no window measured a first render" },
        input_delay_ms: {
          status: "available",
          unit: "ms",
          median: inputDelayStats.median,
          stats: inputDelayStats,
        },
      },
      coverage: {
        states_visited: 5,
        actions_executed: discoveryRes.actions.length,
        cycles_completed: Math.max(0, opts.cycles - 2),
        cycles_warmup_discarded: Math.min(2, opts.cycles),
        idle_dwell_s: opts.idleSeconds,
      },
      findings,
      budgets_and_overhead: {
        wall_seconds_used: wallSecondsUsed,
        wall_seconds_limit: 1200,
        disk_mb_peak: diskPeakMb,
        disk_mb_retained_bundle: 0,
        disk_mb_limit: 500,
        diagnostic_attempts_used: diagnosticAttemptsUsed,
        overhead_vs_control_pct: { discovery: overheadDiscovery, diagnostic: null },
      },
    };

    const manifestPath = join(outDir, "manifest.json");
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n", "utf8");

    if (opts.gateMode && !skillDir) {
      // Public-CI hygiene: prune any raw captures before exit and emit sanitized verdict if --baseline is set.
      const hadRaw = existsSync(rawDir);
      rmSync(rawDir, { recursive: true, force: true });
      if (hadRaw) {
        for (const f of manifest.findings) {
          if (f.raw_trace_path || f.raw_cpuprofile_path) {
            f.raw_capture_status = "pruned_after_extraction";
            delete f.raw_trace_path;
            delete f.raw_cpuprofile_path;
          }
        }
        writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n", "utf8");
      }
      writeCheckpoint(outDir, runId, "report", "ok", { gate_mode: true });
      if (opts.baseline) {
        const cmpArgs = [
          gateScript,
          "compare",
          "--manifest",
          manifestPath,
          "--baseline",
          resolve(opts.baseline),
          "--out",
          join(outDir, "verdict.json"),
          ...(opts.requireHostedCalibration ? ["--require-hosted-calibration"] : []),
        ];
        const res = spawnSync("python3", cmpArgs, { stdio: "inherit" });
        if (res.status !== 0) process.exitCode = res.status ?? 3;
      }
    } else {
      execFileSync(
        "uv",
        [
          "run",
          join(skillDir, "scripts", "extract_bundle.py"),
          "--manifest",
          manifestPath,
          "--out",
          outDir,
          "--repo-root",
          REPO_ROOT,
        ],
        { stdio: "inherit" },
      );

      execFileSync(
        "uv",
        [
          "run",
          join(skillDir, "scripts", "validate_manifest.py"),
          manifestPath,
          "--adapter",
          ADAPTER_JSON_PATH,
          "--checkpoint",
          join(outDir, "checkpoint.json"),
          "--check-links",
        ],
        { stdio: "inherit" },
      );
    }
  } finally {
    await cleanup({ scratch });
  }
}

function parseCli(argv) {
  const cmd = argv[0] || "preflight";
  const opts = {
    out: "/tmp/axe-desktop-perf",
    skillDir: process.env.FRONTEND_PROFILING_SKILL_DIR || "",
    skillVersion: "unknown",
    seed: 42,
    cycles: 12,
    idleSeconds: 15,
    seededDefect: false,
    gateMode: false,
    baseline: "",
    requireHostedCalibration: false,
  };
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--out") opts.out = argv[++i];
    else if (a === "--skill-dir") opts.skillDir = argv[++i];
    else if (a === "--skill-version") opts.skillVersion = argv[++i];
    else if (a === "--seed") opts.seed = Number(argv[++i]);
    else if (a === "--cycles") opts.cycles = Number(argv[++i]);
    else if (a === "--idle-s") opts.idleSeconds = Number(argv[++i]);
    else if (a === "--seeded-defect") opts.seededDefect = true;
    else if (a === "--gate-mode") opts.gateMode = true;
    else if (a === "--baseline") opts.baseline = argv[++i];
    else if (a === "--require-hosted-calibration") opts.requireHostedCalibration = true;
  }
  return { cmd, opts };
}

if (resolve(process.argv[1] || "") === fileURLToPath(import.meta.url)) {
  const { cmd, opts } = parseCli(process.argv.slice(2));
  if (cmd === "preflight") {
    const res = await preflight();
    console.log(JSON.stringify(res, null, 2));
  } else if (cmd === "workloads") {
    console.log(JSON.stringify(workloads(), null, 2));
  } else if (cmd === "run") {
    await runFullProfile(opts);
  } else {
    console.error(`Unknown subcommand: ${cmd}`);
    process.exit(2);
  }
}
