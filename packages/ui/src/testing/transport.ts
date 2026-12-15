/**
 * The transport boundary of a UI under model-based test (axe-mbt.md: the
 * rendered UI is real, the server is mocked at HTTP, SSE and WebSocket):
 * deterministic mocks whose faults, latency and ordering are dimensions of
 * the generated sequence, driven on a virtual clock so no test sleeps.
 *
 * - `HttpMock`: answers requests routed to it (Playwright `page.route`, or
 *   anything with the same shape) from app-supplied handlers, with a fault
 *   per request (2xx, 4xx, 5xx, malformed, network failure, timeout) and a
 *   latency in virtual milliseconds. Replies are held until the virtual
 *   clock reaches them, or released out of order on demand, so a stale
 *   reply can land after a newer request's.
 * - `Scheduler`: one virtual clock for the page's timers (Playwright
 *   `page.clock`, paused) and the mocks' replies: `advance(ms)` fires every
 *   timer and reply due in order, settling the page after each reply.
 * - `EventStreamMock`: a real Server-Sent Events endpoint the test writes
 *   to, drops (the client reconnects), takes down with an HTTP error, or
 *   garbles; `WebSocketMock` does the same for WebSockets (Playwright
 *   `page.routeWebSocket`).
 * - `interleave`: merges per-source event lists in a seeded order that keeps
 *   each source's own order.
 *
 * No app models here: apps register their own routes and events.
 */
import { createServer, type Server, type ServerResponse } from "node:http";
import * as fc from "fast-check";

// --- HTTP -----------------------------------------------------------------

/** How a mocked HTTP request is answered. */
export const HTTP_FAULTS = [
  "ok",
  "bad_request",
  "forbidden",
  "not_found",
  "conflict",
  "unprocessable",
  "server_error",
  "bad_gateway",
  "unavailable",
  "malformed",
  "network",
  "timeout",
] as const;
export type HttpFault = (typeof HTTP_FAULTS)[number];

/** Each fault's status (null: no HTTP reply at all). */
export const HTTP_STATUS: Record<HttpFault, number | null> = {
  ok: 200,
  bad_request: 400,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  unprocessable: 422,
  server_error: 500,
  bad_gateway: 502,
  unavailable: 503,
  malformed: 200,
  network: null,
  timeout: null,
};

/**
 * Whether the server applied the request: on `ok`, and on `malformed` (it
 * did the work; the reply is garbage). Errors, network failures and
 * timeouts change nothing.
 */
export const httpCommits = (f: HttpFault) => f === "ok" || f === "malformed";

/** A fault per request, `ok` weighted 4 unless `weights` says otherwise. */
export const httpFaultArb = (weights: Partial<Record<HttpFault, number>> = {}) =>
  fc.oneof(
    ...HTTP_FAULTS.map((f) => ({ arbitrary: fc.constant(f), weight: weights[f] ?? (f === "ok" ? 4 : 1) })),
  );

/** The parts of a Playwright `Request` the mock reads. */
export type RequestLike = {
  method(): string;
  url(): string;
  postData(): string | null;
  response?(): Promise<{ finished(): Promise<unknown> } | null>;
};
/** The parts of a Playwright `Route` the mock uses. */
export type RouteLike = {
  request(): RequestLike;
  fulfill(o: { status?: number; body?: string; headers?: Record<string, string> }): Promise<void>;
  abort(errorCode?: string): Promise<void>;
  fallback?(): Promise<void>;
  continue?(o?: { url?: string }): Promise<void>;
};
/** Anything that routes requests (a Playwright `Page` or `BrowserContext`). */
export type RouterLike = {
  route(url: string | RegExp | ((url: URL) => boolean), handler: (route: RouteLike) => unknown): Promise<unknown>;
};

