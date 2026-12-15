import { createServer, type Server, type ServerResponse } from "node:http";
import type { BrowserContext, Page, Route } from "@playwright/test";
import { faultResponse, type Fault } from "@axe-os/ui/testing";
import { bot as fixtureBot, bots as fixtureBots, mockBots } from "./bots-fixture";
import { taskListAnswer, tasks as fixtureTasks } from "./fixtures";

// The mocked axe server behind the portal MBT (portal.mbt.spec.ts): the
// reads the Tasks, Bots, Access and Settings views make, the five existing
// portal writes the model drives (mint and revoke an API key, remove a
// runtime, reset the owner, archive and unarchive a bot), each answering
// with the fault the generated sequence chose, and the change stream
// (`/api/stream`) as a real SSE connection the test can feed, drop, garble
// or take down. Synthetic data only.

/** Faults of the change stream, as dimensions of the generated sequence. */
export const SSE_FAULTS = ["sse_ok", "sse_dropped", "sse_malformed", "sse_out_of_order"] as const;
export type SseFault = (typeof SSE_FAULTS)[number];

/** A late reply arrives after this long (the dialog is busy meanwhile). */
export const LATE_MS = 1500;
/** A timed-out write hangs this long, then the connection fails. */
export const HANG_MS = 700;

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, PATCH, PUT",
  "Access-Control-Allow-Headers": "Content-Type",
};

const token = (id: number, label: string) => ({
  id,
  principal: "owner",
  kind: "api_key",
  label,
  role_override: null,
  run_id: null,
  context_id: null,
  expires_at: null,
  last_used_at: "2026-12-12T08:00:00Z",
  revoked_at: null,
  created_at: "2026-12-10T09:00:00Z",
});
const runtime = (name: string, harness: string) => ({
  name,
  harness,
  state: "ok",
  healthy: true,
  in_use: 0,
  logins: [{ method: "api_key", label: "API key" }],
  login_providers: [],
});
const HARNESSES = [
  { harness: "claude-code", display: "Claude" },
  { harness: "codex", display: "Codex" },
];
export const RUNTIMES = ["claude-1", "codex-1"];
export const TOKENS: [number, string][] = [
  [3, "co-located node"],
  [4, "laptop"],
  [5, "grafana writer with a long label"],
];
/** The task whose title the server changes (`server_change`). */
export const LIVE_TASK = 3;
export const titleAt = (rev: number) => `${fixtureTasks[2].title} r${rev}`;

/** Where a sequence starts: a generated dimension, so empty states are reached too. */
export type Start = { tokens: number; runtimes: number; owner: boolean; archived: boolean };

/** The server's state: what a fresh read returns. */
export class MockServer {
  tokens: { id: number; label: string }[] = [];
  nextToken = 10;
  runtimes: string[] = [];
  owner = true;
  archived = false;
  rev = 0;
  seq = 0;
  /** The fault the next write answers with. */
  nextFault: Fault = "ok";
  writes: string[] = [];
  up = true;
  private clients = new Set<ServerResponse>();
  private http: Server | null = null;
  port = 0;

  /** A fresh server for one sequence, starting from `start`. */
  reset(start: Start) {
    this.tokens = TOKENS.slice(0, start.tokens).map(([id, label]) => ({ id, label }));
    this.nextToken = 10;
    this.runtimes = RUNTIMES.slice(0, start.runtimes);
    this.owner = start.owner;
    this.archived = start.archived;
    this.rev = 0;
    this.seq = 0;
    this.nextFault = "ok";
    this.writes = [];
    this.up = true;
    this.dropClients();
  }

