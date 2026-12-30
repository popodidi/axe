/**
 * Settings → Routing in real Chromium, light and dark, at a usual window and
 * the smallest one: the list, a bot's page and its choice, adding and
 * changing a rule, checking a task and the question before one is removed,
 * with long names and long lists, nothing wider than the pane, and what the
 * window says while its server is away.
 */
import { expect, test, type Page } from "@playwright/test";

test.use({ actionTimeout: 5_000 });

const LONG = "planning-assistant-for-the-whole-research-team";
const LABEL = "quarterly-report-for-the-planning-team-of-the-second-office";
const shots = process.env.AXE_LAB_SHOTS;
async function shot(page: Page, name: string) {
  await page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished.catch(() => null))));
  if (shots) await page.screenshot({ path: `${shots}/${name}.png` });
}

async function setup(page: Page, scheme: "dark" | "light", long: boolean) {
  await page.emulateMedia({ colorScheme: scheme });
  await page.goto("/");
  await page.getByTestId("hud-card").waitFor({ timeout: 20_000 });
  await page.evaluate(
    ({ theme, LONG, LABEL, long }) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { api } = (window as any).lab;
      api.setProfiles({ ...api.profiles, app: { ...api.profiles.app, theme } });
      api.nodes = [
        { name: "office", state: "active", connected: true },
        { name: "studio", state: "active", connected: true },
      ];
      const rt = (harness: string, name: string, more: object = {}) => ({ name, harness, state: "ok", pending: false, healthy: true, never_logged_in: false, last_failure: null, logins: [{ method: "api_key", label: "API key" }], login_providers: [], quota: null, in_use: 0, until: null, ...more });
      const shared = "Shared account of the planning team in the second office";
      const all = [rt("claude-code", "claude-1"), rt("codex", "codex-1"), rt("antigravity", "antigravity-1", { state: "needs_login", healthy: false }), ...(long ? [rt("codex", "codex-2", { display_name: shared })] : [])];
      for (const n of ["office", "studio"]) api.nodeRuntimes.set(n, all);
      const on = (name: string, agent: string) => ({ name, agent, state: "active", archived: false, live_run: null, allowed_nodes: ["node:office"] });
      const helpers = long ? Array.from({ length: 14 }, (_, i) => `helper-${i + 1}`) : [];
      const names = [long ? LONG : "cos", "harbor", "atlas", "scout", ...helpers];
      api.bots = names.map((n, i) => on(n, i % 2 ? "codex-1" : "claude-1"));
      const use = (...list: string[]) => list.map((harness) => ({ harness }));
      let id = 0;
      const rule = (match: object, list: object[], more: object = {}) => ({ id: ++id, match, use: list, priority: 0, created_at: "2026-01-05T08:00:00Z", ...more });
      api.rules = [
        rule({}, use("claude-1", "codex-1")),
        rule({ label: "writing" }, use("antigravity-1")),
        rule({ label: "deep-review" }, [{ harness: "claude-1", model: "opus", effort: "high" }, { harness: "codex-1" }]),
        ...names.map((n, i) => rule({ bot: n }, i % 2 ? use("codex-1", "claude-1") : use("claude-1", "codex-1"))),
        rule({ bot: names[0], channel: "telegram" }, use("codex-1")),
        ...(long ? [rule({ label: LABEL, repo: "the-shop-and-its-warehouse-and-delivery" }, use("codex-2", "claude-1", "antigravity-1", "codex-1")), ...Array.from({ length: 12 }, (_, i) => rule({ label: `label-${i + 1}` }, use("codex-1")))] : []),
      ];
      const tuple = (runtime: string, status: string, more: object = {}) => ({ tuple: `office/${runtime}`, node: "node:office", runtime, entry: runtime, status, chosen: false, ...more });
      const own = api.rules.find((r: { match: { bot?: string } }) => r.match.bot === names[0]);
      api.placements.set(`bot:${names[0]}`, { chosen: "office/codex-1", plan: { allowed: ["node:office"] }, tuples: [tuple("claude-1", "out", { why: "limited until 18:00" }), tuple("codex-1", "live", { chosen: true })], layers: { rule: own }, channel_rules: ["channel=telegram"] });
      const task = (n: number, title: string) => api.tasks.set(n, { id: n, title, state: "pending", labels: ["writing"], repos: [], owner: "bot:harbor", runs: 0, created_at: "2026-01-05T08:00:00Z", updated_at: "2026-01-05T08:00:00Z" });
      task(41, long ? "Write the letter about the opening hours in spring to everyone who asked for it at the counter" : "Write the spring letter");
      task(42, "Count the stock");
      api.placements.set("task:41", { chosen: null, plan: {}, tuples: [tuple("antigravity-1", "out", { why: "needs login" })], layers: { rule: api.rules[1] }, unplaced: { then: "wait" } });
      api.emit({ type: "topics_changed", seq: 1, topics: ["bots", "node", "runtimes", "tasks"] });
    },
    { theme: scheme, LONG, LABEL, long },
  );
}

