import { test, expect, type Page, type Route } from "@playwright/test";
import { mockDesk } from "./fixtures";
import { openView } from "./nav";

// Progressive setup (design §3.6, task 2996): the get-started checklist in
// Settings (task 3031; option A since task 3495: each step once, progress,
// one next step, one line when done), the dashboard's quiet hint
// to it on first onboarding only, and the prompts at the point of use (a pending task waiting for a runtime, a
// routine with no runtime). Synthetic fixtures only.
type Step = { id: string; state: string; needs?: string[]; unlocks?: string[]; detail?: string };

async function mockSetup(page: Page) {
  const st = {
    runtime: { id: "runtime", state: "todo", unlocks: ["run tasks", "routines", "bots"], detail: "connect Claude or Codex" } as Step,
    dismissed: [] as string[],
    done: false,
    botDone: false,
    calls: [] as { method: string; path: string; body: unknown }[],
  };
  const steps = (): Step[] => st.done ? ["node", "runtime", "bot", "channel"].map((id) => ({ id, state: "done", detail: id === "channel" ? "tn-cos (@tn_cos_bot), axe-os (@axe_os_bot), rake-quant (@rake_quant_bot)" : undefined })) : [
    { id: "node", state: "done", detail: "node online" },
    st.runtime,
    st.botDone ? { id: "bot", state: "done", detail: "cos" } : { id: "bot", state: "todo", unlocks: ["tasks, routines and services (each owned by a bot)", "agent that works on its own"], detail: "create the first bot: `axe bot add cos` (cos, chief of staff, is the suggested name)" },
    st.botDone
      ? { id: "channel", state: "todo", unlocks: ["chat from Telegram"], detail: "connect Telegram to a bot (optional)" }
      : { id: "channel", state: "blocked", needs: ["bot"], unlocks: ["chat from Telegram"] },
  ];
  const cors = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, DELETE",
    "Access-Control-Allow-Headers": "Content-Type",
  };
  const reply = (route: Route, json: unknown, status = 200) => route.fulfill({ status, json, headers: cors });
  await mockDesk(page);
  await page.route(/^http:\/\/axe\.test\/api\/(setup|routines)(\/.*)?(\?.*)?$/, async (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
    if (path === "/api/routines") return reply(route, []);
    if (req.method() !== "GET") st.calls.push({ method: req.method(), path, body: req.postData() ? JSON.parse(req.postData()!) : null });
    if (path === "/api/setup/dismissals" && req.method() === "POST") st.dismissed = ["start_panel"];
    if (path === "/api/setup/dismissals/start_panel" && req.method() === "DELETE") st.dismissed = [];
    return reply(route, { steps: steps(), dismissed: st.dismissed });
  });
  return st;
}

const hint = (page: Page) => page.getByRole("note", { name: "Getting started" });

