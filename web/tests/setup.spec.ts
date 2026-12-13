import { test, expect, type Page, type Route } from "@playwright/test";
import { mockDesk } from "./fixtures";
import { openView } from "./nav";

// Progressive setup (design §3.6, task 2996): the get-started checklist in
// Settings (goals with live checkmarks; task 3031), the dashboard's quiet hint
// to it on first onboarding only, and the prompts at the point of use (a pending task waiting for a runtime, a
// routine with no runtime). Synthetic fixtures only.
type Step = { id: string; state: string; needs?: string[]; unlocks?: string[]; detail?: string };

async function mockSetup(page: Page) {
  const st = {
    runtime: { id: "runtime", state: "todo", unlocks: ["run tasks", "routines", "bots"], detail: "connect Claude or Codex" } as Step,
    dismissed: [] as string[],
    done: false,
    calls: [] as { method: string; path: string; body: unknown }[],
  };
  const steps = (): Step[] => st.done ? ["node", "runtime", "bot", "channel"].map((id) => ({ id, state: "done", detail: id === "channel" ? "tn-cos (@tn_cos_bot), axe-os (@axe_os_bot), rake-quant (@rake_quant_bot)" : undefined })) : [
    { id: "node", state: "done", detail: "node online" },
    st.runtime,
    { id: "bot", state: "todo", unlocks: ["tasks, routines and services (each owned by a bot)", "agent that works on its own"], detail: "create the first bot: `axe bot add cos` (cos, chief of staff, is the suggested name)" },
    { id: "channel", state: "blocked", needs: ["bot"], unlocks: ["chat from Telegram"] },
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
  await expect(page.getByRole("heading", { name: "Get started", level: 2 })).toBeFocused();
  // The checklist: each goal lists only the steps it needs.
  const panel = page.getByRole("region", { name: "Get started" });
  await expect(panel.locator("[data-goal=docs]")).toContainText("Nothing to set up.");
  await expect(panel.locator("[data-goal=docs]")).toHaveAttribute("data-ready", "true");
  await expect(panel.locator("[data-goal=tasks]")).toHaveAttribute("data-ready", "false");
  await expect(panel.locator("[data-goal=tasks] [data-step=runtime]")).toContainText("Connect a runtime: to do");
  // Work is owned by a bot: the bot step comes first and needs nothing.
  await expect(panel.locator("[data-goal=tasks] [data-step]").first()).toHaveAttribute("data-step", "bot");
  await expect(panel.locator("[data-goal=agent] [data-step=bot]")).toContainText("Create a bot (cos suggested): to do");
  await expect(panel.locator("[data-goal=service] [data-step=bot]")).toContainText("axe bot add cos");
  await expect(panel.locator("[data-goal=agent] [data-step=channel]")).toHaveAttribute("data-state", "blocked");
  await expect(panel.locator("[data-goal=service] [data-step=node]")).toContainText("Node online: done");
  await expect(page.getByRole("heading", { name: "Runtimes", level: 2 })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Owner", level: 2 })).toBeVisible();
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
  // A step's link goes to where it is set up: the runtime, in Settings.
  await openView(page, "Settings");
  await panel.locator("[data-goal=tasks] [data-step=runtime]").getByRole("button", { name: "Set up" }).click();
  await expect(page).toHaveURL(/\/settings\?server=[^&]+&section=runtimes$/);
  await expect(page.getByRole("heading", { name: "Runtimes", level: 2 })).toBeFocused();
  // A goal's link goes to where it starts.
  await panel.locator("[data-goal=docs]").getByRole("button", { name: "Open the store" }).click();
  await expect(page).toHaveURL(/\/store(\?|$)/);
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
  await openView(page, "Settings");
  await expect(page.getByRole("region", { name: "Get started" }).locator("[data-goal=tasks]")).toHaveAttribute("data-ready", "true");
});

test("old Runtimes links and g u land on Settings' Runtimes section", async ({ page }) => {
  const st = await mockSetup(page);
  st.dismissed = ["start_panel"];
  await page.goto("/runtimes?server=http://axe.test");
  await expect(page).toHaveURL(/\/settings\?server=[^&]+&section=runtimes$/);
  await expect(page.getByRole("heading", { name: "Runtimes", level: 2 })).toBeFocused();
  await page.goto("/?view=runtimes&server=http://axe.test");
  await expect(page).toHaveURL(/\/settings\?server=[^&]+&section=runtimes$/);
  await expect(page.getByRole("heading", { name: "Runtimes", level: 2 })).toBeFocused();
  // Runtimes is no longer in the nav.
  await expect(page.getByRole("navigation", { name: "Views" }).getByRole("button", { name: "Runtimes" })).toHaveCount(0);
  await openView(page, "Tasks");
  await expect(page.getByRole("region", { name: "Tasks" })).toBeVisible();
  await page.keyboard.press("g");
  await page.keyboard.press("u");
  await expect(page).toHaveURL(/\/settings\?server=[^&]+&section=runtimes$/);
  await expect(page.getByRole("heading", { name: "Runtimes", level: 2 })).toBeFocused();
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
    await expect(page.getByRole("region", { name: "Get started" }).locator("[data-goal=tasks]")).toBeVisible();
    await expect(page.getByRole("region", { name: "Runtimes", exact: true }).getByRole("row").filter({ hasText: "Claude 1" })).toBeVisible();
    // A step's mark stays on its text's first line at every width, long
    // details too (every step done).
    st.done = true;
    await page.getByRole("button", { name: "Refresh now" }).click();
    await expect(page.getByRole("region", { name: "Get started" }).locator("[data-goal=agent] [data-step=channel]")).toContainText("rake-quant");
    const line = page.getByRole("region", { name: "Get started" }).locator("[data-goal=agent] [data-step=channel]");
    const [mark, text] = await Promise.all([line.locator("span").nth(0).boundingBox(), line.locator("span").nth(1).boundingBox()]);
    expect(Math.abs(mark!.y - text!.y)).toBeLessThan(4);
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
