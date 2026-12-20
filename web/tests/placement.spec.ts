import { test, expect, type Page, type Route } from "@playwright/test";
import { taskListAnswer, tasks } from "./fixtures";
import { bot as botDetail } from "./bots-fixture";
import { mockFleet, placedBots, runtimesOf } from "./nodes-fixture";

// Multi-node phase 3 (task 4143; store doc
// harvis/docs/decisions/axe-multi-node-affinity-dispatch.md §2.4, §6.2):
// read-only two-stage placement in the portal (owner msg #5412: display
// only, no controls, no CLI hints). A bot allowed on two nodes (`mac`
// offline, `vm` live under a generated id with its host name) shows its
// allowed nodes in order, the nodes its next wake tries and where it runs
// now; tasks show `pinned ?? requested ?? auto` and `waiting for <node>`;
// Rules show On nodes and node= keys. Synthetic fixtures only.
const server = "server=http://axe.test";
const VM = "6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b";
const cors = { "Access-Control-Allow-Origin": "*" };
const reply = (route: Route, json: unknown, status = 200) => route.fulfill({ status, json, headers: cors });
const iso = (msAgo: number) => new Date(Date.now() - msAgo).toISOString();

const nodes = [
  { name: "mac", state: "active", connected: false, last_seen_at: iso(20 * 60e3), bots: ["ops-bot", "watch-bot"], archived_bots: [], os: "darwin", arch: "arm64", labels: ["local"], host: "mac" },
  { name: VM, state: "active", connected: true, last_seen_at: iso(2e3), bots: ["ops-bot"], archived_bots: [], os: "linux", arch: "amd64", labels: ["remote"], host: "vm" },
];
const bots = placedBots.map((b) =>
  b.name === "ops-bot"
    ? { ...b, node: "node:mac", allowed_nodes: ["node:mac", `node:${VM}`] }
    : { ...b, node: "node:mac", allowed_nodes: ["node:mac"] },
);
const rules = [
  { id: 5, match: { bot: "ops-bot" }, use: [], on: ["node:mac", "label:remote"], priority: 0, created_at: iso(5e6) },
  { id: 6, match: { bot: "ops-bot", node: `node:${VM}` }, use: [{ harness: "codex", model: "gpt-5", effort: "medium" }], priority: 10, created_at: iso(5e6) },
  { id: 7, match: {}, use: [{ harness: "claude-code", model: "sonnet", effort: "medium" }], priority: 99, created_at: iso(5e6) },
];
const cand = (node: string, state: string, healthy: boolean | null = true) => ({ node, state, mode: "push", healthy });
const botStage1 = {
  allowed: ["node:mac", `node:${VM}`],
  rule: "rule:5 (bot=ops-bot)",
  on: ["node:mac", "label:remote"],
  candidates: [cand("node:mac", "offline", null), cand(`node:${VM}`, "live")],
  held: false,
  chosen: `node:${VM}`,
};
/** Tasks of the fixture: #4 pinned to the offline mac, #5 auto, #3 pinned to vm, #8 requested vm. */
type Placed = (typeof tasks)[number] & { owner: string; pinned_node?: string; requested_node?: string };
const placedTasks: Placed[] = tasks.map((t): Placed => {
  const owner = t.id % 2 ? "bot:watch-bot" : "bot:ops-bot";
  if (t.id === 4) return { ...t, owner: "bot:ops-bot", pinned_node: "node:mac" };
  if (t.id === 5) return { ...t, owner: "bot:ops-bot" };
  if (t.id === 3) return { ...t, owner: "bot:ops-bot", pinned_node: `node:${VM}` };
  if (t.id === 1) return { ...t, owner: "bot:ops-bot", requested_node: `node:${VM}` };
  return { ...t, owner };
});
function taskStage1(id: number) {
  const t = placedTasks.find((x) => x.id === id)!;
  const allowed = t.owner === "bot:ops-bot" ? botStage1.allowed : ["node:mac"];
  const only = t.pinned_node ?? t.requested_node;
  if (only)
    return {
      allowed,
      ...(t.pinned_node ? { pinned: t.pinned_node } : { requested: only }),
      candidates: [cand(only, only === "node:mac" ? "offline" : "live")],
      held: !!t.pinned_node,
      chosen: only === "node:mac" ? null : only,
    };
  return t.owner === "bot:ops-bot" ? botStage1 : { allowed, candidates: [cand("node:mac", "offline")], held: false, chosen: null };
}