test("the checklist is in Settings, and the hint shows on a fresh install until Settings is opened", async ({ page }, info) => {
  const st = await mockSetup(page);
  await page.goto("/tasks?server=http://axe.test");
  await expect(page.getByRole("region", { name: "Tasks" })).toBeVisible();
  // One quiet line, no panel over the work.
  await expect(hint(page)).toHaveText(/New here\? The get-started checklist is in\s*Settings/);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Get started" })).toHaveCount(0);
  await page.screenshot({ path: info.outputPath("hint.png") });
  // It follows the owner across views until Settings is opened.
  await openView(page, "Bots");
  await expect(hint(page)).toBeVisible();
  await hint(page).getByRole("button", { name: "Settings" }).click();
  await expect(page).toHaveURL(/\/settings\?server=[^&]+&section=start$/);
  await expect(page.locator("#settings-start")).toBeFocused();
  // The checklist (task 3495, option A): each step once, the bot before
  // the runtime, a progress bar and one next step with what it unlocks.
  const panel = page.getByRole("region", { name: "Get started" });
  await expect(panel.locator("[data-step]")).toHaveCount(4);
  expect(await panel.locator("[data-step]").evaluateAll((l) => l.map((e) => e.getAttribute("data-step")))).toEqual([
    "node",
    "bot",
    "runtime",
    "channel",
  ]);
  await expect(panel.getByTestId("setup-count")).toHaveText("1 of 4 done");
  await expect(panel.getByRole("progressbar", { name: "Setup progress" })).toHaveAttribute("aria-valuenow", "1");
  const next = panel.locator("[data-next]");
  await expect(next).toHaveCount(1);
  await expect(next).toHaveAttribute("data-step", "bot");
  await expect(next).toContainText("Next step");
  await expect(next).toContainText("Unlocks tasks, routines and services (each owned by a bot) and agent that works on its own");
  await expect(next.getByRole("button", { name: "Create a bot" })).toBeVisible();
  await expect(panel.locator("[data-step=runtime]")).toContainText("Connect a runtime");
  await expect(panel.locator("[data-step=runtime]")).toContainText("Connect Claude or Codex");
  await expect(panel.locator("[data-step=channel]")).toHaveAttribute("data-state", "blocked");
  await expect(panel.locator("[data-step=channel]")).toContainText("After create a bot");
  await expect(panel.locator("[data-step=node]")).toHaveAttribute("data-state", "done");
  // No CLI hint (owner pref #5412): the server's `axe bot add cos` is the terminal's.
  await expect(panel).not.toContainText("axe ");
  await expect(panel).toContainText("Suggested first bot: cos");
  await expect(page.getByRole("heading", { name: "Runtimes", level: 3 })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Owner", level: 3 })).toBeVisible();
  await page.screenshot({ path: info.outputPath("settings.png"), fullPage: true });
  // Opening Settings ended the hint for this axe, stored on the server.
  await expect
    .poll(() => st.calls)
    .toContainEqual({ method: "POST", path: "/api/setup/dismissals", body: { id: "start_panel" } });
  await openView(page, "Tasks");
  await expect(page.getByRole("region", { name: "Tasks" })).toBeVisible();
  await expect(hint(page)).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole("region", { name: "Tasks" })).toBeVisible();
  await expect(hint(page)).toHaveCount(0);
  // The runtime step opens the Add runtime dialog; with no runtime list
  // from this node it goes to the Runtimes section instead.
  await openView(page, "Settings");
  await panel.locator("[data-step=runtime]").getByRole("button", { name: "Set up" }).click();
  await expect(page).toHaveURL(/\/settings\?server=[^&]+&section=runtimes$/);
  await expect(page.locator("#settings-runtimes")).toBeFocused();
  // The next step's action goes to where it is done.
  await next.getByRole("button", { name: "Create a bot" }).click();
  await expect(page).toHaveURL(/\/bots(\?|$)/);
});

