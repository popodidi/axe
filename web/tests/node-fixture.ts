import type { Page, Route } from "@playwright/test";
import { mockDesk } from "./fixtures";

// Synthetic node metrics: a smooth daily load with a gap (the node down for
// a while) and a few runs of each kind.
const GIB = 2 ** 30;
const steps: Record<string, [number, number, string]> = {
  "1h": [3600, 15, "raw"],
  "6h": [6 * 3600, 60, "raw"],
  "24h": [86400, 300, "rollup"],
  "7d": [7 * 86400, 1800, "rollup"],
  "14d": [14 * 86400, 3600, "rollup"],
  "30d": [30 * 86400, 7200, "rollup"],
};

export function nodeSeries(range: string, now: number) {
  const [span, step, source] = steps[range] ?? steps["6h"];
  const to = Math.floor(now / step) * step + step;
  const from = to - span - step;
  const points = [];
  for (let t = from; t < to; t += step) {
    const k = (t - from) / span;
    // The node was down for a twentieth of the range.
    if (k > 0.55 && k < 0.6) continue;
    const wave = (Math.sin(k * Math.PI * 4) + 1) / 2;
    const cpu = 12 + 50 * wave;
    const task = Math.round(1 + 2 * wave);
    const bot = k > 0.7 ? 1 : 0;
    points.push({
      t,
      n: Math.max(1, step / 15),
      cpu_avg: cpu,
      cpu_max: Math.min(100, cpu + 18),
      mem_used_avg: (5 + 3 * wave) * GIB,
      mem_used_max: (5.6 + 3 * wave) * GIB,
      mem_total: 16 * GIB,
      load1_avg: 0.4 + 2 * wave,
      load1_max: 0.6 + 2.4 * wave,
      disk_free_min: 120 * GIB,
      task_avg: task,
      task_max: task + 1,
      bot_avg: bot,
      bot_max: bot,
      service_avg: 2,
      service_max: 2,
      scheduled_avg: k > 0.3 && k < 0.33 ? 1 : 0,
      scheduled_max: k > 0.3 && k < 0.33 ? 1 : 0,
      // Network: steady downloads with a burst when runs peak.
      net_rx_avg: (200 + 1800 * wave) * 1024,
      net_rx_max: (400 + 3000 * wave) * 1024,
      net_tx_avg: (40 + 300 * wave) * 1024,
      net_tx_max: (80 + 600 * wave) * 1024,
    });
  }
  return {
    node: "default",
    range,
    source,
    step_seconds: step,
    from,
    to,
    now,
    sample_seconds: 15,
    server_version: "0.5.4 (5437bf3602b8)",
    points,
    current: {
      at: now - 7,
      cpu_percent: 23.4,
      cpu_cores: 8,
      cpu_used_cores: 1.87,
      mem_used_bytes: 6.2 * GIB,
      mem_total_bytes: 16 * GIB,
      load1: 1.2,
      load5: 0.98,
      load15: 0.75,
      disk_free_bytes: 120.4 * GIB,
      disk_total_bytes: 500 * GIB,
      disk_path: "/srv/axe/.runs",
      node_version: "0.5.4 (5437bf3602b8)",
      cli_version: "0.5.3 (7467135d8cb8)",
      net_rx_bytes_per_second: 1.5 * 1024 * 1024,
      net_tx_bytes_per_second: 220 * 1024,
      runs: {
        task: { harvis: 2, tiktape: 1 },
        bot: { cos: 1 },
        service: { trader: 2 },
        scheduled: {},
      },
    },
  };
}

/**
 * `GET /api/runtimes`: a Claude subscription (its week), a Claude runtime
 * on an API key that ran out of credit (its spend), a working key runtime,
 * a subscription its five-hour window holds, Codex's five hours,
 * Antigravity's Gemini week, and a runtime with no meter.
 */
// Quota windows reset 2 days 4 hours after the test starts; the half hour more
// keeps "2d 4h" true through a slow run of every test that shares this module.
const reset = Math.floor(Date.now() / 1000) + 2 * 86400 + 4 * 3600 + 1800;
export const runtimesView = {
  managed: true,
  stale: false,
  report_age_seconds: 4,
  runtimes: [
    { name: "claude-1", harness: "claude-code", state: "ok", healthy: true, in_use: 2, meter: "window",
      out_of_credit: false, quota: { window: "seven_day", utilization: 0.2, resets_at: reset } },
    { name: "claude-2", harness: "claude-code", state: "ok", healthy: true, in_use: 1, meter: "spend",
      out_of_credit: false, spend_7d: 1.837, providers: [{ id: "deepseek", state: "ok" }] },
    { name: "claude-3", harness: "claude-code", state: "limited", healthy: false, until: null, in_use: 0,
      meter: "spend", out_of_credit: true, spend_7d: 12 },
    { name: "claude-4", harness: "claude-code", state: "limited", healthy: false, until: reset, in_use: 0,
      meter: "window", out_of_credit: false,
      quota: { window: "five_hour", utilization: 1, resets_at: reset, status: "rejected" } },
    { name: "codex-1", harness: "codex", state: "ok", healthy: true, in_use: 0, meter: "window", out_of_credit: false,
      quota: { window: "five_hour", utilization: 0.35, resets_at: reset, status: "allowed" } },
    { name: "antigravity-1", harness: "antigravity", state: "ok", healthy: true, in_use: 0, meter: "window",
      out_of_credit: false,
      quota: { window: "seven_day", group: "Gemini Models", utilization: 0.14, resets_at: reset, status: "allowed" } },
    { name: "codex-2", harness: "codex", state: "ok", healthy: true, in_use: 0, meter: "none", out_of_credit: false },
  ],
  harnesses: [
    { harness: "claude-code", display: "Claude" },
    { harness: "codex", display: "Codex" },
    { harness: "antigravity", display: "Antigravity" },
  ],
};

