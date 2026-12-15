/**
 * The shared transport mocks behave as documented with fake routes and a
 * fake clock: each HTTP fault's reply, latency on the virtual clock, stale
 * replies released out of order, timeouts held until aborted, timer/reply
 * ordering in the Scheduler, the SSE endpoint over a real connection
 * (events, garbage, out of order, drop and reconnect, down with 503), the
 * WebSocket mock's faults and refusals, and interleavings that keep each
 * source's order.
 */
import { afterEach, describe, expect, it } from "vitest";
import {
  EventStreamMock,
  HTTP_FAULTS,
  HTTP_STATUS,
  HttpMock,
  Reply,
  Scheduler,
  WebSocketMock,
  fc,
  httpCommits,
  interleave,
  interleaveArb,
  type HttpFault,
  type RouteLike,
  type WebSocketRouteLike,
} from ".";

type Sent = { status?: number; body?: string; aborted?: string };
function fakeRoute(method: string, url: string, body?: unknown) {
  const sent: Sent = {};
  const route: RouteLike = {
    request: () => ({
      method: () => method,
      url: () => url,
      postData: () => (body === undefined ? null : JSON.stringify(body)),
    }),
    fulfill: async (o) => {
      sent.status = o.status;
      sent.body = o.body;
    },
    abort: async (code) => {
      sent.aborted = code;
    },
  };
  return { route, sent };
}

/** A tiny server model: a counter writes bump. */
function counter() {
  const srv = { n: 0 };
  const http = new HttpMock()
    .on("GET", "/n", () => ({ n: srv.n }))
    .on("POST", "/n", () => ({ n: ++srv.n }))
    .on("DELETE", /^\/n\/\d+$/, (r) => new Reply(404, { error: `no ${r.path}` }));
  return { srv, http };
}

describe("HttpMock", () => {
  it("answers each fault with its status, and commits only ok and malformed", async () => {
    for (const fault of HTTP_FAULTS) {
      const { srv, http } = counter();
      http.plan({ method: "POST" }, { fault });
      const { route, sent } = fakeRoute("POST", "http://x.test/n", {});
      const done = http.handle(route);
      if (fault === "timeout") {
        // Held until the test fails its connection.
        expect(http.pending()).toHaveLength(1);
        await http.abortHung();
      }
      await done;
      expect(srv.n, fault).toBe(httpCommits(fault) ? 1 : 0);
      if (fault === "network") expect(sent.aborted).toBe("failed");
      else if (fault === "timeout") expect(sent.aborted).toBe("timedout");
      else expect(sent.status, fault).toBe(HTTP_STATUS[fault]);
      if (fault === "malformed") expect(() => JSON.parse(sent.body!)).toThrow();
      if (fault === "ok") expect(JSON.parse(sent.body!)).toEqual({ n: 1 });
      expect(http.log).toEqual([`1 POST /n ${fault}`]);
    }
  });

  it("passes app-level replies through and answers preflights", async () => {
    const { http } = counter();
    const a = fakeRoute("DELETE", "http://x.test/n/7");
    await http.handle(a.route);
    expect(a.sent).toMatchObject({ status: 404, body: '{"error":"no /n/7"}' });
    const b = fakeRoute("OPTIONS", "http://x.test/n");
    await http.handle(b.route);
    expect(b.sent.status).toBe(204);
    const c = fakeRoute("GET", "http://x.test/elsewhere");
    await http.handle(c.route);
    expect(c.sent.status).toBe(404);
    expect(http.unmatched).toEqual(["GET /elsewhere"]);
  });

  it("holds replies for their latency on the virtual clock", async () => {
    const { http } = counter();
    http.latency = 100;
    const { route, sent } = fakeRoute("GET", "http://x.test/n");
    void http.handle(route);
    await Promise.resolve();
    await http.advance(99);
    expect(sent.status).toBeUndefined();
    await http.advance(1);
    expect(sent.status).toBe(200);
    expect(http.now).toBe(100);
  });

  it("releases a stale reply after a newer one: the read carries the state at its arrival", async () => {
    const { srv, http } = counter();
    http.latency = 50;
    const read = fakeRoute("GET", "http://x.test/n");
    const write = fakeRoute("POST", "http://x.test/n", {});
    void http.handle(read.route);
    void http.handle(write.route);
    await Promise.resolve();
    expect(srv.n).toBe(1);
    await http.releaseAll("reverse");
    expect(JSON.parse(write.sent.body!)).toEqual({ n: 1 });
    // The read arrived before the write: it still says 0.
    expect(JSON.parse(read.sent.body!)).toEqual({ n: 0 });
  });

  it("plans are per request, in order; sticky plans stay", async () => {
    const { http } = counter();
    http.plan({ method: "POST" }, { fault: "conflict" }).plan({ path: "/n" }, { fault: "server_error" }, true);
    const statuses: (number | undefined)[] = [];
    for (const m of ["POST", "POST", "GET"]) {
      const { route, sent } = fakeRoute(m, "http://x.test/n", {});
      await http.handle(route);
      statuses.push(sent.status);
    }
    expect(statuses).toEqual([409, 500, 500]);
  });
});

