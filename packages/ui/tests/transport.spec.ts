import { expect, test, type Page } from "@playwright/test";
import { EventStreamMock, HTTP_FAULTS, HTTP_STATUS, HttpMock, Scheduler, WebSocketMock } from "../src/testing";

/**
 * The shared transport mocks against a real browser (the lab page as an
 * origin; no app): what each HTTP fault looks like to `fetch`, replies held
 * on the page's paused clock and released in timer order, a stale reply
 * landing after a newer one, and the SSE and WebSocket mocks' events,
 * garbage, reordering, drops, reconnects and refusals as `EventSource` and
 * `WebSocket` see them. Apps' suites build on these (web/tests/*.mbt.spec.ts).
 */

const API = "http://api.test";
type Seen = { status?: number; body?: unknown; error?: string };

/** fetch() in the page, as an app's API client would read it. */
const pageFetch = (page: Page, path: string, init: { method?: string; body?: string } = {}) =>
  page.evaluate(
    async ({ url, init }) => {
      try {
        const r = await fetch(url, { ...init, headers: init.body ? { "Content-Type": "application/json" } : {} });
        const text = await r.text();
        try {
          return { status: r.status, body: JSON.parse(text) } as Seen;
        } catch (e) {
          return { status: r.status, error: String(e) } as Seen;
        }
      } catch (e) {
        return { error: String(e) } as Seen;
      }
    },
    { url: API + path, init },
  );

test.beforeEach(async ({ page }) => {
  await page.goto("/");
});

test("each HTTP fault as fetch sees it; only ok and malformed commit", async ({ page }) => {
  let n = 0;
  const http = new HttpMock().on("POST", "/n", () => ({ n: ++n }));
  await http.install(page, `${API}/**`);
  for (const fault of HTTP_FAULTS) {
    http.plan({ method: "POST" }, { fault });
    const before = n;
    const done = pageFetch(page, "/n", { method: "POST", body: "{}" });
    if (fault === "timeout") {
      await expect.poll(() => http.pending().length).toBe(1);
      await http.abortHung();
    }
    const seen = await done;
    expect(n - before, fault).toBe(fault === "ok" || fault === "malformed" ? 1 : 0);
    if (fault === "network" || fault === "timeout") expect(seen.error, fault).toMatch(/Failed to fetch/);
    else expect(seen.status, fault).toBe(HTTP_STATUS[fault]);
    if (fault === "malformed") expect(seen.error).toMatch(/SyntaxError/);
    if (fault === "ok") expect(seen.body).toEqual({ n });
  }
});

test("replies wait for the page's clock; a timer due with a reply fires first; stale replies land last", async ({ page }) => {
  await page.clock.install({ time: 0 });
  await page.clock.pauseAt(1000);
  let n = 0;
  const http = new HttpMock()
    .on("GET", "/n", () => ({ n }))
    .on("POST", "/n", () => ({ n: ++n }));
  await http.install(page, `${API}/**`);
  // Settling: real page macrotasks only (its setTimeout is paused).
  const sched = new Scheduler(page.clock, [http], () =>
    page.evaluate(
      () =>
        new Promise<void>((done) => {
          const ch = new MessageChannel();
          let k = 0;
          ch.port1.onmessage = () => (++k >= 5 ? done() : ch.port2.postMessage(0));
          ch.port2.postMessage(0);
        }),
    ),
  );
  const log = () => page.evaluate(() => (window as unknown as { log: string[] }).log);
  // A page timer and a reply both due in 500 ms: the timer fires first.
  http.plan({ method: "GET" }, { latency: 500 });
  await page.evaluate(() => {
    const w = window as unknown as { log: string[] };
    w.log = [];
    setTimeout(() => w.log.push("timer"), 500);
    void fetch("http://api.test/n").then(async (r) => w.log.push(`reply ${(await r.json()).n}`));
  });
  await expect.poll(() => http.pending().length).toBe(1);
  await sched.advance(499);
  expect(await log()).toEqual([]);
  await sched.advance(1);
  await expect.poll(log).toEqual(["timer", "reply 0"]);
  expect(sched.now).toBe(500);

  // Stale: a read that arrived before a write is released after it.
  http.plan({ method: "GET" }, { latency: 100 }).plan({ method: "POST" }, { latency: 100 });
  const read = pageFetch(page, "/n");
  await expect.poll(() => http.pending().length).toBe(1);
  const write = pageFetch(page, "/n", { method: "POST", body: "{}" });
  await expect.poll(() => http.pending().length).toBe(2);
  await http.releaseAll("reverse");
  expect((await write).body).toEqual({ n: 1 });
  expect((await read).body).toEqual({ n: 0 });
});

