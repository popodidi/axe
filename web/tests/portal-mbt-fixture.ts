import type { BrowserContext, Page } from "@playwright/test";
import {
  EventStreamMock,
  HttpMock,
  Reply,
  Scheduler,
  type HttpFault,
  type MockRequest,
  type StreamFault,
} from "@axe-os/ui/testing";
import { bot as fixtureBot, bots as fixtureBots, mockBots } from "./bots-fixture";
import { taskListAnswer, tasks as fixtureTasks } from "./fixtures";

// The mocked axe server behind the portal MBT (portal.mbt.spec.ts), on the
// shared transport mocks (@axe-os/ui/testing): the reads the Tasks, Bots,
// Access and Settings views make and the five existing portal writes the
// model drives (mint and revoke an API key, remove a runtime, reset the
// owner, archive and unarchive a bot) through `HttpMock`, each answering
// with the fault and latency the generated sequence chose, and the change
// stream (`/api/stream`) through `EventStreamMock`, which the test feeds,
// drops, garbles or takes down. The page's clock is paused: a `Scheduler`
// moves it and the held replies on together. Synthetic data only.

/** Faults of the change stream the model drives directly (down/up are steps). */
export const SSE_FAULTS = ["delivered", "dropped", "malformed", "out_of_order"] as const satisfies readonly StreamFault[];
export type SseFault = (typeof SSE_FAULTS)[number];

/** A late reply arrives this long (virtual ms) after the write (the dialog is busy meanwhile). */
export const LATE_MS = 1500;
/** The page's clock at load (the Scheduler's 0). */
export const T0 = Date.parse("2026-12-12T09:00:00Z");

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
  /** The HTTP boundary: a write that fails, is malformed or times out changes nothing. */
  readonly http = new HttpMock({ commits: (f) => f === "ok" });
  readonly sse = new EventStreamMock();
  /** The page's clock and the held replies (set by `mount`). */
  sched: Scheduler | null = null;

  /** A fresh server for one sequence, starting from `start`. */
  async reset(start: Start) {
    this.tokens = TOKENS.slice(0, start.tokens).map(([id, label]) => ({ id, label }));
    this.nextToken = 10;
    this.runtimes = RUNTIMES.slice(0, start.runtimes);
    this.owner = start.owner;
    this.archived = start.archived;
    this.rev = 0;
    this.seq = 0;
    await this.http.reset();
    this.sse.reset();
  }

  start() {
    return this.sse.start();
  }
  stop() {
    return this.sse.stop();
  }
  get up() {
    return this.sse.isUp;
  }

  /** The next write answers with `fault`, `late` ones after LATE_MS. */
  planWrite(fault: HttpFault, late = false) {
    this.http.plan({ method: /^(POST|PUT|PATCH|DELETE)$/ }, { fault, latency: late ? LATE_MS : 0 });
  }
  /** Writes answered so far: `<METHOD> <path> <fault>`. */
  get writes() {
    return this.http.log.filter((l) => !/ (GET|OPTIONS) /.test(l));
  }

  /** A change event, as the server sends after every write. */
  change() {
    this.sse.send({ event: "change", data: `{"seq":${++this.seq}}` });
  }
  /** Delivers a server change with a stream fault: whether the UI is told. */
  deliver(fault: SseFault): boolean {
    const a = ++this.seq;
    const b = ++this.seq;
    return this.sse.deliver(fault, [
      { event: "change", data: `{"seq":${a}}` },
      { event: "change", data: `{"seq":${b}}` },
    ]);
  }

  tasks() {
    return fixtureTasks.map((t) => (t.id === LIVE_TASK ? { ...t, title: titleAt(this.rev) } : t));
  }

  /** A committed write: the change event follows its reply's commit. */
  private commit<T>(apply: () => T) {
    const out = apply();
    this.change();
    return out;
  }

  /** Every route the views read and write, on `http`. */
  serve() {
    const list = () =>
      fixtureBots.map((b) => {
        const archived = b.name === "ops-bot" && this.archived;
        return { ...b, telegram: null, archived, archived_at: archived ? "2026-12-09T02:00:00Z" : null };
      });
    this.http
      .on("GET", "/api/tasks", (r) => taskListAnswer(r.url, this.tasks()))
      .on("GET", /^\/api\/tasks\/\d+$/, (r) => this.tasks().find((t) => t.id === Number(r.path.split("/").pop())))
      // Bots: ops-bot's archived flag, and archive / unarchive.
      .on("GET", "/api/bots", () => list())
      .on("GET", /^\/api\/bots\/[^/]+\/channels$/, () => ({ channels: [] }))
      .on("GET", "/api/bots/ops-bot", () => ({
        ...fixtureBot,
        archived: this.archived,
        archived_at: this.archived ? "2026-12-09T02:00:00Z" : null,
      }))
      .on("POST", /^\/api\/bots\/ops-bot\/(archive|unarchive)$/, (r) =>
        this.commit(() => {
          this.archived = r.path.endsWith("/archive");
          return this.archived
            ? { bot: "ops-bot", state: "active", live_run: 31, wakes: 2, schedules: ["digest"], services: [], telegram: "active" }
            : { bot: "ops-bot", state: "active", wakes: 0, schedules: ["digest"], services: [], telegram: "active" };
        }),
      )
      // Access: API keys (mint, revoke) and the read-only permission views.
      .on("GET", /^\/api\/iam\//, () => ({ bindings: [] }))
      .on("GET", "/api/tokens", () => ({ tokens: this.tokens.map((t) => token(t.id, t.label)), current: null, access: [] }))
      .on("POST", "/api/tokens", (r: MockRequest) =>
        this.commit(() => {
          const label = (r.body as { label?: string } | null)?.label || "unnamed";
          const id = this.nextToken++;
          this.tokens.push({ id, label });
          return { token: token(id, label), secret: `axe_k_${id}_${"x".repeat(24)}` };
        }),
      )
      .on("DELETE", /^\/api\/tokens\/\d+$/, (r) =>
        this.commit(() => {
          const id = Number(r.path.split("/").pop());
          this.tokens = this.tokens.filter((t) => t.id !== id);
          return {};
        }),
      )
      // Settings: runtimes (remove) and the owner (reset).
      .on("GET", "/api/runtimes", () => ({
        managed: true,
        stale: false,
        report_age_seconds: 3,
        runtimes: this.runtimes.map((n) => runtime(n, n.startsWith("codex") ? "codex" : "claude-code")),
        not_installed: [],
        harnesses: HARNESSES,
        key: { fingerprint: "SHA256:ab12cd34" },
      }))
      .on("DELETE", /^\/api\/runtimes\/[^/]+$/, (r) =>
        this.commit(() => {
          const name = decodeURIComponent(r.path.split("/").pop()!);
          if (!this.runtimes.includes(name)) return new Reply(404, { error: `no runtime ${name}` });
          this.runtimes = this.runtimes.filter((n) => n !== name);
          return { note: "" };
        }),
      )
      .on("GET", "/api/owner/identities", () => ({
        identities: this.owner
          ? [{ kind: "telegram", external_user_id: "100200300", display: "Owner", verified_at: "2026-12-01T09:00:00Z" }]
          : [],
      }))
      .on("DELETE", "/api/owner/identities/telegram", () =>
        this.commit(() => {
          this.owner = false;
          return {};
        }),
      )
      .on("GET", "/api/setup", () => ({ steps: [], dismissed: ["start_panel"] }));
  }
}

