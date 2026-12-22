import { expect, test, type Page, type Request, type Route } from "@playwright/test";
import { statsTabs, views } from "../lib/route";
import { stats as attention } from "./attention-fixture";
import { scriptedFeed } from "./feed";
import { detail as goal, goals, trajectory } from "./goals-fixture";
import { tunnelList, tunnelStats } from "./node-fixture";
import { fleet, mockFleet } from "./nodes-fixture";
import { settlePage } from "./portal-mbt-fixture";

// Rule R5 (docs/user/guides/development.md): an open view nobody touches,
// over two idle nodes, reads the server at most BUDGET times a minute. The
// change stream is scripted (each node's sample every 15 s, as an idle node
// sends it) and the page's clock is paused, so nothing here is timed.

/** Requests a minute. A view over it has a timer or follows a topic it does not show: fix that. */
const BUDGET = 6;
/** The one read no topic can replace, listed in packages/ui/lint/timer-allowlist.mjs: an open log's tail, every 5 s. */
const LOG_TAIL = 12;
const MINUTES = 3;
const T0 = Date.parse("2026-12-12T09:00:00Z");

const at = (s: number) => new Date(T0 + s * 1000).toISOString();
const routine = { id: 9, name: "Digest", labels: ["atlas"], cron: "0 9 * * 1-5", timezone: "UTC", title: "Digest", detail: "", enabled: true, archived: false, next_at: T0 / 1000 + 9000, latest_task: 3 };
const service = {
  bot: "trader", home: "trader", name: "feed", owner: "bot:trader", enabled: true, command: "./feed", restart: "always", created_at: at(-9000), updated_at: at(-9000),
  status: { state: "running", pid: 7, started_at: at(-900), restarts: 0, dispatcher: "cloud", reported_at: at(-5) },
};

async function mockAll(page: Page, unlocked: boolean) {
  const json = (body: unknown) => (route: Route) => route.fulfill({ json: body as object, headers: { "Access-Control-Allow-Origin": "*" } });
  const api = (path: string) => new RegExp(`^http://axe\\.test/api/${path}(\\?.*)?$`);
  const tunnels = tunnelList(T0 / 1000);
  // The last fixture's catch-all covers the ones before it, so their routes follow it.
  await mockFleet(page);
  await page.route(api("goals"), json(goals));
  await page.route(api("goals/[^/]+"), json(goal));
  await page.route(api("goals/[^/]+/events"), json(trajectory));
  await page.route(api("nodes"), json(fleet.slice(0, 2)));
  await page.route(api("node"), json({ id: "cloud" }));
  await page.route(api("node/tunnels"), (route) =>
    json(tunnelStats(new URL(route.request().url()).searchParams.get("range") || "1h", T0 / 1000))(route),
  );
  await page.route(api("tunnels"), json(tunnels));
  await page.route(api("tunnels/[^/]+"), json({ ...tunnels[0], requests: [] }));
  await page.route(api("routines"), json([routine]));
  await page.route(api("routines/9/history"), json([]));
  await page.route(api("services"), json([service]));
  await page.route(api("services/feed/logs"), json({ text: "tick", service }));
  await page.route(api("session"), json({ read: unlocked, expires_at: unlocked ? "2099-01-01T00:00:00Z" : null }));
  await page.route(api("iam/bindings"), json({ bindings: [] }));
  await page.route(api("stats/attention"), json(attention));
  await page.route(api("tokens"), json({ tokens: [], current: null, access: [] }));
  await page.route(api("owner/identities"), json({ identities: [] }));
  return { goal: goal.name, tunnel: tunnels[0].id };
}

/** Every view, every Stats tab, and each view's open item: a new view is measured without a change here. */
const cases: { name: string; path: (ids: { goal: string; tunnel: string }) => string; budget?: number; unlocked?: boolean }[] = [
  ...views.filter((v) => v !== "stats").map((v) => ({ name: v, path: () => `/${v}` })),
  ...statsTabs.map((t) => ({ name: `stats ${t}`, path: () => `/stats/${t}` })),
  { name: "a task", path: () => "/tasks/3" },
  { name: "a bot", path: () => "/bots/ops-bot" },
  { name: "a bot's settings", path: () => "/bots/ops-bot?tab=settings" },
  { name: "a node", path: () => "/nodes/cloud" },
  { name: "a node's metrics", path: () => "/nodes/cloud?ntab=metrics" },
  { name: "a node's runtimes", path: () => "/nodes/cloud?ntab=runtimes" },
  { name: "a routine", path: () => "/routines/9" },
  { name: "a service, its log locked", path: () => "/services/feed" },
  { name: "a service and its log", path: () => "/services/feed", unlocked: true, budget: LOG_TAIL },
  { name: "a tunnel", path: (ids) => `/tunnels/${ids.tunnel}` },
  { name: "a goal", path: (ids) => `/goals/${ids.goal}` },
];

for (const { name, path, budget = BUDGET, unlocked = false } of cases) {
  test(`idle: ${name} reads at most ${budget} times a minute`, async ({ page }) => {
    await page.clock.install({ time: T0 - 1000 });
    await page.clock.pauseAt(T0);
    const ids = await mockAll(page, unlocked);
    const feed = await scriptedFeed(page);
    const reads: string[] = [];
    const open = new Set<Request>();
    page.on("request", (r) => {
      const url = new URL(r.url());
      if (url.host !== "axe.test" || url.pathname === "/api/stream") return;
      open.add(r);
      if (r.method() === "GET") reads.push(url.pathname + url.search);
    });
    page.on("requestfinished", (r) => void open.delete(r));
    page.on("requestfailed", (r) => void open.delete(r));
    /** `ms` of the page's time, and what the page then asked. */
    const pass = async (ms: number) => {
      await page.clock.runFor(ms);
      // A read may cause the next one: until none is open.
      do {
        await expect.poll(() => open.size, { intervals: [5] }).toBe(0);
        await settlePage(page);
      } while (open.size);
    };
    const to = path(ids);
    await page.goto(`${to}${to.includes("?") ? "&" : "?"}server=http://axe.test`);
    await pass(500);
    await expect.poll(() => feed.stream.connected).toBe(1);
    feed.change();
    /** A minute of two idle nodes: a sample from each every 15 s, out of step. */
    const minute = async () => {
      for (let i = 0; i < 8; i++) {
        await pass(7500);
        feed.change("node_samples");
        await settlePage(page);
      }
    };
    await minute();
    expect(reads.length, "the view loaded").toBeGreaterThan(0);
    reads.length = 0;
    for (let i = 0; i < MINUTES; i++) await minute();
    const count = new Map<string, number>();
    for (const r of reads) count.set(r, (count.get(r) ?? 0) + 1);
    const each = [...count].map(([r, n]) => `${(n / MINUTES).toFixed(1)}/min ${r}`).join("\n");
    test.info().annotations.push({ type: "idle requests per minute", description: (reads.length / MINUTES).toFixed(1) });
    console.log(`idle ${name}: ${(reads.length / MINUTES).toFixed(1)}/min`);
    expect(reads.length / MINUTES, `${name}, idle, reads\n${each}`).toBeLessThanOrEqual(budget);
  });
}
