import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, resolve } from "node:path";

const VIEWS = new Set([
  "tasks",
  "nodes",
  "routines",
  "services",
  "tunnels",
  "bots",
  "goals",
  "store",
  "stats",
  "access",
  "settings",
  "runtimes",
  "cost",
  "attention",
  "node",
]);

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
};

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeRichSpec(id, label) {
  return [
    `## Outcome`,
    ``,
    `Synthetic profiling task #${id} for **${label}** with structured Markdown, code blocks, and tables.`,
    ``,
    `### Plan`,
    `1. Exercise real-clock navigation and filter updates under synthetic SSE load.`,
    `2. Verify slide-pane mount/unmount behavior across repeated cycles.`,
    `3. Record bounded observations without altering application behavior.`,
    ``,
    `\`\`\`ts`,
    `export function syntheticTask${id}(input: number[]): number {`,
    `  return input.reduce((acc, item) => acc + item * 2, 0);`,
    `}`,
    `\`\`\``,
    ``,
    `| Metric | Value | Notes |`,
    `| --- | ---: | --- |`,
    `| Task ID | ${id} | synthetic fixture |`,
    `| Label | ${label} | seeded |`,
  ].join("\n");
}

export function buildSyntheticFixture(seed = 42, scale = { tasks: 240, bots: 16, docs: 60 }) {
  const rand = mulberry32(seed);
  const labels = ["core", "ui", "desktop", "infra", "docs", "qa", "ops", "sync"];
  const states = ["pending", "in_progress", "escalated", "blocked", "waiting", "done"];
  const baseMs = Date.UTC(2026, 11, 1, 0, 0, 0);
  const iso = (minOffset) => new Date(baseMs + minOffset * 60_000).toISOString();

  const tasks = [];
  for (let i = 1; i <= scale.tasks; i++) {
    const state = states[Math.floor(rand() * states.length)];
    const label = labels[i % labels.length];
    const owner = `bot:agent-${(i % scale.bots) + 1}`;
    tasks.push({
      id: i,
      title: `[${label}] Synthetic profiling workload task #${i} (${state})`,
      labels: [label, i % 4 === 0 ? "priority" : "routine"],
      state,
      not_before: state === "waiting" ? new Date(Date.UTC(2027, 0, 1, 0, i)).toISOString() : null,
      owner,
      detail: makeRichSpec(i, label),
      created_at: iso(i * 3),
      updated_at: iso(i * 3 + 15),
      runs: 1 + (i % 5),
      agent: i % 2 === 0 ? "claude-1" : "codex-1",
    });
  }

  const bots = [];
  for (let i = 1; i <= scale.bots; i++) {
    const name = `agent-${i}`;
    bots.push({
      name,
      role: i === 1 ? "chief-of-staff" : "worker",
      state: i % 5 === 0 ? "paused" : "active",
      archived: false,
      archived_at: null,
      agent: i % 2 === 0 ? "claude-1" : "codex-1",
      labels: [labels[i % labels.length]],
      telegram: null,
      created_at: iso(i),
      updated_at: iso(i + 20),
    });
  }

  const docs = [];
  for (let i = 1; i <= scale.docs; i++) {
    const folder = labels[i % labels.length];
    docs.push({
      path: `${folder}/doc-${String(i).padStart(3, "0")}.md`,
      title: `Synthetic Document #${i} (${folder})`,
      description: `Synthetic store document for offline profiling (${folder}).`,
      version: `v${i}a9f0c2`,
      updated_at: iso(i * 5),
      size: 2048 + (i % 7) * 512,
      attachments: [],
    });
  }

  const runs = tasks.slice(0, 40).map((t, idx) => ({
    id: 1000 + idx,
    task_id: t.id,
    agent: t.agent,
    mode: "dispatch",
    started_at: iso(idx * 10),
    ended_at: idx < 3 ? null : iso(idx * 10 + 4),
    exit_code: idx < 3 ? null : 0,
    current_activity: idx < 3 ? "running synthetic workload" : "completed",
    last_activity_at: iso(idx * 10 + 4),
    log_path: `/tmp/synthetic-run-${idx}.log`,
    session_id: `00000000-0000-4000-8000-${String(idx).padStart(12, "0")}`,
  }));

  const tokens = Array.from({ length: 12 }, (_, idx) => ({
    id: idx + 1,
    principal: "owner",
    kind: "api_key",
    label: `synthetic-key-${idx + 1}`,
    role_override: null,
    run_id: null,
    context_id: null,
    expires_at: null,
    last_used_at: iso(idx * 15),
    revoked_at: null,
    created_at: iso(idx),
  }));

  return { tasks, bots, docs, runs, tokens };
}

