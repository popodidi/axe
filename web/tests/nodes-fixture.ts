import type { Page, Route } from "@playwright/test";
import { mockBots, bots as botList, bot as botDetail } from "./bots-fixture";
import { nodeSeries } from "./node-fixture";
import { serverVersion } from "./fixtures";

// A four-node fleet as `GET /api/nodes` lists it (multi-node phase 3, task
// 3644; the signed-off Quiet mockup): cloud and macbook-pro active,
// hlab-vm draining with a runtime that needs its login, old-box offline below
// the server's protocol with an open run. Synthetic data only.
const now = Date.now();
const iso = (msAgo: number) => new Date(now - msAgo).toISOString();
const build = (version: string) => ({ version, commit: null, artifact: "x" });
/** A speech model as a node reports it (`axe_node::stt::Stt::report`). */
const model = (id: string, label: string, size: number, status: string, extra: Record<string, unknown> = {}) => ({
  id,
  label,
  blurb: `${label}: synthetic blurb`,
  engine: id.startsWith("whisper") ? "whisper-cpp" : id === "apple-speech" ? "apple-speech" : "sherpa-onnx",
  accelerator: "cpu",
  os_specific: id === "apple-speech",
  size_bytes: size,
  languages: ["zh", "en"],
  status,
  ...extra,
});
const sttOf = (configured: string | null, models: ReturnType<typeof model>[], reported = true) => ({
  configured,
  active: configured ?? "sensevoice-small",
  default: "sensevoice-small",
  reported,
  models,
});
const crossPlatform = (whisper = "not_installed") => [
  model("sensevoice-small", "SenseVoice-Small", 180_000_000, "installed"),
  model("whisper-small", "Whisper Small", 200_000_000, whisper),
  model("whisper-large-v3-turbo", "Whisper Large-v3-Turbo", 585_000_000, "not_installed"),
];
export const fleet = [
  {
    name: "cloud",
    state: "active",
    connected: true,
    created_at: iso(30 * 86400e3),
    last_seen_at: iso(2e3),
    bots: ["ops-bot"],
    archived_bots: [],
    live_runs: 0,
    live_bot_runs: 1,
    services: ["ops-bot/sync"],
    tunnels: 1,
    keys: 0,
    build: build("0.19.4 (5437bf3602b8)"),
    protocol: 6,
    os: "linux",
    arch: "amd64",
    labels: ["hosted", "gvisor"],
    pubkey: "3a9fQwErTyUiOpAsDf12d4",
    reconnect_epoch: 42,
    stop_services: false,
    stt: sttOf(null, crossPlatform()),
  },
  {
    name: "macbook-pro",
    state: "active",
    connected: true,
    created_at: iso(10 * 86400e3),
    last_seen_at: iso(4e3),
    bots: ["watch-bot"],
    archived_bots: [],
    live_runs: 1,
    live_bot_runs: 0,
    services: [],
    tunnels: 0,
    keys: 0,
    build: build("0.19.4 (5437bf3602b8)"),
    protocol: 6,
    os: "darwin",
    arch: "arm64",
    labels: ["macos", "lan"],
    pubkey: "9b1cZxCvBnMmLkJh88e0",
    reconnect_epoch: 19,
    stop_services: false,
    stt: sttOf("whisper-small", [...crossPlatform("installed").map((m) => (m.id === "whisper-large-v3-turbo" ? { ...m, accelerator: "metal", status: "downloading", downloaded_bytes: 234_000_000, total_bytes: 585_000_000 } : m.id === "whisper-small" ? { ...m, accelerator: "metal" } : m)), model("apple-speech", "Apple Speech", 0, "installed", { accelerator: "neural-engine" })]),
  },
  {
    name: "hlab-vm",
    state: "draining",
    connected: true,
    created_at: iso(60 * 86400e3),
    last_seen_at: iso(2e3),
    bots: [],
    archived_bots: [],
    live_runs: 0,
    live_bot_runs: 0,
    services: [],
    tunnels: 0,
    keys: 1,
    build: build("0.19.4 (5437bf3602b8)"),
    protocol: 6,
    os: "linux",
    arch: "amd64",
    labels: ["gpu", "lan"],
    pubkey: null,
    reconnect_epoch: 0,
    stop_services: false,
    stt: sttOf(null, crossPlatform()),
  },
  {
    name: "old-box",
    state: "active",
    connected: false,
    created_at: iso(90 * 86400e3),
    last_seen_at: iso(2 * 3600e3),
    bots: [],
    archived_bots: [],
    live_runs: 1,
    live_bot_runs: 0,
    services: [],
    tunnels: 0,
    keys: 0,
    build: build("0.18.0 (1f770c3a0000)"),
    protocol: 4,
    os: "linux",
    arch: "amd64",
    labels: ["legacy"],
    pubkey: "1f77AaBbCcDdEeFf0c3a",
    reconnect_epoch: 7,
    stop_services: false,
    stt: sttOf(null, [], false),
  },
];

