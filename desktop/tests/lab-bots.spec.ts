/**
 * Settings → Bots and the side panel's list in real Chromium, light and dark,
 * at a usual window and the smallest one: the list, a bot's page and each
 * page of it, New bot and the dialogs, with long names and long lists, and
 * nothing wider than the pane.
 */
import { expect, test, type Page } from "@playwright/test";

test.use({ actionTimeout: 5_000 });

const LONG = "team-research-assistant-for-planning";
const shots = process.env.AXE_LAB_SHOTS;
async function shot(page: Page, name: string) {
  await page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished.catch(() => null))));
  if (shots) await page.screenshot({ path: `${shots}/${name}.png` });
}

async function setup(page: Page, scheme: "dark" | "light", long: boolean) {
  await page.emulateMedia({ colorScheme: scheme });
  await page.goto("/");
  await page.getByTestId("hud-card").waitFor();
  await page.evaluate(
    ({ theme, LONG, long }) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { api } = (window as any).lab;
      const now = Date.now();
      const ago = (min: number) => new Date(now - min * 60_000).toISOString();
      const logins = [
        { method: "device", label: "web sign-in" },
        { method: "api_key", label: "API key" },
      ];
      const rt = (harness: string, name: string, more: object = {}) => ({ name, harness, state: "ok", pending: false, healthy: true, never_logged_in: false, last_failure: null, logins, login_providers: [], quota: null, in_use: 0, until: null, ...more });
      api.setProfiles({
        profiles: [{ id: "local-1", name: "This Mac", server: { mode: "local", dir: "/Users/alex/axe/server", listen: "127.0.0.1:8790" }, node: { enabled: true, dir: "/Users/alex/axe/node", hasKey: false }, client: {} }],
        activation: { activeId: "local-1", phase: "ready", server: "running", node: "running" },
        app: { ...api.profiles.app, theme },
      });
      api.nodes = [
        { name: "office-mini", state: "active", connected: true },
        { name: "studio-linux", state: "active", connected: true },
        ...(long ? [{ name: "build-machine-in-the-back-room-of-the-office", state: "active", connected: false }] : []),
      ];
      const bot = (name: string, more: object = {}) => ({ name, agent: "claude-1", state: "active", archived: false, live_run: null, allowed_nodes: ["node:office-mini"], ...more });
      api.bots = [
        bot("cos"),
        bot("ledger"),
        bot("harbor", { live_run: 11 }),
        bot("atlas", { agent: "claude-2", allowed_nodes: ["node:studio-linux"], live_run: 12 }),
        bot("scout", { state: "paused" }),
        bot("quill", { agent: "codex-1" }),
        bot("mason"),
        ...(long ? [bot(LONG, { live_run: 13 }), ...Array.from({ length: 14 }, (_, i) => bot(`helper-${i + 1}`))] : []),
        bot("juniper", { archived: true, state: "paused", archived_at: ago(60 * 24 * 9) }),
        bot("old-reports", { archived: true, state: "paused", archived_at: ago(60 * 24 * 40) }),
      ];
      const chat = (id: number, name: string, more: object = {}) => ({ id, kind: "direct", title: null, bot_wake: "always", created_at: ago(9999), updated_at: ago(id * 3), last_seq: 1, unread: 0, members: [{ principal: "owner", read_seq: 1 }, { principal: `bot:${name}`, read_seq: 1 }], last_message: { id: 1, seq: 1, sender: "owner", text: "Hello", created_at: ago(5) }, ...more });
      api.chats = api.bots.filter((b: { archived: boolean; name: string }) => !b.archived && b.name !== "mason").map((b: { name: string }, i: number) => chat(i + 1, b.name));
      api.runtimesExtra = { managed: true, clis: {} };
      api.nodeRuntimes.set("office-mini", [
        rt("claude-code", "claude-1", { in_use: 1 }),
        rt("codex", "codex-1", { state: "needs_login", healthy: false }),
        rt("pi", "pi-1"),
        ...(long ? Array.from({ length: 7 }, (_, i) => rt("codex", `codex-${i + 2}`, { display_name: `Shared account of the research and planning team, number ${i + 2}` })) : []),
      ]);
      api.nodeRuntimes.set("studio-linux", [rt("claude-code", "claude-2"), rt("claude-code", "claude-1")]);
      if (long) api.nodeRuntimes.set("build-machine-in-the-back-room-of-the-office", [rt("claude-code", "claude-1")]);
      api.botRuns = [
        { id: 11, source: "bot", bot: "harbor", context: "axe_chat:3", live: true, started_at: ago(6), node: "office-mini" },
        { id: 12, source: "bot", bot: "atlas", context: "background", live: true, started_at: ago(14), node: "studio-linux" },
      ];
      const about = {
        identity: "Runs the web shop: orders, stock and questions from customers.\n\nIt answers in the customer's language and keeps the stock list true.",
        conduct: "Asks before any refund.\nNever changes a price by itself.",
        labels: long ? ["shop", "web", "customers-in-the-north", ...Array.from({ length: 24 }, (_, i) => `label-${i + 1}`)] : ["shop", "web"],
        repos: ["web-shop"],
        backup: "codex-1",
        telegram: { state: "active" },
      };
      api.botDetails.set("harbor", about);
      api.botDetails.set(LONG, { ...about, identity: "Everything about planning ".repeat(60) });
      const at = { created_at: ago(9999), updated_at: ago(9) };
      for (const n of ["harbor", LONG]) {
        api.goals.push({ id: 1, name: "orders-same-day", state: "active", owner: `bot:${n}`, intent: "Every order leaves the same day", deadline: null, budget_cost_week: null, budget_attention_week: null, bots: [n], ...at });
        for (const s of ["shop-site", "stock-sync"]) api.services.push({ name: `${s}-${n}`, bot: n, home: "", enabled: true, status: { state: "running", restarts: 0, failures: 0 }, command: "true", restart: "always", node: "office-mini", ...at });
        api.routines.push({ id: 1, name: "evening-count", cron: "0 18 * * *", timezone: "UTC", title: "Count the stock", owner: `bot:${n}`, labels: [], enabled: true, archived: false, next_at: Math.floor(new Date().setHours(23, 55, 0, 0) / 1000), latest_task: null, ...at });
      }
      api.stats.set("cost", { total: { cost: 40, runs: 9, known_runs: 9, unknown_runs: 0 }, breakdowns: { bot: [{ key: "harbor", cost: 12.4, runs: 5 }, { key: LONG, cost: 12000.4, runs: 5 }] } });
      api.emit({ type: "topics_changed", seq: 1, topics: ["bots", "node", "runtimes", "chats"] });
    },
    { theme: scheme, LONG, long },
  );
}

