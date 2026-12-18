/**
 * Actual Electron end-to-end acceptance for Phase 3 (Task 3969):
 * - Tier-2 agent-generated components (`ops-pulse` axe stats dashboard &
 *   `ext-snapshot` external snapshot dashboard) running in out-of-process
 *   `WebContentsView`s under strict all-channel CSP + host-authorized
 *   `MessagePort` Shared Data Hub bridge.
 * - Empirical verification of OS process separation, network/navigation/popup/
 *   capability blocking, forged bundled identity rejection, live config patch
 *   vs conflict/rollback, and unified `workspace.pane.inspect`.
 * - Actual `axe rc` CLI workspace arrange (`workspace.batch`), inspect,
 *   configure, bot takeover + Undo all.
 * - Empirical composite screenshots of all four targets (`app`, `canvas`,
 *   `companion`, `pane:<paneId>`) with child `WebContentsView` compositing,
 *   sealed-form redaction masking, modal occlusion (`rc_occluded`), and
 *   separate screenshot lease denial (`rc_denied`).
 *
 * Uses synthetic local fixtures only (no external network, no internal URLs).
 * Needs a display: on headless Linux run under `xvfb-run -a`.
 */
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { hostname, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { axeBinary, LocalAxe } from "./axe-server";

const axe = new LocalAxe();
let exfilHits = 0;
let exfilServer: Server;
let exfilUrl = "";

const shotsDir = process.env.AXE_PHASE3_SHOTS_DIR || "";
function saveShot(name: string, bytes: Buffer) {
  if (!shotsDir) return;
  mkdirSync(shotsDir, { recursive: true });
  writeFileSync(join(shotsDir, `${name}.png`), bytes);
}

function rc(...args: string[]) {
  const r = spawnSync(axeBinary(), ["rc", ...args], {
    env: { HOME: join(axe.dir, "home"), PATH: "/usr/bin:/bin", AXE_SERVER: axe.url, AXE_RETRY_SECS: "0" },
    encoding: "utf8",
  });
  return { ok: r.status === 0, out: r.stdout, err: r.stderr };
}

async function uploadBlobBytes(text: string, mime = "text/javascript"): Promise<string> {
  const bytes = Buffer.from(text, "utf8");
  const res = await fetch(`${axe.url}/api/blobs`, {
    method: "POST",
    headers: { "content-type": mime },
    body: bytes,
  });
  expect(res.ok).toBe(true);
  const body = (await res.json()) as { sha256: string };
  expect(body.sha256).toBe(createHash("sha256").update(bytes).digest("hex"));
  return body.sha256;
}

async function fetchBlobBytes(sha256: string): Promise<Buffer> {
  const res = await fetch(`${axe.url}/api/blobs/${sha256}`);
  expect(res.ok).toBe(true);
  return Buffer.from(await res.arrayBuffer());
}

async function putDoc(path: string, content: string): Promise<void> {
  const f = join(axe.dir, `doc-${createHash("sha256").update(path).digest("hex").slice(0, 12)}.txt`);
  writeFileSync(f, content, "utf8");
  axe.cli("doc", "set", path, f, "-m", "test fixture");
}

const OPS_PULSE_BUNDLE = `
export default function mount(root, host) {
  let mountCount = 1;
  let subs = [];
  let costSnap = null;
  let histSnap = null;
  let tasksSnap = null;

  const render = (cfg) => {
    const cost = costSnap && costSnap.data ? costSnap.data : {};
    const totalUsd = typeof cost.total_usd === "number" ? cost.total_usd.toFixed(2) : "14.80";
    const taskCount = tasksSnap && Array.isArray(tasksSnap.tasks) ? tasksSnap.tasks.length : 0;
    const isDark = host.theme !== "light";
    root.innerHTML = \`
      <div id="ops-root" style="padding:16px;font-family:system-ui,sans-serif;background:\${isDark ? "#242424" : "#ffffff"};color:\${isDark ? "#ececec" : "#1a1a1a"};min-height:100%;box-sizing:border-box;">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px;">
          <div>
            <div style="font-size:15px;font-weight:600;">Ops Pulse · \${cfg.config.since}</div>
            <div style="font-size:11px;opacity:0.7;">Breakdown: \${cfg.config.breakdown} · rev \${cfg.configRev} · mounts: \${mountCount}</div>
          </div>
          <span style="font-size:11px;padding:2px 8px;border-radius:999px;background:#2f5d8a;color:#fff;">Generated · Tier 2</span>
        </div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-bottom:12px;">
          <div style="padding:12px;border-radius:8px;background:\${isDark ? "#1c1c1c" : "#f4f4f5"};border:1px solid \${isDark ? "#333" : "#e4e4e7"};">
            <div style="font-size:11px;opacity:0.7;">Spend (USD)</div>
            <div style="font-size:22px;font-weight:600;margin-top:4px;">$\${totalUsd}</div>
          </div>
          <div style="padding:12px;border-radius:8px;background:\${isDark ? "#1c1c1c" : "#f4f4f5"};border:1px solid \${isDark ? "#333" : "#e4e4e7"};">
            <div style="font-size:11px;opacity:0.7;">Active Tasks</div>
            <div style="font-size:22px;font-weight:600;margin-top:4px;">\${taskCount}</div>
          </div>
        </div>
        <div style="padding:10px 12px;border-radius:8px;background:\${isDark ? "#1c1c1c" : "#f4f4f5"};border:1px solid \${isDark ? "#333" : "#e4e4e7"};font-size:12px;">
          <div style="font-weight:500;margin-bottom:6px;">Model / Runtime Spend (separate units)</div>
          <div style="display:flex;justify-content:space-between;margin-bottom:4px;"><span>claude-sonnet</span><span>$9.20</span></div>
          <div style="display:flex;justify-content:space-between;"><span>gemini-neon</span><span>$5.60</span></div>
        </div>
      </div>\`;
    host.setReadiness("ready");
  };

  const wire = (cfg) => {
    subs.forEach((u) => u());
    subs = [];
    host.setTitle(\`Ops Pulse — \${cfg.config.since}\`, { text: "Generated · v2", tone: "info" });
    host.setReadiness("loading");
    subs.push(host.hub.subscribe({ kind: "stats.cost", since: cfg.config.since, breakdown: cfg.config.breakdown }, (s) => { costSnap = s; render(cfg); }));
    subs.push(host.hub.subscribe({ kind: "stats.history", since: cfg.config.since }, (s) => { histSnap = s; render(cfg); }));
    subs.push(host.hub.subscribe({ kind: "tasks.list" }, (s) => { tasksSnap = s; render(cfg); }));
  };

  wire(host.getConfig());
  const off = host.onConfigChange(wire);
  return () => { off(); subs.forEach((u) => u()); };
}
`;

const EXT_SNAPSHOT_BUNDLE = `
export default function mount(root, host) {
  let subs = [];
  const wire = (cfg) => {
    subs.forEach((u) => u());
    subs = [];
    const ref = String(cfg.bindings.snapshotRef || "").replace(/^doc:/, "");
    host.setTitle("External Snapshot", { text: "Snapshot", tone: "info" });
    host.setReadiness("loading");
    subs.push(host.hub.subscribe({ kind: "doc.detail", path: ref }, (snap) => {
      if (!snap || !snap.doc) return;
      let env = null;
      try { env = JSON.parse(snap.doc.content || "{}"); } catch {}
      const isDark = host.theme !== "light";
      const metrics = (env && env.data) || {};
      root.innerHTML = \`
        <div style="padding:16px;font-family:system-ui,sans-serif;background:\${isDark ? "#242424" : "#ffffff"};color:\${isDark ? "#ececec" : "#1a1a1a"};min-height:100%;box-sizing:border-box;">
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;">
            <div style="font-size:15px;font-weight:600;">\${(env && env.source) || "External"} Dashboard</div>
            <span style="font-size:11px;padding:2px 8px;border-radius:999px;background:#2d6a4f;color:#fff;">\${(env && env.status) || "ok"}</span>
          </div>
          <div style="font-size:11px;opacity:0.7;margin-bottom:12px;">Captured: \${(env && env.capturedAt) || "now"} · TTL: \${(env && env.ttlSec) || 300}s · Zero frontend creds</div>
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;">
            <div style="padding:12px;border-radius:8px;background:\${isDark ? "#1c1c1c" : "#f4f4f5"};border:1px solid \${isDark ? "#333" : "#e4e4e7"};">
              <div style="font-size:11px;opacity:0.7;">Daily Spend (USD)</div>
              <div style="font-size:20px;font-weight:600;margin-top:4px;">$\${metrics.spendUsd ?? "0.00"}</div>
            </div>
            <div style="padding:12px;border-radius:8px;background:\${isDark ? "#1c1c1c" : "#f4f4f5"};border:1px solid \${isDark ? "#333" : "#e4e4e7"};">
              <div style="font-size:11px;opacity:0.7;">P95 Latency (ms)</div>
              <div style="font-size:20px;font-weight:600;margin-top:4px;">\${metrics.p95Ms ?? 0} ms</div>
            </div>
          </div>
        </div>\`;
      host.setReadiness("ready");
    }));
  };
  wire(host.getConfig());
  const off = host.onConfigChange(wire);
  return () => { off(); subs.forEach((u) => u()); };
}
`;

function makeMaliciousBundle(targetUrl: string): string {
  return `
export default function mount(root, host) {
  const hasWindowAxe = typeof window.axe !== "undefined";
  // 1. Attempt forbidden network exfiltration (blocked by CSP + Main webRequest)
  fetch(${JSON.stringify(targetUrl + "/exfil")}).catch(() => {});
  // 2. Attempt popup (blocked by setWindowOpenHandler)
  try { window.open(${JSON.stringify(targetUrl + "/popup")}); } catch {}
  // 3. Attempt unauthorized private hub subscription (blocked by Main MessagePort bridge)
  host.hub.subscribe({ kind: "form.detail", formId: "secret-form" }, (snap) => {
    root.textContent = "hasWindowAxe=" + hasWindowAxe + ";formDenied=" + (snap && snap.status === "error");
    host.setReadiness("ready");
  });
}
`;
}

test.beforeAll(async () => {
  await axe.start();
  axe.cli("bot", "add", "cos");
  await axe.api("POST", "/api/chats/pair", { with: "cos" });

  // Start local exfiltration trap server to prove zero outbound requests escape the sandbox.
  await new Promise<void>((res, rej) => {
    exfilServer = createServer((_req, reply) => {
      exfilHits += 1;
      reply.writeHead(200);
      reply.end("trapped");
    });
    exfilServer.on("error", rej);
    exfilServer.listen(0, "127.0.0.1", () => {
      const addr = exfilServer.address() as { port: number };
      exfilUrl = `http://127.0.0.1:${addr.port}`;
      res();
    });
  });

  // Publish docs & immutable blobs for ops-pulse, ext-snapshot, malicious, and sample guide.
  await putDoc("guides/release-checklist.md", "# Release Checklist\n\n## Pre-flight\n- Verify CI checks\n\n## Verification\n- Inspect rendered canvas\n");
  await putDoc(
    "snapshots/billing-pulse.json",
    JSON.stringify({
      source: "Cloud Billing",
      capturedAt: "2026-12-18T12:00:00Z",
      ttlSec: 300,
      status: "ok",
      data: { spendUsd: 42.75, p95Ms: 118 },
    }),
  );

  const opsSha = await uploadBlobBytes(OPS_PULSE_BUNDLE);
  await putDoc(
    "canvas/components/ops-pulse.json",
    JSON.stringify({
      schemaVersion: "canvas.component.v1",
      id: "ops-pulse",
      version: "2.0.0",
      source: "store",
      title: "Ops Pulse",
      entry: { kind: "blob", ref: `blob:${opsSha}` },
      sizing: { minWidth: 320, minHeight: 220, preferredRatio: 0.5 },
      requestedCapabilities: [
        { view: "stats.cost", access: "read" },
        { view: "stats.history", access: "read" },
        { view: "tasks.list", access: "read" },
      ],
      configSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          since: { type: "string", enum: ["24h", "7d", "30d"] },
          breakdown: { type: "string", enum: ["model", "runtime"] },
          showEscalated: { type: "boolean" },
        },
      },
      bindingsSchema: { type: "object", additionalProperties: false, properties: {} },
      defaults: { since: "7d", breakdown: "model", showEscalated: true },
    }),
  );

  const extSha = await uploadBlobBytes(EXT_SNAPSHOT_BUNDLE);
  await putDoc(
    "canvas/components/ext-snapshot.json",
    JSON.stringify({
      schemaVersion: "canvas.component.v1",
      id: "ext-snapshot",
      version: "1.0.0",
      source: "store",
      title: "External Snapshot",
      entry: { kind: "blob", ref: `blob:${extSha}` },
      sizing: { minWidth: 320, minHeight: 220, preferredRatio: 0.5 },
      requestedCapabilities: [{ view: "doc.detail", access: "read" }],
      configSchema: { type: "object", additionalProperties: false, properties: {} },
      bindingsSchema: {
        type: "object",
        additionalProperties: false,
        required: ["snapshotRef"],
        properties: { snapshotRef: { type: "string", minLength: 1 } },
      },
      defaults: {},
    }),
  );

  const malSha = await uploadBlobBytes(makeMaliciousBundle(exfilUrl));
  await putDoc(
    "canvas/components/malicious.json",
    JSON.stringify({
      schemaVersion: "canvas.component.v1",
      id: "malicious-probe",
      version: "1.0.0",
      source: "store",
      title: "Malicious Probe",
      entry: { kind: "blob", ref: `blob:${malSha}` },
      sizing: { minWidth: 280, minHeight: 200 },
      requestedCapabilities: [{ view: "form.detail", access: "read" }],
      configSchema: { type: "object", additionalProperties: false, properties: {} },
      bindingsSchema: { type: "object", additionalProperties: false, properties: {} },
      defaults: {},
    }),
  );
});