const HARNESSES = [
  { harness: "claude-code", display: "Claude Code" },
  { harness: "codex", display: "Codex" },
];
const claudeLogins = [{ method: "token", label: "setup-token token" }];
const codexLogins = [{ method: "api_key", label: "API key" }];
const rt = (name: string, harness: string, state = "ok") => ({
  name,
  harness,
  state,
  healthy: state === "ok",
  in_use: 0,
  logins: harness === "codex" ? codexLogins : claudeLogins,
});
/** Each node's runtimes (`GET /api/runtimes?node=`). */
export const runtimesOf: Record<string, ReturnType<typeof rt>[]> = {
  cloud: [rt("claude-1", "claude-code"), rt("codex-1", "codex")],
  "macbook-pro": [rt("claude-1", "claude-code"), rt("codex-1", "codex")],
  "hlab-vm": [rt("claude-1", "claude-code"), rt("codex-1", "codex", "needs_login")],
  "old-box": [rt("claude-1", "claude-code")],
};

export const rules = [
  { id: 1, match: { bot: "ops-bot", workload: "review" }, use: [{ harness: "claude-code", model: "opus", effort: "high" }], priority: 10, created_at: iso(5e6) },
  { id: 2, match: { repo: "axe", label: "desktop" }, use: [{ harness: "codex", model: "gpt-5", effort: "medium" }], priority: 20, created_at: iso(5e6) },
  { id: 3, match: { bot: "watch-bot" }, use: [{ harness: "codex" }], priority: 30, created_at: iso(5e6) },
  { id: 4, match: {}, use: [{ harness: "claude-code", model: "sonnet", effort: "medium" }], priority: 99, created_at: iso(5e6) },
];

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE",
  "Access-Control-Allow-Headers": "Content-Type",
};
const reply = (route: Route, json: unknown, status = 200) => route.fulfill({ status, json, headers: cors });

/** Bots on two nodes: ops-bot on cloud, watch-bot on macbook-pro. */
export const placedBots = botList.map((b) => ({ ...b, node: b.name === "ops-bot" ? "node:cloud" : "node:macbook-pro" }));

/**
 * The desk and bots fixtures plus the fleet: nodes, their runtimes, rules
 * and node metrics, and every write the Nodes view sends (recorded).
 */