test("the runtime step as the next step opens the Add runtime dialog", async ({ page }) => {
  const st = await mockSetup(page);
  st.botDone = true;
  st.dismissed = ["start_panel"];
  await page.route(/^http:\/\/axe\.test\/api\/runtimes$/, (route) =>
    route.fulfill({
      headers: { "Access-Control-Allow-Origin": "*" },
      json: { managed: true, stale: false, report_age_seconds: 3, runtimes: [], harnesses: [{ harness: "claude-code", display: "Claude" }, { harness: "codex", display: "Codex" }] },
    }),
  );
  await page.goto("/settings?server=http://axe.test");
  const panel = page.getByRole("region", { name: "Get started" });
  await expect(panel.getByTestId("setup-count")).toHaveText("2 of 4 done");
  const next = panel.locator("[data-next]");
  await expect(next).toHaveAttribute("data-step", "runtime");
  await expect(next).toContainText("Unlocks run tasks, routines and bots");
  await expect(panel.locator("[data-step=channel]")).toContainText("Optional");
  const cta = next.getByRole("button", { name: "Add runtime" });
  await cta.click();
  const dialog = page.locator('[role="dialog"][data-axe-layer]');
  await expect(dialog).toHaveAccessibleName("Add runtime");
  await expect(dialog.getByRole("radio", { name: /^Claude/ })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(cta).toBeFocused();
  expect(st.calls).toEqual([]);
});

test("hiding the hint ends it", async ({ page }) => {
  const st = await mockSetup(page);
  await page.goto("/tasks?server=http://axe.test");
  await hint(page).getByRole("button", { name: "Hide this hint" }).click();
  await expect(hint(page)).toHaveCount(0);
  expect(st.calls).toContainEqual({ method: "POST", path: "/api/setup/dismissals", body: { id: "start_panel" } });
  await page.reload();
  await expect(page.getByRole("region", { name: "Tasks" })).toBeVisible();
  await expect(hint(page)).toHaveCount(0);
});

test("a finished checklist never shows the hint", async ({ page }) => {
  const st = await mockSetup(page);
  st.done = true;
  await page.goto("/tasks?server=http://axe.test");
  await expect(page.getByRole("region", { name: "Tasks" })).toBeVisible();
  await expect(page.getByRole("note", { name: "Getting started" })).toHaveCount(0);
  // Done: one quiet line, "All set", with no progress bar; the steps one
  // press away (tasks 3495, 3724).
  await openView(page, "Settings");
  const panel = page.getByRole("region", { name: "Get started" });
  await expect(panel.getByTestId("setup-count")).toHaveText("All set · 4 of 4 done");
  await expect(panel.locator("[data-step]")).toHaveCount(0);
  await expect(panel.getByRole("progressbar")).toHaveCount(0);
  const toggle = panel.getByRole("button", { name: "Show steps" });
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await toggle.click();
  await expect(panel.locator("[data-step]")).toHaveCount(4);
  await expect(panel.locator("[data-step=channel]")).toContainText("3 bots connected");
  await expect(panel.getByRole("button", { name: "Hide steps" })).toHaveAttribute("aria-expanded", "true");
  await expect(panel.getByRole("button", { name: "Hide steps" })).toBeFocused();
  await expect(panel).not.toContainText("@tn_cos_bot");
  // Each done step has its own quiet link to its place.
  await panel.locator("[data-step=node]").hover();
  await panel.locator("[data-step=node]").getByRole("button", { name: "Open Nodes" }).click();
  await expect(page).toHaveURL(/\/nodes(\?|$)/);
});

test("old Runtimes links and g u land on Settings' Runtimes section", async ({ page }) => {
  const st = await mockSetup(page);
  st.dismissed = ["start_panel"];
  await page.goto("/runtimes?server=http://axe.test");
  await expect(page).toHaveURL(/\/settings\?server=[^&]+&section=runtimes$/);
  await expect(page.locator("#settings-runtimes")).toBeFocused();
  await page.goto("/?view=runtimes&server=http://axe.test");
  await expect(page).toHaveURL(/\/settings\?server=[^&]+&section=runtimes$/);
  await expect(page.locator("#settings-runtimes")).toBeFocused();
  // Runtimes is no longer in the nav.
  await expect(page.getByRole("navigation", { name: "Views" }).getByRole("button", { name: "Runtimes" })).toHaveCount(0);
  await openView(page, "Tasks");
  await expect(page.getByRole("region", { name: "Tasks" })).toBeVisible();
  await page.keyboard.press("g");
  await page.keyboard.press("u");
  await expect(page).toHaveURL(/\/settings\?server=[^&]+&section=runtimes$/);
  await expect(page.locator("#settings-runtimes")).toBeFocused();
});

for (const width of [1440, 390]) {
  test(`settings and the hint at ${width}`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 900 });
    const st = await mockSetup(page);
    await page.route(/^http:\/\/axe\.test\/api\/owner\/identities$/, (route) =>
      route.fulfill({ headers: { "Access-Control-Allow-Origin": "*" }, json: { identities: [] } }),
    );
    // One runtime waiting for its first login, for the Runtimes section.
    await page.route(/^http:\/\/axe\.test\/api\/runtimes$/, (route) =>
      route.fulfill({
        headers: { "Access-Control-Allow-Origin": "*" },
        json: {
          managed: true,
          stale: false,
          report_age_seconds: 3,
          harnesses: [{ harness: "claude-code", display: "Claude" }],
          runtimes: [
            { name: "claude-1", harness: "claude-code", state: "needs_login", pending: true, never_logged_in: true, in_use: 0, logins: [{ method: "device", label: "web sign-in" }] },
          ],
        },
      }),
    );
    await page.goto("/tasks?server=http://axe.test");
    await expect(hint(page)).toBeVisible();
    await page.screenshot({ path: info.outputPath(`hint-${width}.png`) });
    await page.goto("/settings?server=http://axe.test");
    await expect(page.getByRole("region", { name: "Get started" }).locator("[data-next]")).toBeVisible();
    await expect(page.getByRole("region", { name: "Runtimes", exact: true }).locator("[data-runtime]:visible").filter({ hasText: "Claude 1" })).toBeVisible();
    await page.screenshot({ path: info.outputPath(`settings-onboarding-${width}.png`), fullPage: true });
    // A step's mark stays on its text's first line at every width, long
    // details too (every step done).
    st.done = true;
    await page.getByRole("button", { name: "Refresh now" }).click();
    await page.getByRole("region", { name: "Get started" }).getByRole("button", { name: "Show steps" }).click();
    const steps = page.getByRole("region", { name: "Get started" }).locator("[data-step]");
    const line = steps.and(page.locator("[data-step=channel]"));
    await expect(line).toContainText("3 bots connected");
    // Each step is one line (task 3724): its mark centred on its name, and
    // the marks and names line up down the list.
    for (const step of await steps.all()) {
      const [mark, name] = await Promise.all([step.locator("span").nth(0).boundingBox(), step.locator("span").nth(1).boundingBox()]);
      expect(Math.abs(mark!.y + mark!.height / 2 - (name!.y + name!.height / 2))).toBeLessThan(3);
    }
    const lefts = await steps.evaluateAll((l) => l.map((e) => (e.children[1] as HTMLElement).getBoundingClientRect().left));
    expect(new Set(lefts).size).toBe(1);
    if (width > 600) {
      const heights = await steps.evaluateAll((l) => l.map((e) => e.getBoundingClientRect().height));
      expect(Math.max(...heights)).toBeLessThan(40);
    }
    // Nothing overflows the page sideways.
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    // The panes scroll on their own: a tall viewport shows every section.
    await page.setViewportSize({ width, height: width > 600 ? 1300 : 2100 });
    await page.screenshot({ path: info.outputPath(`settings-${width}.png`) });
  });
}