  /** The SSE endpoint: a long-lived stream the test writes changes to. */
  async start() {
    this.http = createServer((req, res) => {
      if (!this.up) {
        // A proxy in front of a restarting server: an HTTP error, not a
        // network error (EventSource does not retry those by itself).
        res.writeHead(503, { "Access-Control-Allow-Origin": "*" });
        res.end("unavailable");
        return;
      }
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        "Access-Control-Allow-Origin": "*",
      });
      res.write("retry: 250\n\n");
      this.clients.add(res);
      req.on("close", () => this.clients.delete(res));
    });
    await new Promise<void>((r) => this.http!.listen(0, "127.0.0.1", () => r()));
    this.port = (this.http.address() as { port: number }).port;
  }
  async stop() {
    this.dropClients();
    await new Promise<void>((r) => (this.http ? this.http.close(() => r()) : r()));
  }
  get connected() {
    return this.clients.size;
  }
  dropClients() {
    for (const c of this.clients) c.destroy();
    this.clients.clear();
  }
  private send(text: string) {
    for (const c of this.clients) c.write(text);
  }
  /** A change event, as the server sends after every write. */
  change() {
    this.send(`event: change\ndata: {"seq":${++this.seq}}\n\n`);
  }
  /** Delivers a server change with an SSE fault: whether the UI is told. */
  deliver(fault: SseFault): boolean {
    if (!this.up) return false;
    switch (fault) {
      case "sse_ok":
        this.change();
        return true;
      case "sse_dropped":
        return false;
      case "sse_malformed":
        // Garbage before a change whose data is not JSON: the portal reads
        // only the event name.
        this.send(`: junk\nnot a field\n\nevent: change\ndata: {"seq":\n\n`);
        return true;
      case "sse_out_of_order": {
        const a = ++this.seq;
        const b = ++this.seq;
        this.send(`event: change\ndata: {"seq":${b}}\n\nevent: change\ndata: {"seq":${a}}\n\n`);
        return true;
      }
    }
  }

  tasks() {
    return fixtureTasks.map((t) => (t.id === LIVE_TASK ? { ...t, title: titleAt(this.rev) } : t));
  }

  /**
   * Answers a write with `nextFault`; `commit` applies it on the server and
   * returns the success body. Malformed and failed replies commit nothing.
   */
  async write(route: Route, what: string, commit: () => unknown) {
    const fault = this.nextFault;
    this.nextFault = "ok";
    this.writes.push(`${what} ${fault}`);
    if (fault === "late") await new Promise((r) => setTimeout(r, LATE_MS));
    const reply = faultResponse(fault);
    if (reply === "hang") {
      await new Promise((r) => setTimeout(r, HANG_MS));
      return route.abort("timedout").catch(() => {});
    }
    if (reply.status === 200 && fault !== "malformed") {
      const body = commit();
      this.change();
      return route.fulfill({ status: 200, json: body, headers: cors }).catch(() => {});
    }
    return route
      .fulfill({ status: reply.status, body: reply.body, headers: { ...cors, "Content-Type": "application/json" } })
      .catch(() => {});
  }
}