/** A request as handlers see it. */
export type MockRequest = {
  /** Arrival order, from 1 per reset. */
  id: number;
  method: string;
  url: URL;
  path: string;
  /** The parsed JSON body (the raw text when it is not JSON; null when empty). */
  body: unknown;
  /** The virtual time it arrived. */
  at: number;
};
/**
 * Answers a request: its JSON success body, or `{ status, json }` for an
 * app-level reply (e.g. a 404 the server would give). Runs when the request
 * arrives, so a held reply carries the server's state as it was then.
 */
export type Handler = (req: MockRequest) => unknown;
/** An app-level reply from a handler. */
export class Reply {
  constructor(
    readonly status: number,
    readonly json: unknown,
  ) {}
}

/** What the next matching request gets (`HttpMock.plan`). */
export type Outcome = { fault?: HttpFault; latency?: number };
/** Which requests a plan applies to (a method pattern like /^(POST|DELETE)$/ covers several). */
export type Match = { method?: string | RegExp; path?: string | RegExp };

/** A request whose reply is not out yet. */
export type Held = {
  req: MockRequest;
  fault: HttpFault;
  /** Virtual time the reply is due (Infinity: a timeout, until aborted). */
  due: number;
  /** Releases it now: the planned reply (a timeout's connection fails). */
  release(): Promise<void>;
};

const matches = (m: Match, method: string, path: string) =>
  (!m.method || (typeof m.method === "string" ? m.method === method : m.method.test(method))) &&
  (m.path === undefined || (typeof m.path === "string" ? m.path === path : m.path.test(path)));

/**
 * A deterministic HTTP server for routed requests. Handlers are the app's
 * server model; `plan` (or `fault`/`latency` defaults) chooses each reply's
 * fault and latency; held replies go out on `advance`, `release` or
 * `releaseAll`. Preflights (OPTIONS) are answered at once with CORS headers.
 */
export class HttpMock {
  /** Virtual time, in ms (driven by `advance` or a `Scheduler`). */
  now = 0;
  /** Default latency of every reply, in virtual ms. */
  latency: number;
  /** One line per request: `<id> <METHOD> <path> <fault>`. */
  readonly log: string[] = [];
  /** Requests no rule matched (they fall back, or fail with 404). */
  readonly unmatched: string[] = [];
  private rules: { match: Match; handle: Handler }[] = [];
  private plans: { match: Match; outcome: Outcome; sticky: boolean }[] = [];
  private held: (Held & { route: RouteLike; send: () => Promise<void> })[] = [];
  private nextId = 0;
  private readonly headers: Record<string, string>;
  private readonly commits: (f: HttpFault) => boolean;
  /** Called after each reply goes out (a Scheduler settles the page here). */
  onReply: ((req: MockRequest) => Promise<void>) | null = null;

