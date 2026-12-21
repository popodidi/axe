#!/usr/bin/env node
/**
 * Project-local offline frontend profiling adapter for Axe Control Plane (web/).
 *
 * Implements the Frontend Profiling Adapter Contract v1.0.0:
 *   preflight, launch, workloads, executeAction, collectors, replay, cleanup
 *
 * Usage:
 *   node web/perf/adapter.mjs preflight
 *   node web/perf/adapter.mjs workloads
 *   node web/perf/adapter.mjs run --out <dir> --skill-dir <path> [--seed 42] [--idle-s 15] [--cycles 12] [--seeded-defect]
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";
import { startMockPortalServer } from "./mock-server.mjs";
import { createSourceMapResolver } from "./sourcemap.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const WEB_DIR = resolve(__dirname, "..");
const REPO_ROOT = resolve(WEB_DIR, "..");
const STATIC_DIR = resolve(WEB_DIR, "out");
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

// Extra control/discovery pass pairs for the overhead estimate, on top of the
// main pair: one launch each times every action once, too few to tell a 15%
// observer cost from runner noise. Their discovery passes are also extra
// renderer_loaf_ms windows.
const OVERHEAD_EXTRA_PAIRS = 2;

// Profiler overhead of discovery vs control: for each action signature seen in
// both, compare the median of its steady (iter >= 2) timings across all passes,
// then take the median of those per-action deltas. Pooling all actions into one
// median instead lets a single slow navigation decide the result.
function overheadPct(controlObs, discoveryObs) {
  const bySig = (rows) => {
    const m = new Map();
    for (const r of rows) {
      if ((r.iter ?? 0) < 2) continue;
      if (!m.has(r.signature)) m.set(r.signature, []);
      m.get(r.signature).push(r.value_ms);
    }
    return m;
  };
  const ctrl = bySig(controlObs);
  const disc = bySig(discoveryObs);
  const deltas = [];
  for (const [sig, cv] of ctrl) {
    const dv = disc.get(sig);
    if (!dv) continue;
    const c = computeStats(cv).median;
    deltas.push(((computeStats(dv).median - c) / Math.max(0.001, c)) * 100);
  }
  return deltas.length ? Number(computeStats(deltas).median.toFixed(2)) : null;
}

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

/** Contract Hook 1: preflight() */
export async function preflight() {
  if (!existsSync(join(STATIC_DIR, "index.html"))) {
    throw new Error(`Built Control Plane not found at ${STATIC_DIR}. Run: PROFILE_BUILD=1 npm -w web run build`);
  }
  const webPkg = JSON.parse(readFileSync(join(WEB_DIR, "package.json"), "utf8"));
  const maps = findSourceMaps(STATIC_DIR);
  const traceProcBin = whichBinary("trace_processor");

  const browser = await chromium.launch({ headless: true });
  let chromeVersion = "unknown";
  let supportedEntryTypes = [];
  let gpuRenderer = "software-headless";
  let displayHz = 60;
  try {
    chromeVersion = browser.version();
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const probe = await page.evaluate(() => {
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
      return { types, glRenderer, dpr: window.devicePixelRatio || 1 };
    });
    supportedEntryTypes = probe.types;
    gpuRenderer = probe.glRenderer;
  } finally {
    await browser.close();
  }

  const isSoftwareGpu = /swiftshader|llvmpipe|software|none|unavailable/i.test(gpuRenderer);
  const hasLoaf = supportedEntryTypes.includes("long-animation-frame");
  const hasEvent = supportedEntryTypes.includes("event");

  const metric_availability = {
    loaf_blocking: hasLoaf
      ? { status: "available", source: "PerformanceLongAnimationFrameTiming", unit: "ms" }
      : { status: "unavailable", unit: "ms", reason: "long-animation-frame not in PerformanceObserver.supportedEntryTypes" },
    input_delay: hasEvent
      ? { status: "available", source: "PerformanceEventTiming", unit: "ms" }
      : { status: "unavailable", unit: "ms", reason: "event timing not in PerformanceObserver.supportedEntryTypes" },
    cdp_performance_metrics: { status: "available", source: "CDP Performance.getMetrics", unit: "ms/bytes/count" },
    cdp_cpu_profile: { status: "available", source: "CDP Profiler.start/stop", unit: "ms" },
    cdp_tracing: { status: "available", source: "CDP Tracing.start/end", unit: "ms" },
    idle_cpu_main_thread: { status: "available", source: "CDP TaskDuration delta / wall time", unit: "pct_of_1_core" },
    post_gc_retention: { status: "available", source: "CDP HeapProfiler.collectGarbage + Performance.getMetrics", unit: "bytes/count" },
    hardware_gpu_presentation: isSoftwareGpu
      ? { status: "unavailable", unit: "ms", reason: `Headless software renderer (${gpuRenderer}) cannot measure hardware display presentation` }
      : { status: "available", source: "Compositor", unit: "ms" },
    electron_app_metrics: { status: "unavailable", unit: "pct", reason: "Web SPA runs in Chromium, not Electron" },
    electron_content_tracing: { status: "unavailable", unit: "ms", reason: "Web SPA runs in Chromium, not Electron" },
    react_profiling_tracks: { status: "unavailable", unit: "ms", reason: "Standard production React bundle without react-dom/profiling alias" },
    perfetto_event_latency: traceProcBin
      ? { status: "available", source: "trace_processor", unit: "ms" }
      : { status: "unavailable", unit: "ms", reason: "trace_processor binary not installed on host" },
  };

  return {
    ok: true,
    target_commit: gitSha(),
    build: {
      target: "Axe Control Plane (web/)",
      profile_build: maps.length > 0,
      source_maps: maps.length > 0 ? "external" : "none",
      source_map_count: maps.length,
      react_profiling: false,
      versions: {
        chromium: chromeVersion,
        node: process.versions.node,
        next: webPkg.dependencies.next,
        react: webPkg.dependencies.react,
      },
    },
    environment: {
      os: `${os.platform()}-${os.arch()}`,
      cpu_cores_logical: os.cpus().length,
      gpu_backend: isSoftwareGpu ? `software (${gpuRenderer})` : gpuRenderer,
      display_hz: displayHz,
      window_visibility: "headless",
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
export async function launch(mode, { baseUrl, runId, seededDefect = false }) {
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await cdp.send("Performance.enable");

  if (mode !== "control") {
    await page.addInitScript(() => {
      const store = { loafs: [], events: [], marks: [] };
      window.__axePerf = store;
      if (PerformanceObserver.supportedEntryTypes?.includes("long-animation-frame")) {
        new PerformanceObserver((list) => {
          for (const e of list.getEntries()) {
            const scripts = (e.scripts || []).map((s) => ({
              invoker: s.invoker || "",
              invokerType: s.invokerType || "",
              sourceURL: s.sourceURL || "",
              sourceFunctionName: s.sourceFunctionName || "",
              sourceCharPosition: s.sourceCharPosition ?? -1,
              duration: Number((s.duration || 0).toFixed(3)),
            }));
            store.loafs.push({
              startTime: Number(e.startTime.toFixed(3)),
              duration: Number(e.duration.toFixed(3)),
              blockingDuration: Number((e.blockingDuration || 0).toFixed(3)),
              renderStart: Number((e.renderStart || 0).toFixed(3)),
              styleAndLayoutStart: Number((e.styleAndLayoutStart || 0).toFixed(3)),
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
                processingStart: Number(e.processingStart.toFixed(3)),
                processingEnd: Number(e.processingEnd.toFixed(3)),
                duration: Number(e.duration.toFixed(3)),
                inputDelay: Number(Math.max(0, e.processingStart - e.startTime).toFixed(3)),
                processingDuration: Number(Math.max(0, e.processingEnd - e.processingStart).toFixed(3)),
              });
            }
          }
        }).observe({ type: "event", durationThreshold: 16, buffered: true });
      }
    });
  }

  if (seededDefect) {
    // Isolated synthetic defects ONLY enabled when explicitly testing detection (--seeded-defect).
    await page.addInitScript(() => {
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

  const driverOriginNs = Number(process.hrtime.bigint());
  await page.goto(baseUrl + "/tasks", { waitUntil: "domcontentloaded" });
  await page.waitForSelector("main", { timeout: 15_000 });
  await page.waitForTimeout(400);

  const traceSyncMark = `perf:sync:${runId}`;
  const rendererTimeOriginMs = await page.evaluate((mark) => {
    performance.mark(mark);
    return performance.timeOrigin;
  }, traceSyncMark);

  return {
    mode,
    browser,
    context,
    page,
    cdp,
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
  if (mode === "discovery") return ["loaf", "event_timing", "cdp_performance_metrics", "semantic_marks"];
  return ["loaf", "event_timing", "cdp_performance_metrics", "cdp_tracing", "cdp_cpu_profiler", "semantic_marks"];
}

/** Contract Hook 5: executeAction(ctx, action) */
export async function executeAction(ctx, action) {
  const { page } = ctx;
  const t0 = Number(process.hrtime.bigint()) / 1e6;
  const stateBefore = page.url();

  if (action.type === "nav") {
    const link = page.locator(`nav a[href="${action.href}"], a[href="${action.href}"]`).first();
    if ((await link.count()) > 0) {
      await link.click();
    } else {
      await page.goto(action.baseUrl + action.href, { waitUntil: "domcontentloaded" });
    }
    await page.waitForSelector("main", { timeout: 10_000 });
  } else if (action.type === "search") {
    const input = page.locator('input[type="search"], input[placeholder*="Search"], input[aria-label*="Search"]').first();
    if ((await input.count()) > 0) {
      await input.click();
      await input.fill("");
      await input.type(action.query, { delay: action.keyDelayMs ?? 35 });
    }
  } else if (action.type === "open_task") {
    const row = page.locator("main a, main button, main tr").filter({ hasText: /Synthetic profiling workload task/ }).nth(action.index ?? 0);
    if ((await row.count()) > 0) {
      await row.click();
      await page.waitForTimeout(80);
    }
  } else if (action.type === "close_pane") {
    await page.keyboard.press("Escape");
    await page.waitForTimeout(50);
  } else if (action.type === "keydown_burst") {
    const input = page.locator('input[type="search"], input[placeholder*="Search"], input[aria-label*="Search"]').first();
    if ((await input.count()) > 0) {
      await input.click();
    }
    for (let i = 0; i < (action.count ?? 5); i++) {
      await page.keyboard.press("a");
      await page.waitForTimeout(action.cadenceMs ?? 65);
    }
  }

  const t1 = Number(process.hrtime.bigint()) / 1e6;
  return {
    action_id: action.actionId,
    type: action.type,
    started_ms: Number(t0.toFixed(3)),
    completed_ms: Number(t1.toFixed(3)),
    duration_ms: Number((t1 - t0).toFixed(3)),
    state_before: stateBefore,
    state_after: page.url(),
    active_background: action.activeBackground ?? false,
  };
}

async function readPerfMetrics(cdp) {
  const { metrics } = await cdp.send("Performance.getMetrics");
  const map = {};
  for (const m of metrics) map[m.name] = m.value;
  return map;
}

async function drainPageObservers(page) {
  return page.evaluate(() => {
    const p = window.__axePerf;
    if (!p) return { loafs: [], events: [] };
    const out = { loafs: p.loafs.splice(0), events: p.events.splice(0) };
    return out;
  });
}

async function runSequence(ctx, { baseUrl, server, mode, runStartMs, seededDefect = false, cycles = 12, idleSeconds = 15, actionsOnly = false }) {
  const actions = [];
  const observations = [];
  const pushObs = (row) => observations.push(row);

  // 1. Seeded navigation across Control Plane views
  const navTargets = ["/tasks", "/bots", "/store", "/stats", "/access", "/settings", "/tasks"];
  for (let i = 0; i < navTargets.length; i++) {
    const act = await executeAction(ctx, {
      actionId: `nav:${navTargets[i]}`,
      type: "nav",
      href: navTargets[i],
      baseUrl,
    });
    actions.push(act);
    pushObs({
      ts_ms: Number((act.completed_ms - runStartMs).toFixed(3)),
      iter: i,
      category: "navigation_latency",
      signature: `nav:${navTargets[i]}`,
      action_id: act.action_id,
      value_ms: act.duration_ms,
      threshold_ms: 150,
    });
    await ctx.page.waitForTimeout(100);
  }

  // 2. Concurrent SSE burst + search typing + task selection
  let sseTimer = null;
  if (server) {
    sseTimer = setInterval(() => server.broadcastChange("concurrent_burst"), 100);
  }
  try {
    const queries = ["core", "ui", "desktop", "infra", "ops", "sync"];
    for (let i = 0; i < queries.length; i++) {
      const act = await executeAction(ctx, {
        actionId: `search:type`,
        type: "search",
        query: queries[i],
        keyDelayMs: 40,
        activeBackground: true,
      });
      actions.push(act);
      pushObs({
        ts_ms: Number((act.completed_ms - runStartMs).toFixed(3)),
        iter: i,
        category: "rendering_input_delay",
        signature: "search:type_under_sse",
        action_id: act.action_id,
        value_ms: act.duration_ms,
        threshold_ms: 400,
      });
      await ctx.page.waitForTimeout(80);
    }
    // Clear search
    await executeAction(ctx, { actionId: "search:clear", type: "search", query: "", activeBackground: true });
    if (seededDefect) {
      const burst = await executeAction(ctx, {
        actionId: "input:keydown_burst",
        type: "keydown_burst",
        count: 6,
        cadenceMs: 65,
        activeBackground: true,
      });
      actions.push(burst);
    }
  } finally {
    if (sseTimer) clearInterval(sseTimer);
  }
  // An overhead pass needs only the timed actions above, and its long frames
  // as a renderer_loaf_ms window.
  if (actionsOnly) {
    const loafDurations = mode === "control" ? [] : (await drainPageObservers(ctx.page)).loafs.map((l) => l.duration);
    return { actions, observations, cycleSnapshots: [], idleReport: null, loafDurations };
  }

  // Drain LoAF + Event Timing from navigation & concurrent burst
  if (mode !== "control") {
    const drained = await drainPageObservers(ctx.page);
    for (const loaf of drained.loafs) {
      const topScript = loaf.scripts[0];
      pushObs({
        ts_ms: Number(loaf.startTime.toFixed(3)),
        iter: 3,
        category: "rendering_input_delay",
        signature: topScript?.sourceFunctionName || topScript?.invoker || "loaf:main_thread",
        action_id: "concurrent-sse-burst",
        value_ms: loaf.duration,
        blocking_ms: loaf.blockingDuration,
        threshold_ms: 50,
        scripts: loaf.scripts.slice(0, 3),
      });
    }
    for (const ev of drained.events) {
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

  // 3. Repeated mount/unmount cycles (task detail slide-pane) with boundary GC ONLY
  const cycleSnapshots = [];
  if (mode !== "control") {
    await ctx.cdp.send("HeapProfiler.enable");
    for (let c = 0; c < cycles; c++) {
      const openAct = await executeAction(ctx, { actionId: "pane:open", type: "open_task", index: c % 8 });
      actions.push(openAct);
      if (seededDefect) {
        await ctx.page.evaluate(() => {
          const frag = document.createElement("div");
          frag.textContent = "x".repeat(250_000);
          window.__seededLeak.push(frag);
        });
      }
      const closeAct = await executeAction(ctx, { actionId: "pane:close", type: "close_pane" });
      actions.push(closeAct);
      await ctx.cdp.send("HeapProfiler.collectGarbage");
      const m = await readPerfMetrics(ctx.cdp);
      cycleSnapshots.push({
        cycle: c,
        warmup: c < 2,
        js_heap_used_bytes: Math.round(m.JSHeapUsedSize || 0),
        nodes: Math.round(m.Nodes || 0),
        listeners: Math.round(m.JSEventListeners || 0),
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
        signature: "pane:open_close_retention",
        action_id: "pane:open",
        value_ms: Number(heapSlopeKb.toFixed(2)),
        threshold_ms: 150,
        force_keep: true,
        heap_slope_kb_per_cycle: Number(heapSlopeKb.toFixed(2)),
        node_slope_per_cycle: Number(nodeSlope.toFixed(2)),
        listener_slope_per_cycle: Number(listenerSlope.toFixed(2)),
      });
    }
  }

  // 4. Idle dwell (steady-state CPU % of 1 core via CDP TaskDuration delta)
  let idleReport = null;
  if (mode !== "control" && idleSeconds > 0) {
    await ctx.page.waitForTimeout(500);
    const m0 = await readPerfMetrics(ctx.cdp);
    const wall0 = Number(process.hrtime.bigint()) / 1e9;
    await ctx.page.waitForTimeout(idleSeconds * 1000);
    const wall1 = Number(process.hrtime.bigint()) / 1e9;
    const m1 = await readPerfMetrics(ctx.cdp);
    const wallSec = Math.max(0.001, wall1 - wall0);
    const taskDelta = Math.max(0, (m1.TaskDuration || 0) - (m0.TaskDuration || 0));
    const scriptDelta = Math.max(0, (m1.ScriptDuration || 0) - (m0.ScriptDuration || 0));
    const layoutDelta = Math.max(0, (m1.LayoutDuration || 0) - (m0.LayoutDuration || 0));
    const idleCpuPct = Number(((taskDelta / wallSec) * 100).toFixed(3));
    idleReport = {
      dwell_s: Number(wallSec.toFixed(2)),
      task_cpu_pct_1core: idleCpuPct,
      script_cpu_pct_1core: Number(((scriptDelta / wallSec) * 100).toFixed(3)),
      layout_cpu_pct_1core: Number(((layoutDelta / wallSec) * 100).toFixed(3)),
    };
    if (idleCpuPct > 1.0) {
      pushObs({
        ts_ms: Number((Number(process.hrtime.bigint()) / 1e6 - runStartMs).toFixed(3)),
        iter: 5,
        category: "idle_cpu",
        signature: "idle:renderer_main_thread",
        action_id: "app:idle_dwell",
        value_ms: idleCpuPct,
        threshold_ms: 1.0,
        force_keep: true,
        is_background: true,
      });
    }
  }

  return { actions, observations, cycleSnapshots, idleReport };
}

/** Contract Hook 6: replay(recipe) */
export async function replay(recipe) {
  const { baseUrl, server, runId, findingId = "F-001", seededDefect = false, repeats = 5, captureDiagnostic = false, rawDir = null } = recipe;
  const samples = [];
  let traceFile = null;
  let cpuProfileFile = null;

  for (let r = 0; r < repeats; r++) {
    const mode = captureDiagnostic && r === 0 ? "diagnostic" : "discovery";
    const ctx = await launch(mode, { baseUrl, runId: `${runId}-r${r}`, seededDefect });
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
      }

      const sseTimer = server ? setInterval(() => server.broadcastChange("replay"), 100) : null;
      let maxEventOrLoaf = 0;
      try {
        await executeAction(ctx, { actionId: "search:type", type: "search", query: "desktop", keyDelayMs: 40, activeBackground: true });
        if (seededDefect) {
          await executeAction(ctx, { actionId: "input:keydown_burst", type: "keydown_burst", count: 5, cadenceMs: 65, activeBackground: true });
        } else {
          await executeAction(ctx, { actionId: "pane:open", type: "open_task", index: 0, activeBackground: true });
          await executeAction(ctx, { actionId: "pane:close", type: "close_pane", activeBackground: true });
        }
        await ctx.page.waitForTimeout(150);
      } finally {
        if (sseTimer) clearInterval(sseTimer);
      }

      const drained = await drainPageObservers(ctx.page);
      for (const l of drained.loafs) maxEventOrLoaf = Math.max(maxEventOrLoaf, l.duration);
      for (const e of drained.events) maxEventOrLoaf = Math.max(maxEventOrLoaf, e.duration);
      samples.push(Number(maxEventOrLoaf.toFixed(3)));

      if (mode === "diagnostic" && rawDir) {
        mkdirSync(rawDir, { recursive: true });
        const { profile } = await ctx.cdp.send("Profiler.stop");
        await ctx.cdp.send("Tracing.end");
        await tracingDone;
        traceFile = join(rawDir, `${findingId}.trace.json`);
        cpuProfileFile = join(rawDir, `${findingId}.cpuprofile`);
        writeFileSync(traceFile, JSON.stringify({ traceEvents }), "utf8");
        writeFileSync(cpuProfileFile, JSON.stringify(profile), "utf8");
      }
    } finally {
      await cleanup(ctx);
    }
  }
  return { samples, traceFile, cpuProfileFile };
}

/** Contract Hook 7: cleanup(ctx) */
export async function cleanup(ctx) {
  if (!ctx) return;
  try {
    if (ctx.browser) await ctx.browser.close();
  } catch {
    // ignore
  }
  try {
    if (ctx.server) await ctx.server.close();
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

  const runId = `${new Date().toISOString().replace(/[-:T.Z]/g, "").slice(0, 14)}-axe-web-s${opts.seed}${opts.seededDefect ? "-seeded" : ""}`;
  const pf = await preflight();
  writeCheckpoint(outDir, runId, "preflight");

  const server = await startMockPortalServer({ staticDir: STATIC_DIR, seed: opts.seed });
  const runStartMs = Number(process.hrtime.bigint()) / 1e6;
  let controlRes;
  let discoveryRes;
  let overheadCtrlObs;
  let overheadDiscObs;
  let loafWindows;
  let clockDomains;

  try {
    // Control pass (minimal overhead)
    const ctrlCtx = await launch("control", { baseUrl: server.baseUrl, runId: `${runId}-ctrl`, seededDefect: opts.seededDefect });
    try {
      controlRes = await runSequence(ctrlCtx, {
        baseUrl: server.baseUrl,
        server,
        mode: "control",
        runStartMs,
        seededDefect: opts.seededDefect,
        cycles: 0,
        idleSeconds: 0,
      });
    } finally {
      await cleanup(ctrlCtx);
    }

    // Discovery pass (lightweight observers)
    const discCtx = await launch("discovery", { baseUrl: server.baseUrl, runId, seededDefect: opts.seededDefect });
    clockDomains = discCtx.clock_domains;
    try {
      discoveryRes = await runSequence(discCtx, {
        baseUrl: server.baseUrl,
        server,
        mode: "discovery",
        runStartMs,
        seededDefect: opts.seededDefect,
        cycles: opts.cycles,
        idleSeconds: opts.idleSeconds,
      });
    } finally {
      await cleanup(discCtx);
    }

    // More control/discovery pairs, alternated so runner drift hits both
    // sides alike; they feed only the overhead estimate.
    overheadCtrlObs = [...controlRes.observations];
    overheadDiscObs = [...discoveryRes.observations];
    loafWindows = [discoveryRes.observations.filter((r) => r.category === "rendering_input_delay" && r.blocking_ms !== undefined).map((r) => r.value_ms)];
    for (let k = 1; k <= OVERHEAD_EXTRA_PAIRS; k++) {
      for (const mode of ["control", "discovery"]) {
        const extraCtx = await launch(mode, { baseUrl: server.baseUrl, runId: `${runId}-ovh${k}-${mode}`, seededDefect: opts.seededDefect });
        try {
          const res = await runSequence(extraCtx, { baseUrl: server.baseUrl, server, mode, runStartMs, seededDefect: opts.seededDefect, cycles: 0, idleSeconds: 0, actionsOnly: true });
          (mode === "control" ? overheadCtrlObs : overheadDiscObs).push(...res.observations);
          if (mode === "discovery") loafWindows.push(res.loafDurations);
        } finally {
          await cleanup(extraCtx);
        }
      }
    }

    writeCheckpoint(outDir, runId, "discovery", "ok", {
      actions: discoveryRes.actions.length,
      observations: discoveryRes.observations.length,
    });

    // Write JSONL logs into evidence-bundle
    const obsPath = join(outDir, "observations.jsonl");
    const ctrlPath = join(outDir, "control.jsonl");
    writeFileSync(obsPath, discoveryRes.observations.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
    writeFileSync(ctrlPath, controlRes.observations.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
    writeFileSync(join(bundleDir, "actions.jsonl"), discoveryRes.actions.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
    writeFileSync(join(bundleDir, "backend-events.jsonl"), server.emittedEvents.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
    writeFileSync(
      join(bundleDir, "cycles-and-idle.json"),
      JSON.stringify({ cycles: discoveryRes.cycleSnapshots, idle: discoveryRes.idleReport }, null, 2) + "\n",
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
    const resolver = createSourceMapResolver(STATIC_DIR, "web");

    // Phase 3 & 4: Replay & Diagnostic attribution for selected candidates (up to 5)
    for (let idx = 0; idx < Math.min(selected.length, 5); idx++) {
      const cand = selected[idx];
      const fid = `F-${String(idx + 1).padStart(3, "0")}`;

      if (cand.category === "rendering_input_delay" || cand.category === "navigation_latency") {
        const rep = await replay({
          baseUrl: server.baseUrl,
          server,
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
          title: `Main-thread stall during ${cand.signature}`,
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
          repro_recipe: `PROFILE_BUILD=1 npm -w web run build && node web/perf/adapter.mjs run --out /tmp/perf-web --skill-dir <skill> --seed ${opts.seed}`,
        };
        if (rep.traceFile) finding.raw_trace_path = `raw/${rep.traceFile.split("/").pop()}`;
        if (rep.cpuProfileFile) finding.raw_cpuprofile_path = `raw/${rep.cpuProfileFile.split("/").pop()}`;
        findings.push(finding);
      } else if (cand.category === "memory_retention") {
        findings.push({
          id: fid,
          category: "memory_retention",
          title: "Post-GC memory/DOM retention slope across task-pane mount/unmount cycles",
          severity: "medium",
          attribution_status: opts.seededDefect ? "proven" : "correlated_not_proven",
          confidence: "medium",
          repeatability: { reproduced: 1, attempted: 1 },
          occurrences: cand.occurrences,
          discovery_impact_ms: cand.stats_ms,
          affected_actions: ["pane:open", "pane:close"],
          dossier_ref: `dossiers.md#${fid.toLowerCase()}`,
          source_locators: [
            {
              repo: "popodidi/axe",
              commit: pf.target_commit,
              path: "web/app/dashboard.tsx",
              lines: [300, 320],
              source_map_status: "mapped",
            },
          ],
          evidence_bundle_refs: [{ type: "cycles_and_idle", path: "evidence-bundle/cycles-and-idle.json" }],
          raw_capture_status: "not_captured",
        });
      } else if (cand.category === "idle_cpu") {
        findings.push({
          id: fid,
          category: "idle_cpu",
          title: `Elevated renderer main-thread CPU during idle dwell (${discoveryRes.idleReport?.task_cpu_pct_1core ?? 0}% of 1 core)`,
          severity: "medium",
          attribution_status: opts.seededDefect ? "proven" : "correlated_not_proven",
          confidence: "medium",
          repeatability: { reproduced: 1, attempted: 1 },
          occurrences: cand.occurrences,
          discovery_impact_ms: cand.stats_ms,
          affected_actions: ["app:idle_dwell"],
          dossier_ref: `dossiers.md#${fid.toLowerCase()}`,
          source_locators: [],
          evidence_bundle_refs: [{ type: "cycles_and_idle", path: "evidence-bundle/cycles-and-idle.json" }],
          raw_capture_status: "not_captured",
        });
      }
    }

    writeCheckpoint(outDir, runId, "diagnose", "ok", { findings: findings.length, diagnostic_attempts_used: diagnosticAttemptsUsed });

    const wallSecondsUsed = Number(((Date.now() - wallStart) / 1000).toFixed(2));
    const diskPeakMb = Number((dirSizeBytes(outDir) / (1024 * 1024)).toFixed(3));

    const overheadDiscovery = overheadPct(overheadCtrlObs, overheadDiscObs);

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
    const idleCpuVal = discoveryRes.idleReport?.task_cpu_pct_1core ?? null;
    // renderer_loaf_ms is the median of the discovery windows' own LoAF
    // medians (0 for a window without one), as the baseline is a median of
    // single-window run medians: one stray long frame in one window does not
    // become the run's value.
    const windowMedians = loafWindows.map((w) => (w.length ? computeStats(w).median : 0));
    const inputDelayObs = discoveryRes.observations.filter((r) => r.input_delay_ms !== undefined).map((r) => r.input_delay_ms);
    const loafStats = { ...computeStats(windowMedians), window_medians: windowMedians };
    const inputDelayStats = inputDelayObs.length ? computeStats(inputDelayObs) : { median: 0, iqr: [0, 0], min: 0, max: 0, sample_n: 1 };

    const manifest = {
      schema_version: "0.2.0",
      run_id: runId,
      synthetic: Boolean(opts.seededDefect),
      mode: diagnosticAttemptsUsed > 0 ? "discover+diagnose" : "discovery",
      budget_status: "ok",
      provenance: {
        shared_skill_version: opts.gateMode && !skillDir ? "standalone-gate" : opts.skillVersion || "unknown",
        adapter_revision: `popodidi/axe:web/perf/adapter.mjs@${pf.target_commit.slice(0, 12)}`,
        target_repo: "popodidi/axe",
        target_commit: pf.target_commit,
      },
      build: pf.build,
      environment: pf.environment,
      workload: {
        adapter: "axe-control-plane-chromium",
        strategy: "seeded+concurrent+cycles+idle",
        seed: opts.seed,
        fixture_profile: "synthetic-240-tasks-16-bots-60-docs",
        pacing: { action_ms: 80, background_sse_ms: 100, idle_dwell_s: opts.idleSeconds },
        warmup_discarded: { iterations: 2, seconds: 0 },
        clock_domains: clockDomains,
      },
      metric_availability: pf.metric_availability,
      metrics: {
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
        input_delay_ms: {
          status: "available",
          unit: "ms",
          median: inputDelayStats.median,
          stats: inputDelayStats,
        },
      },
      coverage: {
        states_visited: 7,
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
      // Phase 5: Extract compact bundle, render reports, prune raw captures, validate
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
    await cleanup({ server });
  }
}

function parseCli(argv) {
  const cmd = argv[0] || "preflight";
  const opts = {
    out: "/tmp/axe-web-perf",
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