/**
 * Mounts the mocked server on a new page of `context`, its clock installed
 * and paused at T0: page timers run only when `srv.sched` advances.
 */
export async function mount(context: BrowserContext, srv: MockServer): Promise<Page> {
  const page = await context.newPage();
  await page.clock.install({ time: T0 - 1000 });
  await page.clock.pauseAt(T0);
  // Base UI waits a frame before it unmounts a closed dialog; with the
  // clock paused no frame comes. Its test switch skips the wait (motion has
  // its own real-clock suite: packages/ui/tests/overlays.mbt.spec.ts).
  await page.addInitScript(() => {
    (globalThis as { BASE_UI_ANIMATIONS_DISABLED?: boolean }).BASE_UI_ANIMATIONS_DISABLED = true;
  });
  await mockBots(page);
  // Paths the mock does not serve fall back to the bots fixture.
  await srv.http.install(page, /^http:\/\/axe\.test\/api\/(tasks|bots|iam\/|tokens|runtimes|owner|setup)/);
  await srv.sse.install(page, "http://axe.test/api/stream");
  srv.sched = new Scheduler(page.clock, [srv.http], () => settlePage(page));
  return page;
}

/** Lets the page take what it was sent: a few of its own macrotasks (its timers stay paused). */
export const settlePage = (page: Page) =>
  page
    .evaluate(
      () =>
        new Promise<void>((done) => {
          const ch = new MessageChannel();
          let n = 0;
          ch.port1.onmessage = () => (++n >= 5 ? done() : ch.port2.postMessage(0));
          ch.port2.postMessage(0);
        }),
    )
    .catch(() => {});