  constructor(
    opts: {
      latency?: number;
      headers?: Record<string, string>;
      /** Which faults run the handler (default `httpCommits`: ok and malformed). */
      commits?: (f: HttpFault) => boolean;
    } = {},
  ) {
    this.latency = opts.latency ?? 0;
    this.commits = opts.commits ?? httpCommits;
    this.headers = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE",
      "Access-Control-Allow-Headers": "Content-Type",
      ...opts.headers,
    };
  }

  /** Serves `method` (or any, `*`) requests to `path` with `handle`; the newest matching rule wins. */
  on(method: string, path: string | RegExp, handle: Handler) {
    this.rules.unshift({ match: { method: method === "*" ? undefined : method, path }, handle });
    return this;
  }

  /**
   * The next request matching `match` gets `outcome` (queued: one plan per
   * request, in order). `sticky` keeps it for every later match.
   */
  plan(match: Match, outcome: Outcome, sticky = false) {
    this.plans.push({ match, outcome, sticky });
    return this;
  }

  /** Routes `pattern` on `router` to this mock. */
  install(router: RouterLike, pattern: string | RegExp | ((url: URL) => boolean)) {
    return router.route(pattern, (route) => this.handle(route));
  }

  /** Requests still waiting for their reply, in arrival order. */
  pending(): readonly Held[] {
    return this.held;
  }

  /** Forgets rules' outcomes, held replies (failing them) and the log; keeps rules. */
  async reset() {
    const held = this.held;
    this.held = [];
    this.plans = [];
    this.log.length = 0;
    this.unmatched.length = 0;
    this.nextId = 0;
    this.now = 0;
    await Promise.all(held.map((h) => h.route.abort("failed").catch(() => {})));
  }

  /** Answers one routed request. */
  async handle(route: RouteLike) {
    const r = route.request();
    const method = r.method();
    const url = new URL(r.url());
    if (method === "OPTIONS") return route.fulfill({ status: 204, headers: this.headers }).catch(() => {});
    const rule = this.rules.find((x) => matches(x.match, method, url.pathname));
    if (!rule) {
      this.unmatched.push(`${method} ${url.pathname}`);
      if (route.fallback) return route.fallback();
      return route.fulfill({ status: 404, body: "", headers: this.headers }).catch(() => {});
    }
    const text = r.postData();
    let body: unknown = null;
    if (text) {
      try {
        body = JSON.parse(text);
      } catch {
        body = text;
      }
    }
    const req: MockRequest = { id: ++this.nextId, method, url, path: url.pathname, body, at: this.now };
    const i = this.plans.findIndex((p) => matches(p.match, method, url.pathname));
    const plan = i >= 0 ? this.plans[i] : undefined;
    const outcome = plan?.outcome ?? {};
    if (plan && !plan.sticky) this.plans.splice(i, 1);
    const fault = outcome.fault ?? "ok";
    const latency = outcome.latency ?? this.latency;
    this.log.push(`${req.id} ${method} ${url.pathname} ${fault}`);

    // The server's work happens on arrival; only the reply waits.
    let reply: { status: number; body: string } | null = null;
    if (this.commits(fault)) {
      let out: unknown;
      try {
        out = rule.handle(req);
      } catch (e) {
        out = new Reply(500, { error: String(e) });
      }
      if (out instanceof Reply) reply = { status: out.status, body: JSON.stringify(out.json ?? {}) };
      else reply = { status: 200, body: fault === "malformed" ? "{not json" : JSON.stringify(out ?? {}) };
    } else if (fault === "malformed") {
      reply = { status: 200, body: "{not json" };
    } else if (fault !== "network" && fault !== "timeout") {
      reply = { status: HTTP_STATUS[fault]!, body: JSON.stringify({ error: fault.replace("_", " ") }) };
    }
    const send = async () => {
      if (fault === "network") await route.abort("failed").catch(() => {});
      else if (fault === "timeout") await route.abort("timedout").catch(() => {});
      else
        await route
          .fulfill({ status: reply!.status, body: reply!.body, headers: { ...this.headers, "Content-Type": "application/json" } })
          .catch(() => {});
    };
    const due = fault === "timeout" ? Infinity : this.now + latency;
    const held = {
      req,
      fault,
      due,
      route,
      send,
      release: async () => {
        const at = this.held.indexOf(held);
        if (at < 0) return;
        this.held.splice(at, 1);
        await send();
        // The browser has the whole reply before the page is settled.
        await (await r.response?.().catch(() => null))?.finished().catch(() => {});
        await this.onReply?.(req);
      },
    };
    if (due <= this.now && !this.held.length) return send();
    this.held.push(held);
    if (due <= this.now) await this.flush();
  }

  /** The earliest due reply's time (Infinity when none is due). */
  nextDue() {
    return this.held.reduce((t, h) => Math.min(t, h.due), Infinity);
  }

  /** Sends every reply due by now, in due order (ties: arrival order). */
  async flush() {
    for (;;) {
      const [next] = this.held.filter((h) => h.due <= this.now).sort((a, b) => a.due - b.due || a.req.id - b.req.id);
      if (!next) return;
      await next.release();
    }
  }

  /** Moves virtual time on by `ms`, sending replies as they fall due. */
  async advance(ms: number) {
    const end = this.now + ms;
    for (;;) {
      const t = this.nextDue();
      if (t > end) break;
      this.now = Math.max(this.now, t);
      await this.flush();
    }
    this.now = end;
  }

  /** Sends every held reply now, timeouts excepted: in arrival order, or reversed (newest first: out of order). */
  async releaseAll(order: "arrival" | "reverse" = "arrival") {
    const out = this.held.filter((h) => h.due !== Infinity).sort((a, b) => a.req.id - b.req.id);
    if (order === "reverse") out.reverse();
    for (const h of out) await h.release();
  }

  /** Fails every timed-out request's connection (the client sees a network error). */
  async abortHung() {
    for (const h of this.held.filter((x) => x.due === Infinity)) await h.release();
  }
}

