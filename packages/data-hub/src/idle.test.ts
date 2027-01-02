/**
 * Rules R4 and R5 (docs/user/guides/development.md) for the data hub, with
 * every kind of view open at once: idle nodes cost at most BUDGET requests a
 * minute in all, and steady changes read a view at most once a second.
 */
import { describe, expect, it } from "vitest";
import { AxeDataHub } from "./hub";
import { TOPIC_PACE_MS, VIEW_TOPICS } from "./topics";
import type { AxeTransport, HubClock, ViewSpec } from "./types";

/** Requests a minute. A hub over it has a timer or follows a topic it does not show: fix that. */
const BUDGET = 6;
const MINUTES = 3;

/** One view of every kind: a new kind does not compile until it is here. */
const views: { [K in ViewSpec["kind"]]: Extract<ViewSpec, { kind: K }> } = {
  "chats.summary": { kind: "chats.summary" },
  "chats.search": { kind: "chats.search", q: "a", limit: 50 },
  "chat.threads": { kind: "chat.threads", parentChatId: 1, limit: 50 },
  "chat.messages": { kind: "chat.messages", chatId: 1, limit: 100 },
  "search.resources": { kind: "search.resources", q: "a" },
  "refs.batch": { kind: "refs.batch", refs: ["task:1"] },
  "bots.list": { kind: "bots.list" },
  "bot.detail": { kind: "bot.detail", bot: "cos" },
  "nodes.list": { kind: "nodes.list" },
  "node.detail": { kind: "node.detail", node: "n1" },
  "node.logs": { kind: "node.logs", node: "n1" },
  "rules.list": { kind: "rules.list" },
  "runtimes.list": { kind: "runtimes.list" },
  "form.detail": { kind: "form.detail", formId: "f" },
  "node.stt": { kind: "node.stt", node: "a" },
  "doc.detail": { kind: "doc.detail", path: "a.md" },
  "doc.log": { kind: "doc.log", path: "a.md" },
  "doc.comments": { kind: "doc.comments", path: "a.md" },
  "docs.list": { kind: "docs.list", prefix: "" },
  "blob.meta": { kind: "blob.meta", sha256: "a" },
  "task.detail": { kind: "task.detail", taskId: 1 },
  "task.events": { kind: "task.events", taskId: 1 },
  "task.runs": { kind: "task.runs", taskId: 1 },
  "run.log": { kind: "run.log", source: "task", runId: 1 },
  "run.meta": { kind: "run.meta", source: "task", runId: 1 },
  "tasks.list": { kind: "tasks.list" },
  "runs.list": { kind: "runs.list" },
  "asks.list": { kind: "asks.list" },
  "services.list": { kind: "services.list" },
  "service.logs": { kind: "service.logs", name: "web" },
  "node.metrics": { kind: "node.metrics", node: "a" },
  "goals.list": { kind: "goals.list" },
  "routines.list": { kind: "routines.list" },
  "routine.tasks": { kind: "routine.tasks", routineId: 1 },
  "tunnels.list": { kind: "tunnels.list" },
  "tunnels.detail": { kind: "tunnels.detail", tunnelId: "t" },
  "pins.list": { kind: "pins.list" },
  "inbox.list": { kind: "inbox.list" },
  "stats.cost": { kind: "stats.cost" },
  "stats.history": { kind: "stats.history" },
  "stats.attention": { kind: "stats.attention" },
  "stats.flow": { kind: "stats.flow" },
};

/** The reads whose answer is not a list. */
const answers: Record<string, unknown> = {
  pageChats: { chats: [], next: null },
  pageThreads: { chats: [], next: null },
  searchResources: { q: "a", items: [], next_cursor: null, facets: {} },
  // A run that ended: its log has no tail.
  getRunLog: { run: { id: 1, status: "ended", ended_at: "2026-12-12T09:00:00Z" }, page: { generation: "g", start: 0, end: 0, size: 0, lines: [] } },
  getRunMeta: { id: 1, status: "ended", ended_at: "2026-12-12T09:00:00Z" },
  listInbox: { count: 0, groups: [], next: null },
};

async function openAll() {
  let now = 1_000_000;
  let seq = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const clock: HubClock = {
    now: () => now,
    setTimeout: (fn, ms) => (timers.set(seq, { at: now + ms, fn }), seq++),
    clearTimeout: (h) => void timers.delete(h as number),
  };
  const settle = () => new Promise((r) => setImmediate(r));
  /** Moves the clock timer by timer, letting each read's answer land. */
  const advance = async (ms: number) => {
    const end = now + ms;
    for (;;) {
      const next = [...timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break;
      timers.delete(next[0]);
      now = Math.max(now, next[1].at);
      next[1].fn();
      await settle();
    }
    now = end;
    await settle();
  };
  const reads: string[] = [];
  const transport = new Proxy({} as AxeTransport, {
    get: (_t, name: string) => async (...args: unknown[]) => {
      reads.push([name, ...args.filter((a) => typeof a === "string").map(String)].join(" "));
      return { ok: true, value: answers[name] ?? (/^(list|resolve)/.test(name) ? [] : {}) };
    },
  });
  const hub = new AxeDataHub({ transport, clock });
  for (const spec of Object.values(views)) hub.subscribe(spec, () => {});
  hub.setConnected(true);
  await advance(60_000);
  const opened = new Set(reads);
  reads.length = 0;
  let frame = 0;
  return { reads, opened, advance, change: (...topics: string[]) => hub.applyEvent({ type: "topics_changed", seq: ++frame, topics }) };
}

const tally = (reads: string[]) => Object.fromEntries([...new Set(reads)].sort().map((r) => [r, reads.filter((x) => x === r).length]));

describe("an open hub", () => {
  it(`reads at most ${BUDGET} times a minute over two idle nodes`, async () => {
    const { reads, opened, advance, change } = await openAll();
    expect(opened.size, `opened: ${[...opened].join(", ")}`).toBeGreaterThan(20);
    // Each node samples every 15 s, out of step.
    for (let i = 0; i < MINUTES * 8; i++) {
      await advance(7500);
      change("node_samples");
    }
    await advance(1000);
    console.log(`idle data hub, every view open: ${(reads.length / MINUTES).toFixed(1)}/min`);
    expect(reads.length / MINUTES, `idle, reads in ${MINUTES} min: ${JSON.stringify(tally(reads))}`).toBeLessThanOrEqual(BUDGET);
  });

  it("reads a view at most once a second under steady changes, and each that has a topic", async () => {
    const { reads, advance, change } = await openAll();
    const seconds = 10;
    for (let i = 0; i < seconds * 10; i++) {
      change("*");
      await advance(TOPIC_PACE_MS / 10);
    }
    await advance(TOPIC_PACE_MS);
    const most = Math.max(...Object.values(tally(reads)));
    expect(most, JSON.stringify(tally(reads))).toBeLessThanOrEqual(seconds + 1);
    expect(most).toBeGreaterThanOrEqual(seconds - 1);
    expect(reads.length).toBeGreaterThan(seconds * Object.values(VIEW_TOPICS).filter((t) => t.length).length * 0.8);
  });
});