test("SSE: events, garbage, reordering, drop and reconnect, down with 503", async ({ page }) => {
  const sse = new EventStreamMock();
  await sse.start();
  try {
    await sse.install(page, `${API}/stream`);
    await page.evaluate(() => {
      const w = window as unknown as { got: string[]; opens: number; gaveUp: boolean };
      w.got = [];
      w.opens = 0;
      w.gaveUp = false;
      const s = new EventSource("http://api.test/stream");
      s.onopen = () => w.opens++;
      s.onerror = () => {
        if (s.readyState === EventSource.CLOSED) w.gaveUp = true;
      };
      s.addEventListener("change", (e) => w.got.push((e as MessageEvent).data));
    });
    const state = () =>
      page.evaluate(() => {
        const w = window as unknown as { got: string[]; opens: number; gaveUp: boolean };
        return { got: w.got, opens: w.opens, gaveUp: w.gaveUp };
      });
    await expect.poll(async () => (await state()).opens).toBe(1);
    const ev = (n: number) => ({ event: "change", data: String(n) });
    expect(sse.deliver("delivered", [ev(1)])).toBe(true);
    expect(sse.deliver("dropped", [ev(2)])).toBe(false);
    expect(sse.deliver("malformed", [ev(3)])).toBe(true);
    expect(sse.deliver("out_of_order", [ev(4), ev(5)])).toBe(true);
    await expect.poll(async () => (await state()).got).toEqual(["1", "3", "5", "4"]);
    // Dropped: EventSource reconnects by itself (after the stream's retry).
    expect(sse.deliver("disconnect", [ev(6)])).toBe(false);
    await expect.poll(async () => (await state()).opens).toBe(2);
    // Down: an HTTP error closes EventSource for good.
    expect(sse.deliver("unavailable", [ev(7)])).toBe(false);
    await expect.poll(async () => (await state()).gaveUp).toBe(true);
    expect((await state()).got).toEqual(["1", "3", "5", "4"]);
  } finally {
    await sse.stop();
  }
});

test("WebSocket: answers, pushes, reordering, drops with 1012 and refusals with 1013", async ({ page }) => {
  const ws = new WebSocketMock().onMessage((m, reply) => reply(`echo ${m}`));
  await ws.install(page, "ws://api.test/ws");
  const open = () =>
    page.evaluate(
      () =>
        new Promise<void>((done) => {
          const w = window as unknown as { got: string[]; closes: number[]; sock: WebSocket };
          w.got ??= [];
          w.closes ??= [];
          const s = new WebSocket("ws://api.test/ws");
          w.sock = s;
          s.onmessage = (e) => w.got.push(String(e.data));
          s.onclose = (e) => (w.closes.push(e.code), done());
          s.onopen = () => done();
        }),
    );
  const state = () =>
    page.evaluate(() => {
      const w = window as unknown as { got: string[]; closes: number[] };
      return { got: w.got, closes: w.closes };
    });
  await open();
  await expect.poll(() => ws.connected).toBe(1);
  await page.evaluate(() => (window as unknown as { sock: WebSocket }).sock.send("hi"));
  await expect.poll(async () => (await state()).got).toEqual(["echo hi"]);
  expect(ws.received).toEqual(["hi"]);
  expect(ws.deliver("delivered", [{ data: "1" }])).toBe(true);
  expect(ws.deliver("out_of_order", [{ data: "2" }, { data: "3" }])).toBe(true);
  expect(ws.deliver("dropped", [{ data: "4" }])).toBe(false);
  await expect.poll(async () => (await state()).got).toEqual(["echo hi", "1", "3", "2"]);
  expect(ws.deliver("disconnect", [{ data: "5" }])).toBe(false);
  await expect.poll(async () => (await state()).closes).toEqual([1012]);
  ws.down();
  await open();
  await expect.poll(async () => (await state()).closes).toEqual([1012, 1013]);
  ws.up();
  await open();
  await expect.poll(() => ws.connected).toBe(1);
  expect(ws.opened).toBe(2);
});