// --- Clock ----------------------------------------------------------------

/** A page's fake clock (Playwright `page.clock`, installed and paused). */
export type ClockLike = { runFor(ms: number): Promise<void> };

/**
 * One virtual timeline for the page's timers and the mocks' replies:
 * `advance(ms)` runs the page clock up to each reply's due time, sends the
 * reply and settles the page, then goes on; a timer and a reply due at the
 * same instant fire timer first. Callbacks from `at` (a server event at a
 * set time) run in the same order. Nothing waits on real time except
 * `settle`, which only lets the page take what it was sent.
 */
export class Scheduler {
  now = 0;
  private timers: { at: number; seq: number; run: () => unknown }[] = [];
  private seq = 0;

  constructor(
    readonly clock: ClockLike,
    readonly http: HttpMock[] = [],
    /** Lets the page handle what it was just sent (e.g. a few page macrotasks). */
    readonly settle: () => Promise<void> = async () => {},
  ) {
    for (const h of http) h.onReply = () => settle();
  }

  /** Runs `run` at virtual time now + `ms`. */
  at(ms: number, run: () => unknown) {
    this.timers.push({ at: this.now + ms, seq: ++this.seq, run });
  }

  private nextDue() {
    return Math.min(this.http.reduce((t, h) => Math.min(t, h.nextDue()), Infinity), ...this.timers.map((t) => t.at));
  }

  /** Moves the page and the mocks on by `ms` of virtual time. */
  async advance(ms: number) {
    const end = this.now + ms;
    for (;;) {
      const t = this.nextDue();
      if (t > end) break;
      await this.to(t);
      for (const h of this.http) {
        h.now = t;
        await h.flush();
      }
      const due = this.timers.filter((x) => x.at <= t).sort((a, b) => a.at - b.at || a.seq - b.seq);
      this.timers = this.timers.filter((x) => x.at > t);
      for (const x of due) await x.run();
      if (due.length) await this.settle();
    }
    await this.to(end);
    for (const h of this.http) h.now = end;
  }

  private async to(t: number) {
    if (t > this.now) await this.clock.runFor(t - this.now);
    this.now = Math.max(this.now, t);
  }
}

// --- Event streams ----------------------------------------------------------

/** A server-sent event (or a WebSocket message's payload). */
export type StreamEvent = { event?: string; data: string; id?: string };

/** Faults of a push channel, as dimensions of the generated sequence. */
export const STREAM_FAULTS = ["delivered", "dropped", "malformed", "out_of_order", "disconnect", "unavailable"] as const;
export type StreamFault = (typeof STREAM_FAULTS)[number];

/**
 * Delivers `events` with `fault`:
 * - delivered: in order;
 * - dropped: never sent (lost upstream);
 * - malformed: garbage before them (a client must skip it), then the events;
 * - out_of_order: newest first;
 * - disconnect: the connection drops first (the client reconnects; these are lost);
 * - unavailable: the endpoint goes down (an HTTP error / a refused socket) until `up()`.
 * Returns whether the events reached a connected client.
 */
export interface PushMock {
  deliver(fault: StreamFault, events: StreamEvent[]): boolean;
  up(): void;
  readonly isUp: boolean;
  readonly connected: number;
}

const sseText = (e: StreamEvent) =>
  `${e.id !== undefined ? `id: ${e.id}\n` : ""}${e.event ? `event: ${e.event}\n` : ""}${e.data
    .split("\n")
    .map((l) => `data: ${l}\n`)
    .join("")}\n`;

