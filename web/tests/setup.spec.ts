import { test, expect, type Page, type Route } from "@playwright/test";
import { mockDesk } from "./fixtures";

// Progressive setup (design §3.6, task 2996): the start panel on the first
// visit (goals with live checkmarks, dismissible, reopened from the nav) and
// the prompts at the point of use (a pending task waiting for a runtime, a
// routine with no runtime). Synthetic fixtures only.
type Step = { id: string; state: string; needs?: string[]; unlocks?: string[]; detail?: string };

async function mockSetup(page: Page) {
  const st = {
    runtime: { id: "runtime", state: "todo", unlocks: ["run tasks", "routines", "bots"], detail: "connect Claude or Codex" } as Step,
    dismissed: [] as string[],
    calls: [] as { method: string; path: string; body: unknown }[],
  };
  const steps = (): Step[] => [
    { id: "node", state: "done", detail: "node online" },
    st.runtime,
    st.runtime.state === "done"
      ? { id: "bot", state: "todo", unlocks: ["agent that works on its own"] }
      : { id: "bot", state: "blocked", needs: ["runtime"], unlocks: ["agent that works on its own"] },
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

test("the start panel shows on the first visit, by goal, and dismissal persists", async ({ page }, info) => {
  const st = await mockSetup(page);
  await page.goto("/tasks?server=http://axe.test");
  const panel = page.getByRole("dialog", { name: "What do you want axe for?" });
  await expect(panel).toBeVisible();
  // Each goal lists only the steps it needs.
  await expect(panel.locator("[data-goal=docs]")).toContainText("Nothing to set up.");
  await expect(panel.locator("[data-goal=docs]")).toHaveAttribute("data-ready", "true");
  await expect(panel.locator("[data-goal=tasks]")).toHaveAttribute("data-ready", "false");
  await expect(panel.locator("[data-goal=tasks] [data-step=runtime]")).toContainText("Connect a runtime: to do");
  await expect(panel.locator("[data-goal=agent] [data-step=bot]")).toContainText("after connect a runtime");
  await expect(panel.locator("[data-goal=agent] [data-step=channel]")).toHaveAttribute("data-state", "blocked");
  await expect(panel.locator("[data-goal=service] [data-step=node]")).toContainText("Node online: done");
  await page.screenshot({ path: info.outputPath("start-panel.png") });
  // Dismissed: stored on the server, so a reload does not show it again.
  await panel.getByRole("button", { name: "Don't show again" }).click();
  await expect(panel).toBeHidden();
  expect(st.calls).toContainEqual({ method: "POST", path: "/api/setup/dismissals", body: { id: "start_panel" } });
  await page.reload();
  await expect(page.getByRole("region", { name: "Tasks" })).toBeVisible();
  await expect(page.getByRole("dialog", { name: "What do you want axe for?" })).toBeHidden();
  // The nav reopens it.
  await page.getByRole("button", { name: "Get started" }).click();
  await expect(panel).toBeVisible();
  await expect(panel.getByRole("button", { name: "Don't show again" })).toBeHidden();
  // A goal's link goes to where it starts.
  await panel.locator("[data-goal=docs]").getByRole("button", { name: "Open the store" }).click();
  await expect(page).toHaveURL(/\/store(\?|$)/);
  await expect(panel).toBeHidden();
});

test("a pending task waits for a runtime until one is connected", async ({ page }, info) => {
  const st = await mockSetup(page);
  st.dismissed = ["start_panel"];
  await page.goto("/tasks/4?server=http://axe.test");
  const detail = page.getByRole("region", { name: "Task detail" });
  await expect(detail.getByTestId("setup-prompt")).toContainText("Waiting for a runtime:");
  await expect(detail.getByRole("button", { name: "Connect Claude or Codex" })).toBeVisible();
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
  // Its action opens the Runtimes view.
  await page.getByRole("region", { name: "Tasks" }).getByRole("button", { name: "Connect Claude or Codex" }).click();
  await expect(page).toHaveURL(/\/runtimes(\?|$)/);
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

test("closing the start panel keeps it closed in this tab until a new one", async ({ page, context }) => {
  const st = await mockSetup(page);
  await page.goto("/tasks?server=http://axe.test");
  const panel = page.getByRole("dialog", { name: "What do you want axe for?" });
  await panel.getByRole("button", { name: "Close" }).click();
  await page.reload();
  await expect(page.getByRole("region", { name: "Tasks" })).toBeVisible();
  await expect(panel).toBeHidden();
  expect(st.calls).toEqual([]);
  // Not dismissed: a new tab shows it again.
  const other = await context.newPage();
  await mockSetup(other);
  await other.goto("/tasks?server=http://axe.test");
  await expect(other.getByRole("dialog", { name: "What do you want axe for?" })).toBeVisible();
});