describe("Scheduler", () => {
  it("fires timers and replies in virtual-time order, timer first on a tie", async () => {
    const order: string[] = [];
    let clock = 0;
    const timers = [250, 1000];
    const fake = {
      async runFor(ms: number) {
        const end = clock + ms;
        for (const t of timers) if (t > clock && t <= end) order.push(`timer@${t}`);
        clock = end;
      },
    };
    const { http } = counter();
    const sched = new Scheduler(fake, [http], async () => {
      order.push(`settle@${clock}`);
    });
    http.plan({}, { latency: 1000 });
    const { route, sent } = fakeRoute("GET", "http://x.test/n");
    void http.handle(route);
    sched.at(500, () => order.push(`event@${clock}`));
    await Promise.resolve();
    await sched.advance(2000);
    expect(sent.status).toBe(200);
    expect(order).toEqual(["timer@250", "event@500", "settle@500", "timer@1000", "settle@1000"]);
    expect(clock).toBe(2000);
    expect(http.now).toBe(2000);
  });
});

describe("EventStreamMock", () => {
  const sse = new EventStreamMock();
  afterEach(() => sse.stop());

  async function connect() {
    const res = await fetch(sse.url);
    const reader = res.body!.getReader();
    const dec = new TextDecoder();
    let buf = "";
    return {
      status: res.status,
      async until(text: string) {
        while (!buf.includes(text)) {
          const { value, done } = await reader.read();
          if (done) return false;
          buf += dec.decode(value);
        }
        return true;
      },
      get text() {
        return buf;
      },
      async ended() {
        try {
          for (;;) if ((await reader.read()).done) return true;
        } catch {
          return true;
        }
      },
    };
  }
  const wait = async (f: () => boolean) => {
    for (let i = 0; i < 200 && !f(); i++) await new Promise((r) => setImmediate(r));
    expect(f()).toBe(true);
  };

  it("streams events with each fault, drops and goes down", async () => {
    await sse.start();
    const c = await connect();
    await wait(() => sse.connected === 1);
    const ev = (n: number) => ({ event: "change", data: `{"seq":${n}}` });
    expect(sse.deliver("delivered", [ev(1)])).toBe(true);
    expect(sse.deliver("dropped", [ev(2)])).toBe(false);
    expect(sse.deliver("out_of_order", [ev(3), ev(4)])).toBe(true);
    expect(sse.deliver("malformed", [ev(5)])).toBe(true);
    await c.until(`{"seq":5}`);
    const seqs = [...c.text.matchAll(/"seq":(\d+)/g)].map((m) => Number(m[1]));
    expect(seqs).toEqual([1, 4, 3, 5]);
    expect(c.text).toContain("retry: 250");
    expect(c.text).toContain(": junk");

    expect(sse.deliver("disconnect", [ev(6)])).toBe(false);
    expect(await c.ended()).toBe(true);
    const again = await connect();
    expect(again.status).toBe(200);
    expect(sse.opened).toBe(2);

    expect(sse.deliver("unavailable", [ev(7)])).toBe(false);
    expect(sse.isUp).toBe(false);
    expect((await connect()).status).toBe(503);
    sse.up();
    expect((await connect()).status).toBe(200);
  });
});

describe("WebSocketMock", () => {
  function fakeSocket() {
    const out: string[] = [];
    let onMsg: (m: string) => unknown = () => {};
    let onClose: () => unknown = () => {};
    const closed: (number | undefined)[] = [];
    const ws: WebSocketRouteLike = {
      send: (m) => void out.push(m),
      close: async (o) => {
        closed.push(o?.code);
        onClose();
      },
      onMessage: (h) => void (onMsg = h as (m: string) => unknown),
      onClose: (h) => void (onClose = () => h(1012, "")),
      url: () => "ws://x.test/ws",
    };
    return { ws, out, closed, say: (m: string) => onMsg(m) };
  }

  it("answers, pushes with faults, drops and refuses while down", () => {
    const mock = new WebSocketMock().onMessage((m, reply) => reply(`echo ${m}`));
    const a = fakeSocket();
    mock.accept(a.ws);
    a.say("hi");
    expect(mock.received).toEqual(["hi"]);
    expect(mock.deliver("delivered", [{ data: "1" }])).toBe(true);
    expect(mock.deliver("out_of_order", [{ data: "2" }, { data: "3" }])).toBe(true);
    expect(mock.deliver("malformed", [{ data: "4" }])).toBe(true);
    expect(mock.deliver("dropped", [{ data: "5" }])).toBe(false);
    expect(a.out).toEqual(["echo hi", "1", "3", "2", "{not json", "", "4"]);
    expect(mock.deliver("disconnect", [{ data: "6" }])).toBe(false);
    expect(a.closed).toEqual([1012]);
    expect(mock.connected).toBe(0);
    mock.down();
    const b = fakeSocket();
    mock.accept(b.ws);
    expect(b.closed).toEqual([1013]);
    mock.up();
    const c = fakeSocket();
    mock.accept(c.ws);
    expect(mock.connected).toBe(1);
    expect(mock.opened).toBe(2);
  });
});

describe("interleave", () => {
  it("keeps each source's order in every generated interleaving", () => {
    const lists = [
      ["a1", "a2", "a3"],
      ["b1", "b2"],
      ["c1"],
    ];
    fc.assert(
      fc.property(interleaveArb(lists), (out) => {
        expect(out).toHaveLength(6);
        for (const l of lists) expect(out.filter((x) => l.includes(x))).toEqual(l);
      }),
      { seed: 7, numRuns: 200 },
    );
    expect(interleave(lists, [1, 1, 0, 0, 0, 0])).toEqual(["b1", "b2", "a1", "a2", "a3", "c1"]);
  });
});

// Every fault named has a status entry (the table stays complete).
it("HTTP_STATUS covers every fault", () => {
  const faults: HttpFault[] = [...HTTP_FAULTS];
  expect(Object.keys(HTTP_STATUS).sort()).toEqual(faults.sort());
});