/**
 * A real Server-Sent Events endpoint on 127.0.0.1 (route the app's stream
 * URL to `url`, e.g. with `install`): the test sends events, drops the
 * connections (EventSource retries after `retryMs`), or takes the endpoint
 * down with an HTTP error (EventSource then gives up, as behind a proxy).
 */
export class EventStreamMock implements PushMock {
  isUp = true;
  /** The status of a request while down. */
  downStatus = 503;
  /** The `retry:` the stream sends first (the browser's reconnect delay, real time). */
  retryMs = 250;
  /** Connections accepted since start or reset. */
  opened = 0;
  private clients = new Set<ServerResponse>();
  private http: Server | null = null;
  port = 0;

  get url() {
    return `http://127.0.0.1:${this.port}/`;
  }
  get connected() {
    return this.clients.size;
  }

  async start() {
    this.http = createServer((req, res) => {
      if (!this.isUp) {
        res.writeHead(this.downStatus, { "Access-Control-Allow-Origin": "*" });
        res.end("unavailable");
        return;
      }
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        "Access-Control-Allow-Origin": "*",
      });
      res.write(`retry: ${this.retryMs}\n\n`);
      this.opened++;
      this.clients.add(res);
      req.on("close", () => this.clients.delete(res));
    });
    await new Promise<void>((r) => this.http!.listen(0, "127.0.0.1", () => r()));
    this.port = (this.http.address() as { port: number }).port;
  }

  async stop() {
    this.disconnect();
    await new Promise<void>((r) => (this.http ? this.http.close(() => r()) : r()));
  }

  /** Up again with no connections (between generated sequences). */
  reset() {
    this.isUp = true;
    this.opened = 0;
    this.disconnect();
  }

  /** Routes the app's stream URL `pattern` on `router` here. */
  install(router: RouterLike, pattern: string | RegExp | ((url: URL) => boolean)) {
    return router.route(pattern, (route) => route.continue!({ url: this.url }));
  }

  /** Writes raw stream text to every client. */
  raw(text: string) {
    for (const c of this.clients) c.write(text);
  }
  send(...events: StreamEvent[]) {
    this.raw(events.map(sseText).join(""));
  }
  /** Drops every connection (a network error: EventSource reconnects by itself). */
  disconnect() {
    for (const c of this.clients) c.destroy();
    this.clients.clear();
  }
  /** Down: open connections drop and new ones get `downStatus`. */
  down() {
    this.isUp = false;
    this.disconnect();
  }
  up() {
    this.isUp = true;
  }

  deliver(fault: StreamFault, events: StreamEvent[]): boolean {
    if (!this.isUp || !this.clients.size) {
      if (fault === "unavailable") this.down();
      return false;
    }
    switch (fault) {
      case "delivered":
        this.send(...events);
        return true;
      case "dropped":
        return false;
      case "malformed":
        // A comment, a field-less line, an unknown field and an event cut
        // off by a blank line: a client must skip them all.
        this.raw(`: junk\nnot a field\nbogus: 1\n\nevent: \ndata\n\n`);
        this.send(...events);
        return true;
      case "out_of_order":
        this.send(...[...events].reverse());
        return true;
      case "disconnect":
        this.disconnect();
        return false;
      case "unavailable":
        this.down();
        return false;
    }
  }
}

/** The parts of a Playwright `WebSocketRoute` the mock uses. */
export type WebSocketRouteLike = {
  send(message: string): void;
  close(o?: { code?: number; reason?: string }): Promise<void>;
  onMessage(handler: (message: string | Uint8Array) => unknown): void;
  onClose(handler: (code: number | undefined, reason: string | undefined) => unknown): void;
  url(): string;
};
/** Anything that routes WebSockets (a Playwright `Page` or `BrowserContext`). */
export type WebSocketRouterLike = {
  routeWebSocket(
    url: string | RegExp | ((url: URL) => boolean),
    handler: (ws: WebSocketRouteLike) => unknown,
  ): Promise<unknown>;
};