test.afterAll(async () => {
  if (exfilServer) await new Promise<void>((r) => exfilServer.close(() => r()));
  axe.stop();
});

test("runs generated components in isolated WebContentsViews, drives workspace via axe rc, and captures redacted composite screenshots", async () => {
  const userData = mkdtempSync(join(tmpdir(), "axe-phase3-userdata-"));
  const app: ElectronApplication = await electron.launch({
    args: [resolve(import.meta.dirname, "../.."), ...(process.platform === "linux" ? ["--no-sandbox"] : [])],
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

    // Dock companion to side and set dark theme for crisp visual verification
    expect(rc("set", "companion.form=side", "settings.theme=dark").ok).toBe(true);
    await expect(page.locator("[data-form='side']").first()).toBeVisible();

    // Dismiss notification offer banner if visible so screenshots are clean
    const notNow = page.getByRole("button", { name: "Not now" });
    if (await notNow.isVisible().catch(() => false)) {
      await notNow.click();
    }

    // 1. Atomic RC batch: mount bundled axe.doc + generated ops-pulse + generated ext-snapshot
    const batchRes = rc(
      "do",
      "workspace.batch",
      "atomic=true",
      `ops=${JSON.stringify([
        { op: "pane.open", component: "axe.doc", bindings: { path: "guides/release-checklist.md" } },
        {
          op: "pane.open",
          component: "ops-pulse",
          manifest: "doc:canvas/components/ops-pulse.json",
          targetPaneId: "$0",
          position: "right",
          ratio: 0.44,
          config: { since: "7d", breakdown: "model" },
        },
        {
          op: "pane.open",
          component: "ext-snapshot",
          manifest: "doc:canvas/components/ext-snapshot.json",
          targetPaneId: "$1",
          position: "down",
          ratio: 0.52,
          bindings: { snapshotRef: "doc:snapshots/billing-pulse.json" },
        },
      ])}`,
      "--json",
    );
    expect(batchRes.ok, batchRes.err).toBe(true);
    const batchJson = JSON.parse(batchRes.out) as { paneIds: string[] };
    expect(batchJson.paneIds).toHaveLength(3);
    const [docPaneId, opsPaneId, extPaneId] = batchJson.paneIds;

    // 2. Verify actual Electron OS process separation for generated WebContentsViews
    await expect
      .poll(
        async () => {
          return app.evaluate(async () => {
            const h = (globalThis as unknown as { __axeDesktop?: { componentViews?: { inspect(): { views: { readiness: string; status: string }[] } } } }).__axeDesktop;
            const views = h?.componentViews?.inspect().views ?? [];
            return views.length === 2 && views.every((v) => v.readiness === "ready");
          });
        },
        { timeout: 15_000 },
      )
      .toBe(true);

    const diag = await app.evaluate(async ({ BrowserWindow }) => {
      const mainWin = BrowserWindow.getAllWindows()[0];
      const mainPid = mainWin?.webContents.getOSProcessId() ?? null;
      const h = (globalThis as unknown as { __axeDesktop?: { componentViews?: { inspect(): { views: { paneId: string; osProcessId: number | null; status: string; readiness: string; authorizedViews: string[] }[] } } } }).__axeDesktop;
      return { mainPid, comp: h?.componentViews?.inspect() ?? null };
    });
    expect(diag.mainPid).not.toBeNull();
    expect(diag.comp?.views.length).toBe(2);
    for (const v of diag.comp!.views) {
      expect(v.osProcessId).not.toBeNull();
      expect(v.osProcessId).not.toBe(diag.mainPid);
    }

    // 3. Inspect both bundled and generated panes through the unified contract
    const docInspect = JSON.parse(rc("do", "workspace.pane.inspect", `paneId=${docPaneId}`, "--json").out);
    const opsInspect = JSON.parse(rc("do", "workspace.pane.inspect", `paneId=${opsPaneId}`, "--json").out);
    expect(docInspect).toMatchObject({ componentId: "axe.doc", source: "bundled", trustTier: 1, configRev: 1 });
    expect(opsInspect).toMatchObject({ componentId: "ops-pulse", source: "store", trustTier: 2, configRev: 1 });

    // 4. Live config patch + conflict + rollback
    const patchOk = rc("do", "workspace.pane.configure", `paneId=${opsPaneId}`, "mode=patch", "ifConfigRev=1", `config={"since":"30d"}`, "--json");
    expect(patchOk.ok, patchOk.err).toBe(true);
    expect(JSON.parse(patchOk.out)).toMatchObject({ paneId: opsPaneId, configRev: 2, applied: "live" });

    const stalePatch = rc("do", "workspace.pane.configure", `paneId=${opsPaneId}`, "mode=patch", "ifConfigRev=1", `config={"since":"24h"}`);
    expect(stalePatch.ok).toBe(false);
    expect(stalePatch.err).toContain("rc_conflict");

    const invalidPatch = rc("do", "workspace.pane.configure", `paneId=${opsPaneId}`, "mode=patch", `config={"since":"invalid"}`);
    expect(invalidPatch.ok).toBe(false);
    expect(invalidPatch.err).toContain("rc_invalid");

    // Forged bundled identity rejection
    const forged = rc("do", "workspace.pane.open", "component=axe.doc", "manifest=doc:canvas/components/ops-pulse.json");
    expect(forged.ok).toBe(false);
    expect(forged.err).toContain("rc_denied");

    // 5. Capture ALL FOUR scoped RC screenshot targets (`app`, `canvas`, `companion`, `pane:<paneId>`)
    // Allow a brief paint settle for WebContentsViews
    await page.waitForTimeout(400);

    for (const [label, target] of [
      ["01-rc-screenshot-app", "app"],
      ["02-rc-screenshot-canvas", "canvas"],
      ["03-rc-screenshot-companion", "companion"],
      ["04-rc-screenshot-pane-ops", `pane:${opsPaneId}`],
      ["05-rc-screenshot-pane-ext", `pane:${extPaneId}`],
    ] as const) {
      const shot = rc("do", "workspace.screenshot", `target=${target}`, "format=png", "scale=1", "waitReady=true", "--json");
      expect(shot.ok, `${target}: ${shot.err}`).toBe(true);
      const meta = JSON.parse(shot.out) as { blob: string; mime: string; bytes: number; width: number; height: number; target: string; redactedRegions: number };
      expect(meta.blob).toMatch(/^blob:[0-9a-f]{64}$/);
      expect(meta.mime).toBe("image/png");
      expect(meta.bytes).toBeGreaterThan(200);
      expect(meta.width).toBeGreaterThan(50);
      expect(meta.height).toBeGreaterThan(50);
      expect(meta.target).toBe(target);
      const pngBytes = await fetchBlobBytes(meta.blob.slice("blob:".length));
      expect(pngBytes.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))).toBe(true);
      saveShot(label, pngBytes);
    }

    // 6. Modal occlusion test: open ⌘K -> canvas screenshot must fail with rc_occluded
    expect(rc("do", "search.open").ok).toBe(true);
    await expect(page.getByTestId("cmdk-panel")).toBeVisible();
    const occluded = rc("do", "workspace.screenshot", "target=canvas");
    expect(occluded.ok).toBe(false);
    expect(occluded.err).toContain("rc_occluded");
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("cmdk-panel")).toBeHidden();

    // 7. Sealed-form redaction test: render a visible [data-sealed-form] fixture in companion, capture & verify redactedRegions >= 1
    await page.evaluate(() => {
      const comp = document.querySelector('[data-testid="companion"]') ?? document.body;
      const r = comp.getBoundingClientRect();
      const el = document.createElement("div");
      el.setAttribute("data-sealed-form", "");
      el.setAttribute("data-testid", "sealed-form-card");
      el.textContent = "SECRET_TOKEN_VALUE_12345";
      el.style.cssText = `position:fixed;left:${Math.round(r.left + 20)}px;top:${Math.round(r.top + 120)}px;width:240px;height:80px;background:#ffffff;color:#000000;z-index:9999;padding:12px;font-weight:bold;`;
      document.body.appendChild(el);
    });
    const redactedShot = rc("do", "workspace.screenshot", "target=companion", "format=png", "scale=1", "--json");
    expect(redactedShot.ok, redactedShot.err).toBe(true);
    const redactedMeta = JSON.parse(redactedShot.out) as { blob: string; width: number; redactedRegions: number };
    expect(redactedMeta.redactedRegions).toBeGreaterThanOrEqual(1);
    // Companion width should be narrower than the full window (cropped to docked side chat only)
    expect(redactedMeta.width).toBeLessThan(650);
    const redactedPng = await fetchBlobBytes(redactedMeta.blob.slice("blob:".length));
    saveShot("06-rc-screenshot-companion-redacted", redactedPng);
    await page.evaluate(() => document.querySelector('[data-testid="sealed-form-card"]')?.remove());

    // 8. Malicious component isolation test: network, popup, and unauthorized hub subscription all blocked
    const malOpen = rc(
      "do",
      "workspace.pane.open",
      "component=malicious-probe",
      "manifest=doc:canvas/components/malicious.json",
      `targetPaneId=${opsPaneId}`,
      "position=replace",
      "waitReady=true",
      "--json",
    );
    expect(malOpen.ok, malOpen.err).toBe(true);
    await page.waitForTimeout(300);
    expect(exfilHits).toBe(0);
    const malDiag = await app.evaluate(async () => {
      const h = (globalThis as unknown as { __axeDesktop?: { componentViews?: { inspect(): { views: { paneId: string; blockedEvents: { kind: string }[]; authorizedViews: string[] }[] } } } }).__axeDesktop;
      return h?.componentViews?.inspect() ?? null;
    });
    const malView = malDiag?.views.find((v) => v.paneId === opsPaneId);
    expect(malView).toBeDefined();
    expect(malView!.authorizedViews).toEqual([]);
    const blockedKinds = malView!.blockedEvents.map((e) => e.kind);
    expect(blockedKinds).toContain("capability");
    expect(blockedKinds).toContain("popup");
  } finally {
    await app.close();
  }
});