// vm's runtimes, as `GET /api/runtimes?node=` reports them.
runtimesOf[VM] = runtimesOf.cloud;

async function mockPlacement(page: Page) {
  const writes = await mockFleet(page);
  const configs: string[] = [];
  await page.route(/^http:\/\/axe\.test\/api\/nodes(\?.*)?$/, (route) => reply(route, nodes));
  await page.route(/^http:\/\/axe\.test\/api\/bots(\?.*)?$/, (route) => reply(route, bots));
  await page.route(/^http:\/\/axe\.test\/api\/bots\/[^/?]+(\?.*)?$/, (route) => {
    const name = decodeURIComponent(new URL(route.request().url()).pathname.split("/")[3]);
    const b = bots.find((x) => x.name === name)!;
    return reply(route, { ...botDetail, ...b, id: name === "ops-bot" ? 1 : 2 });
  });
  await page.route(/^http:\/\/axe\.test\/api\/rules(\?.*)?$/, (route) => reply(route, rules));
  await page.route(/^http:\/\/axe\.test\/api\/bots\/ops-bot\/contexts(\?.*)?$/, (route) =>
    reply(route, [
      { context_key: "telegram:42", channel: "telegram", home: true, session_node: `node:${VM}`, last_node: `node:${VM}` },
      { context_key: "axe_chat:7", channel: "axe_chat", label: "Design chat", session_node: "node:mac", last_node: "node:mac" },
    ]),
  );
  await page.route(/^http:\/\/axe\.test\/api\/runtime-config(\?.*)?$/, (route) => {
    const url = new URL(route.request().url());
    configs.push(url.search);
    const task = url.searchParams.get("task");
    const stage1 = task ? taskStage1(Number(task)) : botStage1;
    return reply(route, { layers: [], config: {}, node: stage1.chosen ?? stage1.candidates[0]?.node, on_node: {}, stage1 });
  });
  await page.route(/^http:\/\/axe\.test\/api\/tasks(\?.*)?$/, (route) => reply(route, taskListAnswer(new URL(route.request().url()), placedTasks)));
  await page.route(/^http:\/\/axe\.test\/api\/tasks\/\d+$/, (route) => {
    const id = Number(new URL(route.request().url()).pathname.split("/")[3]);
    return reply(route, placedTasks.find((t) => t.id === id));
  });
  return { writes, configs };
}

for (const theme of ["light", "dark"])
  test(`a multi-node bot's placement is read-only ${theme}`, async ({ page }, info) => {
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.addInitScript((t) => localStorage.setItem("axe-theme", t), theme);
    const { writes } = await mockPlacement(page);
    await page.goto(`/bots/ops-bot?${server}&tab=settings`);
    const card = page.locator('section[aria-label="Placement"]');
    await expect(card).toContainText("2 allowed nodes");
    const allowed = card.getByRole("list", { name: "Allowed nodes" });
    await expect(allowed.getByRole("listitem")).toHaveText(["macoffline", "vmlive"]);
    // The generated id never shows where a host name exists.
    await expect(card).not.toContainText(VM);
    const tries = card.getByRole("list", { name: "Next wake tries" });
    await expect(tries.getByRole("listitem")).toHaveText(["macoffline", "vmlivenow"]);
    await expect(tries.locator('[aria-current="true"]')).toHaveAttribute("data-node", VM);
    await expect(card).toContainText("rule 5 (bot=ops-bot) · on mac, label:remote");
    await expect(card.locator('dl[aria-label="Node placement"]')).toContainText("Runs now onvm");
    const last = card.getByRole("list", { name: "Last node by context" });
    await expect(last.locator('[data-context="telegram:42"]')).toContainText("Owner Telegram chat vm");
    await expect(last.locator('[data-context="axe_chat:7"]')).toContainText("Design chat mac");
    // Display only: no controls, no CLI hints.
    await expect(card.getByRole("button")).toHaveCount(0);
    await expect(card.getByRole("combobox")).toHaveCount(0);
    await expect(card).not.toContainText("axe ");
    await card.screenshot({ path: info.outputPath(`bot-placement-${theme}.png`) });
    expect(writes).toEqual([]);
  });