test("a pending task waits for a runtime until one is connected", async ({ page }, info) => {
  const st = await mockSetup(page);
  st.dismissed = ["start_panel"];
  await page.goto("/tasks/4?server=http://axe.test");
  const detail = page.getByRole("region", { name: "Task detail" });
  await expect(detail.getByTestId("setup-prompt")).toContainText("Waiting for a runtime:");
  await expect(detail.getByRole("button", { name: "Connect a runtime" })).toBeVisible();
  await expect(page.getByRole("region", { name: "Tasks" }).getByTestId("setup-prompt")).toContainText(
    "Pending tasks are waiting for a runtime.",
  );
  await page.screenshot({ path: info.outputPath("task-waiting.png") });
  // A runtime that broke says so, with the fix.
  st.runtime = { id: "runtime", state: "attention", detail: "claude-1 needs login" };
  await page.getByRole("button", { name: "Refresh now" }).click();
  await expect(detail.getByTestId("setup-prompt")).toContainText("Waiting for a runtime: claude-1 needs login.");
  await expect(detail.getByRole("button", { name: "Fix in Runtimes" })).toBeVisible();
  // Connected: the prompt clears.
  st.runtime = { id: "runtime", state: "done", detail: "claude-1 ready" };
  await page.getByRole("button", { name: "Refresh now" }).click();
  await expect(page.getByTestId("setup-prompt")).toHaveCount(0);
  // A done task never shows it.
  st.runtime = { id: "runtime", state: "todo" };
  await page.goto("/tasks/6?server=http://axe.test");
  await expect(page.getByRole("region", { name: "Task detail" })).toBeVisible();
  await expect(page.getByRole("region", { name: "Task detail" }).getByTestId("setup-prompt")).toHaveCount(0);
  // Its action opens Settings' Runtimes section.
  await page.getByRole("region", { name: "Tasks" }).getByRole("button", { name: "Connect a runtime" }).click();
  await expect(page).toHaveURL(/\/settings\?server=[^&]+&section=runtimes$/);
});

test("routines say their tasks wait while no runtime is connected", async ({ page }) => {
  const st = await mockSetup(page);
  st.dismissed = ["start_panel"];
  await page.goto("/routines?server=http://axe.test");
  await expect(page.getByTestId("setup-prompt")).toContainText("their tasks wait until a runtime is connected");
  st.runtime = { id: "runtime", state: "done" };
  await page.getByRole("button", { name: "Refresh now" }).click();
  await expect(page.getByTestId("setup-prompt")).toHaveCount(0);
});