async function openBots(page: Page) {
  await page.getByRole("button", { name: /^Profile: / }).click();
  await page.getByRole("menuitem", { name: "Settings" }).click();
  await page.getByTestId("settings").getByRole("button", { name: "Bots", exact: true }).click();
  await expect(page.getByTestId("bots").locator('[data-bot="harbor"]')).toBeVisible();
}

/** Nothing sticks out sideways, and each button and field is inside the pane. */
async function fits(page: Page) {
  const out = await page.getByTestId("bots").evaluate((pane) => {
    const box = pane.getBoundingClientRect();
    const wide = [...pane.querySelectorAll<HTMLElement>("*")].filter((e) => e.scrollWidth > e.clientWidth + 1 && getComputedStyle(e).overflowX !== "hidden" && getComputedStyle(e).display !== "inline" && !(e instanceof SVGElement) && !e.closest("[aria-hidden]"));
    const off = [...pane.querySelectorAll("button, input, textarea")].filter((e) => {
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
  ] as const) {
    const name = (what: string) => `bots-${what}-${size}-${scheme}`;
    test(`${scheme}, ${size} window: the list, a bot's pages and New bot`, async ({ page }) => {
      test.setTimeout(90_000);
      await page.setViewportSize({ width, height });
      const long = size === "smallest";
      const who = long ? LONG : "harbor";
      await setup(page, scheme, long);
      await openBots(page);
      const pane = page.getByTestId("bots");
      const heading = pane.getByRole("heading", { level: 2 });
      if (!long) {
        const rail = page.getByRole("navigation", { name: "Settings sections" });
        expect.soft(await rail.evaluate((e) => e.scrollHeight - e.clientHeight)).toBeLessThanOrEqual(0);
      }
      await fits(page);
      await shot(page, name("list"));
      await pane.getByRole("button", { name: `Actions for ${who}` }).click();
      await expect(page.getByRole("menuitem", { name: "Archive…" })).toBeInViewport({ ratio: 1 });
      await shot(page, name("list-menu"));
      await page.keyboard.press("Escape");

      await pane.locator(`[data-bot="${who}"] [data-control="bot-open"]`).click();
      await expect(heading).toHaveText(who);
      await expect(pane.getByText("Runs the web shop").or(pane.getByText("Everything about planning")).first()).toBeAttached();
      await fits(page);
      await shot(page, name("detail"));
      for (const part of ["runtime", "backup", "nodes", "identity", "conduct", "labels", "repos", "telegram"]) {
        await pane.locator(`[data-part="${part}"]`).click();
        await expect(heading).not.toHaveText(who);
        await fits(page);
        await shot(page, name(part));
        if (part === "nodes") {
          await pane.getByRole("radio", { name: "Lives on studio-linux" }).click();
          await pane.getByRole("button", { name: "Move…" }).click();
          await expect(page.getByRole("alertdialog")).toBeVisible();
          await shot(page, name("move"));
          await page.getByRole("button", { name: "Cancel" }).click();
        }
        if (part === "identity") {
          await pane.getByRole("textbox", { name: "Identity" }).fill("Runs the web shop and the market stall.");
          await page.evaluate((who) => {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const { api } = (window as any).lab;
            api.botDetails.get(who).identity = "Runs the web shop, by itself on Sundays.";
            api.emit({ type: "topics_changed", seq: 2, topics: ["bots"] });
          }, who);
          await expect(pane.getByTestId("bot-text-changed")).toBeVisible();
          await fits(page);
          await shot(page, name("changed"));
          await pane.getByRole("button", { name: "Use that one" }).click();
        }
        await pane.getByRole("button", { name: who, exact: true }).click();
        await expect(heading).toHaveText(who);
      }
      await pane.getByRole("button", { name: "Pause", exact: true }).click();
      await expect(page.getByRole("alertdialog")).toBeVisible();
      await shot(page, name("pause"));
      await page.getByRole("button", { name: "Cancel" }).click();
      await pane.getByRole("button", { name: "Bots", exact: true }).click();

      await pane.getByRole("button", { name: /^Archived/ }).click();
      await fits(page);
      await shot(page, name("archived"));
      await pane.getByRole("button", { name: "Bots", exact: true }).click();

      await pane.getByRole("button", { name: "+ New bot" }).click();
      await pane.getByRole("textbox", { name: "Name" }).fill("juno");
      await pane.getByRole("textbox", { name: "What is it for?" }).fill("Runs the newsletter");
      await fits(page);
      await shot(page, name("new"));
      await pane.getByRole("button", { name: "Bots", exact: true }).click();

      await page.evaluate(() => (window as unknown as { lab: { api: { setConn(c: unknown): void } } }).lab.api.setConn({ status: "offline" }));
      await expect(pane.getByTestId("bots-offline")).toBeVisible();
      await shot(page, name("offline"));
    });

    test(`${scheme}, ${size} window: the side panel and the menu under a bot's name`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      const long = size === "smallest";
      await setup(page, scheme, long);
      const full = page.locator('[data-testid="hud"][data-form="full"]');
      if (!(await full.count())) await page.keyboard.press("ControlOrMeta+Shift+B");
      await expect(full).toBeVisible();
      const rail = page.getByTestId("chat-rail");
      // The smallest window starts with the list closed, over the chat once open.
      if (long) await page.getByTestId("chat-list-toggle").click();
      await expect(rail.getByText("Paused")).toBeVisible();
      const row = rail.locator('[data-has-menu]', { has: page.getByTitle("harbor", { exact: true }) });
      await row.hover();
      await shot(page, name("panel-hover"));
      await row.getByRole("button", { name: "Actions for harbor" }).click();
      await expect(page.getByRole("menuitem", { name: "Archive…" })).toBeInViewport({ ratio: 1 });
      await shot(page, name("panel-menu"));
      await page.getByRole("menuitem", { name: "Settings" }).click();
      await expect(page.getByTestId("bots").getByRole("heading", { level: 2 })).toHaveText("harbor");
      await page.getByRole("button", { name: "Close", exact: true }).last().click();
      await expect(page.getByTestId("settings")).toHaveCount(0);

      // The chat at the side, without the list.
      const side = page.locator('[data-testid="hud"][data-form="side"]');
      if (!(await side.count())) await page.keyboard.press("ControlOrMeta+Shift+B");
      await expect(side).toBeVisible();
      await page.getByRole("button", { name: /^Switch chat/ }).click();
      await expect(page.getByTestId("bot-rows").getByRole("button", { name: "Archive…" })).toBeInViewport({ ratio: 1 });
      await shot(page, name("switcher"));
    });
  }