test("a one-node bot keeps its move card", async ({ page }) => {
  await mockPlacement(page);
  await page.goto(`/bots/watch-bot?${server}&tab=settings`);
  const card = page.locator('section[aria-label="Placement"]');
  await expect(card.getByRole("combobox", { name: "Pinned node" })).toBeVisible();
  await expect(card.getByRole("list", { name: "Allowed nodes" })).toHaveCount(0);
});

for (const theme of ["light", "dark"])
  test(`tasks show their node and wait for an offline pinned node ${theme}`, async ({ page }, info) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.addInitScript((t) => localStorage.setItem("axe-theme", t), theme);
    const { configs } = await mockPlacement(page);
    await page.goto(`/tasks?${server}&state=all`);
    await expect(page.getByRole("group", { name: "Filter by node" })).toBeVisible();
    const cell = (id: number) => page.locator(`#task-${id} td[data-label="Node"]`);
    await expect(cell(4)).toHaveText("waiting for mac");
    await expect(cell(3)).toHaveText("vm");
    await expect(cell(1)).toHaveText("vm");
    await expect(cell(5)).toHaveText("auto");
    await expect(cell(7)).toHaveText("mac");
    // The list reads no placement: that is the open task's.
    expect(configs).toEqual([]);
    await page.screenshot({ path: info.outputPath(`tasks-node-${theme}.png`) });
    // A pinned task held on its offline node.
    await page.goto(`/tasks?${server}&state=all&task=4`);
    const fact = page.locator("#task-detail [data-placement]");
    await expect(fact).toHaveAttribute("data-placement", "pinned");
    await expect(fact).toContainText("mac");
    await expect(fact).toContainText("pinned");
    await expect(fact).toContainText("waiting for mac");
    await page.screenshot({ path: info.outputPath(`task-pinned-${theme}.png`) });
    // An auto task: the candidates and the one picked now.
    await page.goto(`/tasks?${server}&state=all&task=5`);
    await expect(fact).toHaveAttribute("data-placement", "auto");
    await expect(fact).toContainText("picked at dispatch");
    const chain = fact.getByRole("list", { name: "Candidate nodes" });
    await expect(chain.getByRole("listitem")).toHaveText(["macoffline", "vmlivenow"]);
    await expect(fact).not.toContainText("waiting");
    await page.locator("#task-detail").screenshot({ path: info.outputPath(`task-auto-${theme}.png`) });
    expect(configs).toContain("?task=5");
  });

for (const theme of ["light", "dark"])
  test(`rules show On nodes and node keys ${theme}`, async ({ page }, info) => {
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.addInitScript((t) => localStorage.setItem("axe-theme", t), theme);
    await mockPlacement(page);
    await page.goto(`/settings?${server}`);
    const rulesCard = page.locator('section[aria-label="Rules"]');
    const row = (id: number) => rulesCard.locator(`tr[data-rule="${id}"]`);
    await expect(row(5).getByRole("list", { name: "Rule 5 nodes in order" }).getByRole("listitem")).toHaveText(["mac", "label:remote"]);
    await expect(row(5)).toContainText("Orders nodes only");
    await expect(row(6)).toContainText("bot=ops-bot node=vm");
    await expect(row(6)).not.toContainText(VM);
    await expect(row(7)).toContainText("Any bot's nodes");
    await expect(rulesCard).not.toContainText("axe rule");
    await rulesCard.screenshot({ path: info.outputPath(`rules-on-nodes-${theme}.png`) });
  });

test("a node lists the bots allowed on it", async ({ page }) => {
  await mockPlacement(page);
  await page.goto(`/nodes/${VM}?${server}`);
  const section = page.locator("#node-detail").getByRole("region", { name: "Allowed bots" });
  await expect(section).toContainText("Allowed bots (1)");
  await expect(section).toContainText("ops-bot");
});