/**
 * A mocked WebSocket server (no real server is reached): the test pushes
 * messages, answers the client's from `onMessage`, drops connections, or
 * refuses new ones while down (each is closed at once with 1013, "try
 * again later").
 */
export class WebSocketMock implements PushMock {
  isUp = true;
  opened = 0;
  /** Every message a client sent, in order. */
  readonly received: string[] = [];
  private sockets = new Set<WebSocketRouteLike>();
  private answer: ((message: string, reply: (m: string) => void) => void) | null = null;

  get connected() {
    return this.sockets.size;
  }

  /** The server's answer to each client message (`reply` goes to that client only). */
  onMessage(answer: (message: string, reply: (m: string) => void) => void) {
    this.answer = answer;
    return this;
  }

  install(router: WebSocketRouterLike, pattern: string | RegExp | ((url: URL) => boolean)) {
    return router.routeWebSocket(pattern, (ws) => this.accept(ws));
  }

  /** Takes one routed connection (install calls this). */
  accept(ws: WebSocketRouteLike) {
    if (!this.isUp) {
      void ws.close({ code: 1013, reason: "unavailable" }).catch(() => {});
      return;
    }
    this.opened++;
    this.sockets.add(ws);
    ws.onClose(() => this.sockets.delete(ws));
    ws.onMessage((m) => {
      const text = typeof m === "string" ? m : new TextDecoder().decode(m);
      this.received.push(text);
      this.answer?.(text, (out) => ws.send(out));
    });
  }

  reset() {
    this.isUp = true;
    this.opened = 0;
    this.received.length = 0;
    this.disconnect();
  }

  send(...messages: string[]) {
    for (const ws of this.sockets) for (const m of messages) ws.send(m);
  }
  /** Closes every connection abnormally for a server (1012, service restart). */
  disconnect(code = 1012) {
    const all = [...this.sockets];
    this.sockets.clear();
    for (const ws of all) void ws.close({ code, reason: "dropped" }).catch(() => {});
  }
  down() {
    this.isUp = false;
    this.disconnect();
  }
  up() {
    this.isUp = true;
  }

  deliver(fault: StreamFault, events: StreamEvent[]): boolean {
    const msgs = events.map((e) => e.data);
    if (!this.isUp || !this.sockets.size) {
      if (fault === "unavailable") this.down();
      return false;
    }
    switch (fault) {
      case "delivered":
        this.send(...msgs);
        return true;
      case "dropped":
        return false;
      case "malformed":
        this.send("{not json", "");
        this.send(...msgs);
        return true;
      case "out_of_order":
        this.send(...[...msgs].reverse());
        return true;
      case "disconnect":
        this.disconnect();
        return false;
      case "unavailable":
        this.down();
        return false;
    }
  }
}

// --- Interleaving -----------------------------------------------------------

/**
 * Merges `lists` (one per source) into one sequence: `picks[i]` chooses the
 * source of the i-th item (modulo the sources that still have items), so
 * each source keeps its own order. Unused picks are ignored; missing picks
 * take the first source left.
 */
export function interleave<T>(lists: readonly (readonly T[])[], picks: readonly number[]): T[] {
  const queues = lists.map((l) => [...l]).filter((l) => l.length);
  const out: T[] = [];
  let i = 0;
  while (queues.length) {
    const q = (picks[i++] ?? 0) % queues.length;
    const queue = queues[q]!;
    out.push(queue.shift()!);
    if (!queue.length) queues.splice(q, 1);
  }
  return out;
}

/** Every interleaving of `lists`, as a seeded, shrinking arbitrary. */
export const interleaveArb = <T>(lists: readonly (readonly T[])[]) => {
  const total = lists.reduce((n, l) => n + l.length, 0);
  return fc
    .array(fc.nat(Math.max(0, lists.length - 1)), { minLength: total, maxLength: total })
    .map((picks) => interleave(lists, picks));
};