/** Mounts the mocked server on a page of `context`. */
export async function mount(context: BrowserContext, srv: MockServer): Promise<Page> {
  const page = await context.newPage();
  await mockBots(page);
  const reply = (route: Route, json: unknown, status = 200) => route.fulfill({ status, json, headers: cors });
  const preflight = (route: Route) => route.fulfill({ status: 204, headers: cors });

  // Tasks: the list and the live task follow the server's revision.
  await page.route(/^http:\/\/axe\.test\/api\/tasks(\/\d+)?(\?.*)?$/, (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    if (path === "/api/tasks") return reply(route, taskListAnswer(url, srv.tasks()));
    const id = Number(path.split("/").pop());
    return reply(route, srv.tasks().find((t) => t.id === id));
  });

  // Bots: ops-bot's archived flag, and archive / unarchive.
  const list = () =>
    fixtureBots.map((b) => {
      const archived = b.name === "ops-bot" && srv.archived;
      return { ...b, telegram: null, archived, archived_at: archived ? "2026-12-09T02:00:00Z" : null };
    });
  await page.route(/^http:\/\/axe\.test\/api\/bots(\/[^?]*)?(\?.*)?$/, async (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    if (req.method() === "OPTIONS") return preflight(route);
    if (path === "/api/bots" && req.method() === "GET") return reply(route, list());
    const act = path.match(/^\/api\/bots\/ops-bot\/(archive|unarchive)$/);
    if (act && req.method() === "POST")
      return srv.write(route, act[1], () => {
        srv.archived = act[1] === "archive";
        return srv.archived
          ? { bot: "ops-bot", state: "active", live_run: 31, wakes: 2, schedules: ["digest"], services: [], telegram: "active" }
          : { bot: "ops-bot", state: "active", wakes: 0, schedules: ["digest"], services: [], telegram: "active" };
      });
    if (path.endsWith("/channels")) return reply(route, { channels: [] });
    if (path === "/api/bots/ops-bot" && req.method() === "GET")
      return reply(route, {
        ...fixtureBot,
        archived: srv.archived,
        archived_at: srv.archived ? "2026-12-09T02:00:00Z" : null,
      });
    return route.fallback();
  });

  // Access: API keys (mint, revoke) and the read-only permission views.
  await page.route(/^http:\/\/axe\.test\/api\/iam\//, (route) => reply(route, { bindings: [] }));
  await page.route(/^http:\/\/axe\.test\/api\/tokens(\/\d+)?(\?.*)?$/, (route) => {
    const req = route.request();
    if (req.method() === "OPTIONS") return preflight(route);
    if (req.method() === "POST") {
      const label = (JSON.parse(req.postData() || "{}") as { label?: string }).label || "unnamed";
      return srv.write(route, "mint", () => {
        const id = srv.nextToken++;
        srv.tokens.push({ id, label });
        return { token: token(id, label), secret: `axe_k_${id}_${"x".repeat(24)}` };
      });
    }
    if (req.method() === "DELETE") {
      const id = Number(new URL(req.url()).pathname.split("/").pop());
      return srv.write(route, `revoke ${id}`, () => {
        srv.tokens = srv.tokens.filter((t) => t.id !== id);
        return {};
      });
    }
    return reply(route, { tokens: srv.tokens.map((t) => token(t.id, t.label)), current: null, access: [] });
  });

  // Settings: runtimes (remove) and the owner (reset).
  await page.route(/^http:\/\/axe\.test\/api\/(runtimes|owner|setup)(\/.*)?$/, (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    if (req.method() === "OPTIONS") return preflight(route);
    if (path === "/api/runtimes")
      return reply(route, {
        managed: true,
        stale: false,
        report_age_seconds: 3,
        runtimes: srv.runtimes.map((n) => runtime(n, n.startsWith("codex") ? "codex" : "claude-code")),
        not_installed: [],
        harnesses: HARNESSES,
        key: { fingerprint: "SHA256:ab12cd34" },
      });
    const rm = path.match(/^\/api\/runtimes\/([^/]+)$/);
    if (rm && req.method() === "DELETE")
      return srv.write(route, `remove ${rm[1]}`, () => {
        srv.runtimes = srv.runtimes.filter((n) => n !== rm[1]);
        return { note: "" };
      });
    if (path === "/api/owner/identities")
      return reply(route, {
        identities: srv.owner
          ? [{ kind: "telegram", external_user_id: "100200300", display: "Owner", verified_at: "2026-12-01T09:00:00Z" }]
          : [],
      });
    if (path === "/api/owner/identities/telegram" && req.method() === "DELETE")
      return srv.write(route, "reset", () => {
        srv.owner = false;
        return {};
      });
    if (path === "/api/setup") return reply(route, { steps: [], dismissed: ["start_panel"] });
    return route.fallback();
  });

  // The change stream: a real SSE connection to the test's server.
  await page.route("http://axe.test/api/stream", (route) =>
    route.continue({ url: `http://127.0.0.1:${srv.port}/stream` }),
  );
  return page;
}