/**
 * `GET /api/node/tunnels` on the same grid: two named tunnels and a third
 * folded into Other, a busy stretch, and lines dropped before a third of
 * the range.
 */
export function tunnelStats(range: string, now: number) {
  const [span, step] = steps[range] ?? steps["6h"];
  const to = Math.floor(now / step) * step + step;
  const from = to - span - step;
  const points = [];
  const named = [
    { id: "k3x9q2m7pa", name: "vite", requests: [] as number[], bytes_in: [] as number[], bytes_out: [] as number[] },
    { id: "p8w2n4c6za", name: null, requests: [] as number[], bytes_in: [] as number[], bytes_out: [] as number[] },
  ];
  for (let t = from; t < to; t += step) {
    const k = (t - from) / span;
    const busy = k > 0.4 && k < 0.7 ? 1 : 0.2;
    const a = Math.round(step * 0.5 * busy);
    const b = Math.round(step * 0.2 * busy);
    const other = k > 0.8 ? Math.round(step * 0.1) : 0;
    named[0].requests.push(a);
    named[0].bytes_in.push(a * 600);
    named[0].bytes_out.push(a * 24000);
    named[1].requests.push(b);
    named[1].bytes_in.push(b * 300);
    named[1].bytes_out.push(b * 4000);
    const open = k > 0.8 ? 3 : 2;
    points.push({
      t,
      open,
      open_seconds: open * Math.max(0, Math.min(step, now - t)),
      requests: a + b + other,
      bytes_in: a * 600 + b * 300 + other * 200,
      bytes_out: a * 24000 + b * 4000 + other * 1000,
    });
  }
  return {
    range,
    step_seconds: step,
    from,
    to,
    now,
    points,
    tunnels: named,
    complete_since: from + Math.round(span / 3),
    requests_kept: 1000,
  };
}

/** `GET /api/tunnels`: three open tunnels and a closed one. */
export function tunnelList(now: number) {
  const iso = (t: number) => new Date(t * 1000).toISOString().replace(/\.\d+Z$/, "Z");
  const t = (id: string, name: string | null, state = "open") => ({
    id,
    name,
    owner: "bot:ops-bot",
    target: "http://127.0.0.1:5173",
    url: `http://t-${id}.axe.lan/`,
    node: "vm-1",
    host_header: "target",
    visibility: "private",
    created_by: "bot:ops-bot",
    created_at: iso(now - 3600),
    closed_at: state === "open" ? null : iso(now - 60),
    state,
    bytes_in: 0,
    bytes_out: 0,
    expires_at: iso(now + 3600),
  });
  return [t("k3x9q2m7pa", "vite"), t("p8w2n4c6za", null), t("m1n2b3v4cx", "storybook"), t("cl05edcl05", "old", "closed")];
}

/**
 * The desk plus `GET /api/node/metrics`, `GET /api/node/tunnels` (404 with
 * `tunnelsOff`, as a server with tunnels off answers) and `GET /api/runtimes`;
 * returns the ranges requested. `GET /api/tunnels` stays the desk's 404 (the
 * nav keeps its views) unless a test routes `tunnelList`.
 */
export async function mockNode(page: Page, empty = false, tunnelsOff = false) {
  await mockDesk(page);
  await page.route("http://axe.test/api/runtimes", (route: Route) => route.fulfill({ json: runtimesView }));
  const ranges: string[] = [];
  await page.route("http://axe.test/api/node/metrics**", (route: Route) => {
    const range = new URL(route.request().url()).searchParams.get("range") || "1h";
    ranges.push(range);
    const now = Math.floor(Date.now() / 1000);
    const s = nodeSeries(range, now);
    return route.fulfill({ json: empty ? { ...s, points: [], current: null } : s });
  });
  await page.route("http://axe.test/api/node/tunnels**", (route: Route) => {
    if (tunnelsOff)
      return route.fulfill({ status: 404, json: { error: "tunnels are not enabled on this server" } });
    const range = new URL(route.request().url()).searchParams.get("range") || "1h";
    return route.fulfill({ json: tunnelStats(range, Math.floor(Date.now() / 1000)) });
  });
  return ranges;
}