/**
 * Start a real loopback HTTP + SSE server for the built `web/out` static export
 * with synthetic API responses and real-time SSE event emission.
 */
export async function startMockPortalServer({ staticDir, seed = 42, scale }) {
  const root = resolve(staticDir);
  const fixture = buildSyntheticFixture(seed, scale);
  const sseClients = new Set();
  let seq = 0;
  let rev = 0;
  const emittedEvents = [];

  function broadcastChange(reason = "tick") {
    seq += 1;
    rev += 1;
    const target = fixture.tasks[rev % Math.min(20, fixture.tasks.length)];
    if (target) {
      target.updated_at = new Date().toISOString();
      target.title = target.title.replace(/ \(rev \d+\)$/, "") + ` (rev ${rev})`;
    }
    const payload = `event: change\ndata: {"seq":${seq}}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(payload);
      } catch {
        sseClients.delete(res);
      }
    }
    emittedEvents.push({
      ts_ms: Number(process.hrtime.bigint()) / 1e6,
      seq,
      reason,
      clients: sseClients.size,
    });
  }

  function countsOf(list) {
    const c = { pending: 0, in_progress: 0, escalated: 0, blocked: 0, waiting: 0, done: 0 };
    for (const t of list) {
      if (t.state in c) c[t.state] += 1;
    }
    return c;
  }

  function handleApi(req, res, url) {
    const p = url.pathname;
    if (p === "/api/stream") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      res.write(`: connected\n\n`);
      sseClients.add(res);
      req.on("close", () => sseClients.delete(res));
      return true;
    }

    let body = null;
    if (p === "/api/version") {
      body = { commit: "synthetic-local", version: "0.13.0-perf" };
    } else if (p === "/api/overview") {
      const opsQueue = fixture.tasks
        .filter((t) => t.state === "escalated" || t.state === "blocked")
        .slice(0, 25)
        .map((t) => ({
          ...t,
          kind: "hold",
          actionable: true,
          blocked_by: "agent",
          blocked_at: t.updated_at,
          blocker: "synthetic hold for profiling",
        }));
      body = { counts: countsOf(fixture.tasks), ops_queue: opsQueue, running: 3 };
    } else if (p === "/api/tasks") {
      const q = (url.searchParams.get("q") || "").toLowerCase();
      const fields = url.searchParams.get("fields");
      let list = fixture.tasks;
      if (q) {
        list = list.filter((t) => t.title.toLowerCase().includes(q) || t.labels.some((l) => l.includes(q)));
      }
      if (fields === "id") {
        body = { tasks: list.map((t) => ({ id: t.id })), cursor: String(seq) };
      } else if (fields === "list") {
        body = {
          tasks: list.map(({ detail, ...rest }) => rest),
          cursor: String(seq),
        };
      } else {
        body = list;
      }
    } else if (/^\/api\/tasks\/\d+$/.test(p)) {
      const id = Number(p.split("/").pop());
      body = fixture.tasks.find((t) => t.id === id) ?? fixture.tasks[0];
    } else if (/^\/api\/tasks\/\d+\/events$/.test(p)) {
      const id = Number(p.split("/")[3]);
      body = Array.from({ length: 12 }, (_, idx) => ({
        id: idx + 1,
        task_id: id,
        at: new Date(Date.UTC(2026, 11, 1, 0, idx * 5)).toISOString(),
        actor: idx % 2 === 0 ? "bot:agent-1" : "owner",
        kind: idx === 0 ? "created" : "note",
        body: `Synthetic event #${idx + 1} for task ${id}: verified transition and recorded compact metrics.`,
        from_value: null,
        to_value: null,
      }));
    } else if (p === "/api/runs") {
      const tid = url.searchParams.get("task");
      body = tid ? fixture.runs.filter((r) => r.task_id === Number(tid)) : fixture.runs;
    } else if (p === "/api/bots") {
      body = fixture.bots;
    } else if (/^\/api\/bots\/[^/]+$/.test(p)) {
      const name = decodeURIComponent(p.split("/").pop());
      body = fixture.bots.find((b) => b.name === name) ?? fixture.bots[0];
    } else if (/^\/api\/bots\/[^/]+\/channels$/.test(p)) {
      body = { channels: [] };
    } else if (p === "/api/bot-runs") {
      body = [];
    } else if (p === "/api/admission") {
      body = { held: false, reason: null };
    } else if (p === "/api/goals" || p === "/api/routines" || p === "/api/services" || p === "/api/tunnels") {
      body = [];
    } else if (p === "/api/nodes") {
      body = [{ name: "local-node", status: "online", last_seen_at: new Date().toISOString() }];
    } else if (p === "/api/runtimes") {
      body = {
        managed: true,
        stale: false,
        report_age_seconds: 2,
        runtimes: [
          { name: "claude-1", harness: "claude-code", state: "ok", healthy: true, in_use: 0, logins: [], login_providers: [] },
          { name: "codex-1", harness: "codex", state: "ok", healthy: true, in_use: 0, logins: [], login_providers: [] },
        ],
        not_installed: [],
        harnesses: [
          { harness: "claude-code", display: "Claude" },
          { harness: "codex", display: "Codex" },
        ],
        key: { fingerprint: "SHA256:synthetic" },
      };
    } else if (p === "/api/tokens") {
      body = { tokens: fixture.tokens, current: null, access: [] };
    } else if (p.startsWith("/api/iam/")) {
      body = { bindings: [] };
    } else if (p === "/api/docs") {
      body = fixture.docs;
    } else if (p.startsWith("/api/docs/")) {
      body = {
        path: p.slice("/api/docs/".length),
        content: makeRichSpec(1, "doc"),
        version: "v1a9f0c2",
        comments: [],
      };
    } else if (p === "/api/stats/history") {
      body = { events: [], routines: [], runs: [] };
    } else if (p === "/api/stats/cost") {
      body = { series: [], totals: { usd: 0, runs: 0 } };
    } else if (p === "/api/stats/attention") {
      body = { series: [], heatmap: [] };
    } else if (p === "/api/node/metrics") {
      body = { points: [] };
    } else if (p === "/api/setup") {
      body = { complete: true, dismissed: ["start_panel"], steps: [] };
    } else if (p === "/api/owner") {
      body = { configured: true, identities: [] };
    } else {
      body = {};
    }

    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(body));
    return true;
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    if (url.pathname === "/healthz") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (url.pathname.startsWith("/api/")) {
      handleApi(req, res, url);
      return;
    }

    let decoded;
    try {
      decoded = decodeURIComponent(url.pathname === "/" ? "/index.html" : url.pathname);
    } catch {
      res.writeHead(400);
      res.end("Malformed URL");
      return;
    }
    const file = resolve(root, "." + decoded);
    if (!file.startsWith(root + "/") && file !== root) {
      res.writeHead(403);
      res.end();
      return;
    }
    try {
      const seg1 = decoded.split("/")[1];
      const isDoc = seg1 === "d";
      const data = await (isDoc ? readFile(resolve(root, "d.html")) : readFile(file))
        .catch((e) => (extname(file) ? Promise.reject(e) : readFile(file + ".html")))
        .catch((e) => (VIEWS.has(seg1) ? readFile(resolve(root, "index.html")) : Promise.reject(e)));
      const contentType = MIME[isDoc ? ".html" : extname(file) || ".html"] || "application/octet-stream";
      res.writeHead(200, { "Content-Type": contentType });
      res.end(req.method === "HEAD" ? undefined : data);
    } catch {
      res.writeHead(404);
      res.end("Not found");
    }
  });

  await new Promise((res, rej) => {
    server.listen(0, "127.0.0.1", () => res());
    server.on("error", rej);
  });
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  return {
    baseUrl,
    fixture,
    emittedEvents,
    broadcastChange,
    async close() {
      for (const res of sseClients) {
        try {
          res.end();
        } catch {
          // ignore
        }
      }
      sseClients.clear();
      await new Promise((res) => server.close(() => res()));
    },
  };
}