export async function mockFleet(page: Page) {
  const writes: { method: string; path: string; body: unknown }[] = [];
  await mockBots(page);
  const nodes = fleet.map((n) => ({ ...n }));
  const placed = placedBots.map((b) => ({ ...b }));
  await page.route(/^http:\/\/axe\.test\/api\/setup(\?.*)?$/, (route) =>
    reply(route, {
      steps: [
        { id: "node", state: "done", detail: "cloud, macbook-pro, hlab-vm" },
        { id: "bot", state: "done", detail: "ops-bot, watch-bot" },
        { id: "runtime", state: "attention", detail: "codex-1 needs login" },
        { id: "channel", state: "todo", detail: "optional" },
      ],
      dismissed: ["start_panel"],
    }),
  );
  await page.route("http://axe.test/api/version", (route) =>
    reply(route, { ...serverVersion, version: "0.19.4 (5437bf3602b8)", protocol: 6, min_protocol: 5, capabilities: [] }),
  );
  await page.route(/^http:\/\/axe\.test\/api\/bots(\?.*)?$/, (route) => reply(route, placed));
  await page.route(/^http:\/\/axe\.test\/api\/bots\/[^/?]+(\?.*)?$/, async (route) => {
    const req = route.request();
    const name = decodeURIComponent(new URL(req.url()).pathname.split("/")[3]);
    if (req.method() === "OPTIONS") return reply(route, {});
    const b = placed.find((x) => x.name === name)!;
    if (req.method() === "PATCH") {
      const body = req.postDataJSON();
      writes.push({ method: "PATCH", path: `/api/bots/${name}`, body });
      b.node = `node:${String(body.node).replace(/^node:/, "")}`;
    }
    return reply(route, { ...botDetail, ...b, id: name === "ops-bot" ? 1 : 2 });
  });
  await page.route(/^http:\/\/axe\.test\/api\/rules(\?.*)?$/, (route) => reply(route, rules));
  await page.route(/^http:\/\/axe\.test\/api\/node\/metrics/, (route) => {
    const url = new URL(route.request().url());
    const series = nodeSeries(url.searchParams.get("range") || "1h", Math.floor(Date.now() / 1000));
    return reply(route, { ...series, node: url.searchParams.get("node") || "cloud" });
  });
  await page.route(/^http:\/\/axe\.test\/api\/runtimes(\/[^?]*)?(\?.*)?$/, async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (req.method() === "OPTIONS") return reply(route, {});
    const node = url.searchParams.get("node") || "cloud";
    if (req.method() !== "GET") {
      writes.push({ method: req.method(), path: url.pathname + url.search, body: req.postDataJSON() });
      if (url.pathname.endsWith("/login"))
        return reply(route, {
          runtime: url.pathname.split("/")[3],
          text: "",
          via: "web",
          form: { form: "0f1e2d3c4b5a69788796a5b4c3d2e1f0", link: "https://popodidi.github.io/axe/form/#x", purpose: "login" },
          device: null,
        });
      return reply(route, { runtime: "codex-2" }, 201);
    }
    return reply(route, {
      managed: true,
      stale: false,
      report_age_seconds: 2,
      runtimes: runtimesOf[node] ?? [],
      not_installed: [],
      harnesses: HARNESSES,
      key: { fingerprint: "SHA256:ab12cd34" },
    });
  });
  await page.route("http://axe.test/api/tokens/pairing", async (route) => {
    const req = route.request();
    if (req.method() === "OPTIONS") return reply(route, {});
    writes.push({ method: req.method(), path: "/api/tokens/pairing", body: req.postData() ? req.postDataJSON() : {} });
    return reply(
      route,
      {
        id: 41,
        code: "axe_p_TESTCODE",
        expires_at: new Date(Date.now() + 600e3).toISOString(),
        server: "http://axe.test",
        link: "axe-desktop://connect?server=http%3A%2F%2Faxe.test&pair=axe_p_TESTCODE",
      },
      201,
    );
  });
  await page.route(/^http:\/\/axe\.test\/api\/nodes(\/.*)?(\?.*)?$/, async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname;
    if (req.method() === "OPTIONS") return reply(route, {});
    if (req.method() === "GET" && path === "/api/nodes") return reply(route, nodes);
    const [, , , name, action, sub] = path.split("/");
    const n0 = nodes.find((x) => x.name === name);
    if (action === "stt" && n0) {
      // The scoped speech-model write (`/api/nodes/<name>/stt*`).
      const body = req.postData() ? req.postDataJSON() : {};
      writes.push({ method: req.method(), path, body });
      const s = n0.stt;
      const set = (id: string, status: string) => {
        const m = s.models.find((x) => x.id === id);
        if (m) Object.assign(m, { status }, status === "downloading" ? { downloaded_bytes: 0, total_bytes: m.size_bytes } : {});
      };
      if (req.method() === "PATCH") {
        s.configured = body.model;
        s.active = body.model ?? s.default;
        if (body.model && s.models.find((x) => x.id === body.model)?.status !== "installed") set(body.model, "downloading");
      } else if (sub === "install") set(body.model, "downloading");
      else if (sub === "cancel") set(body.model, "not_installed");
      else if (req.method() === "DELETE") {
        if (sub === s.active) return reply(route, { error: `${sub} is the active model` }, 409);
        set(decodeURIComponent(sub), "not_installed");
      }
      return reply(route, { ...n0 });
    }
    if (req.method() === "GET" && action === "logs") {
      if (name === "old-box") return reply(route, { error: "node old-box is not connected" }, 503);
      return reply(route, {
        node: name,
        lines: [
          `11:18:02 INFO  ws connected epoch=42 node=${name}`,
          "11:18:10 INFO  claimed bot_run id=9914 bot=ops-bot",
          "11:20:44 INFO  heartbeat ok active_runs=1 draining=false",
        ],
      });
    }
    if (req.method() === "GET") return reply(route, nodes.find((n) => n.name === name));
    const body = req.postData() ? req.postDataJSON() : {};
    writes.push({ method: req.method(), path, body });
    const n = nodes.find((x) => x.name === name);
    if (name === "join-codes")
      return reply(
        route,
        {
          code: "jn_4k8m2p9x",
          expires_at: new Date(Date.now() + 600e3).toISOString(),
          name: body.name ?? null,
          server: "http://axe.test",
          command: "axe node join http://axe.test jn_4k8m2p9x",
        },
        201,
      );
    if (action === "drain" && n) n.state = "draining";
    if (action === "undrain" && n) n.state = "active";
    if (action === "rotate-key")
      return reply(route, { node: name, token: 9, secret: "axe_nk_SYNTHETIC_secret_value", old_tokens: [3], grace_seconds: 3600, server: "http://axe.test" }, 201);
    if (req.method() === "DELETE") {
      if (n?.bots.length && !body.force)
        return reply(route, { error: `node ${name} still has bots: ${n.bots.join(", ")}` }, 409);
      nodes.splice(nodes.indexOf(n!), 1);
      return reply(route, { revoked_keys: [], closed_tunnels: 0, paused_bots: [], reconciled: false });
    }
    return reply(route, n);
  });
  return writes;
}