const pane = (page: Page) => page.getByTestId("routing");

/** Nothing sticks out sideways, and each button and field is inside the pane. */
async function fits(page: Page) {
  const out = await pane(page).evaluate((pane) => {
    const box = pane.getBoundingClientRect();
    const wide = [...pane.querySelectorAll<HTMLElement>("*")].filter((e) => e.scrollWidth > e.clientWidth + 1 && !["hidden", "auto"].includes(getComputedStyle(e).overflowX) && getComputedStyle(e).display !== "inline" && !(e instanceof SVGElement) && !e.closest("[aria-hidden]"));
    const off = [...pane.querySelectorAll("button, input")].filter((e) => {
      const b = e.getBoundingClientRect();
      return b.width > 0 && (b.right > box.right + 1 || b.left < box.left - 1);
    });
    return [...wide, ...off].map((e) => `${e.tagName}.${e.className} ${e.textContent?.slice(0, 40)}`);
  });
  expect.soft(out).toEqual([]);
}

for (const scheme of ["dark", "light"] as const)
  for (const [size, width, height] of [
    ["usual", 1160, 830],
    ["smallest", 560, 480],
  ] as const)
    test(`${scheme}, ${size} window: the rules, a bot, a task, adding and removing`, async ({ page }) => {
      test.setTimeout(90_000);
      const name = (what: string) => `routing-${what}-${size}-${scheme}`;
      await page.setViewportSize({ width, height });
      const long = size === "smallest";
      const who = long ? LONG : "cos";
      await setup(page, scheme, long);
      await page.getByRole("button", { name: /^Profile: / }).click();
      await page.getByRole("menuitem", { name: "Settings" }).click();
      await page.getByTestId("settings").getByRole("button", { name: "Routing", exact: true }).click();
      const routing = pane(page);
      const heading = routing.getByRole("heading", { level: 2 });
      const press = (label: string | RegExp) => routing.getByRole("button", { name: label, exact: typeof label === "string" }).click();
      const pick = async (box: string, option: RegExp) => {
        await routing.getByRole("combobox", { name: box }).click();
        await page.getByRole("option", { name: option }).first().click();
      };
      await expect(routing.locator(`[data-bot="${who}"]`)).toContainText("Codex 1");
      await fits(page);
      await shot(page, name("list"));
      // A bot's line starts where a rule's does.
      const left = (at: string) => routing.locator(at).first().evaluate((e) => Math.round(e.getBoundingClientRect().left));
      expect(await left("[data-bot] span span")).toBe(await left("[data-rule] span span"));
      if (long) {
        const rail = page.getByRole("navigation", { name: "Settings sections" });
        await expect(rail.getByRole("button", { name: "Routing" })).toBeInViewport({ ratio: 1 });
        await press("Show all 18 bots");
        await fits(page);
      }
      await routing.getByRole("button", { name: /^Check a task/ }).scrollIntoViewIfNeeded();
      await shot(page, name("list-below"));

      await routing.locator(`[data-bot="${who}"] button`).click();
      await expect(heading).toHaveText(who);
      await expect(routing.getByTestId("routing-explain")).toContainText("own choice");
      await fits(page);
      await shot(page, name("bot"));
      await press(/^Runtime/);
      await fits(page);
      await shot(page, name("choice"));
      await press(who);
      await press("Routing");

      await press(/^Check a task/);
      await fits(page);
      await shot(page, name("check"));
      await routing.locator('[data-task="41"] button').click();
      await expect(routing).toContainText("so it waits until one can");
      await fits(page);
      await shot(page, name("task"));
      await press("Check a task");
      await press("Routing");

      await press("+ Add rule");
      await routing.getByRole("textbox", { name: "Label" }).fill(long ? LABEL : "writing");
      await pick("Choose a runtime", /^Antigravity 1/);
      await fits(page);
      await shot(page, name("add-warning"));
      await pick("Add a fallback", long ? /^Shared account/ : /^Codex 1/);
      await fits(page);
      await shot(page, name("add"));
      await press("Routing");

      await press("Actions for the rule for Label writing");
      await expect(page.getByRole("menuitem")).toHaveText(["Change…", "Remove…"]);
      await shot(page, name("menu"));
      await page.getByRole("menuitem", { name: "Remove…" }).click();
      await expect(page.getByRole("alertdialog").getByRole("button", { name: "Remove rule" })).toBeInViewport({ ratio: 1 });
      await shot(page, name("remove"));
      await page.getByRole("alertdialog").getByRole("button", { name: "Cancel" }).click();

      await page.evaluate(() => (window as unknown as { lab: { api: { setConn(c: unknown): void } } }).lab.api.setConn({ status: "offline" }));
      await expect(routing.getByTestId("routing-offline")).toBeVisible();
      await routing.getByTestId("routing-offline").scrollIntoViewIfNeeded();
      await shot(page, name("offline"));
    });
