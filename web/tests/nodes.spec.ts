import { test, expect, type Page } from "@playwright/test";
import { choose, notice, taskListAnswer, tasks } from "./fixtures";
import { openView } from "./nav";
import { mockFleet } from "./nodes-fixture";

// Multi-node phase 3 (task 3644; store doc
// harvis/docs/decisions/axe-multi-node-ux.md, the signed-off Quiet mockup):
// the Nodes view (fleet, alert, node pane, its actions and Add node),
// Settings' Runtimes matrix and Rules, node badges and filters on Bots and
// Tasks, and Bot settings' Placement. Synthetic fixtures; each write is
// recorded.
const server = "server=http://axe.test";
const pane = (page: Page) => page.locator("#node-detail");
const row = (page: Page, name: string) => page.locator(`#node-${name}`);
const dialog = (page: Page) => page.locator('[role="dialog"][data-axe-layer], [role="alertdialog"][data-axe-layer]');

for (const theme of ["dark", "light"])
  for (const width of [1440, 390]) {
    test(`nodes view ${theme} ${width}`, async ({ page }, info) => {
      await page.setViewportSize({ width, height: 900 });
      await page.addInitScript((t) => localStorage.setItem("axe-theme", t), theme);
      await mockFleet(page);
      await page.goto(`/tasks?${server}`);
      await openView(page, "Nodes");
      await expect(page).toHaveURL(/\/nodes\?/);
      await expect(page.locator("h1#list-heading")).toHaveText("Nodes");
      // The fleet: every enrolled node, its state as text, the skewed build marked.
      for (const n of ["cloud", "macbook-pro", "hlab-vm", "old-box"]) await expect(row(page, n)).toBeVisible();
      await expect(row(page, "cloud")).toContainText("Active");
      await expect(row(page, "hlab-vm")).toContainText("Draining");
      await expect(row(page, "old-box")).toContainText("Offline");
      await expect(row(page, "old-box")).toContainText("0.18.0");
      await expect(row(page, "old-box")).toContainText("protocol too old");
      // The alert names the offline, skewed node and what it holds.
      const alert = page.getByRole("alert", { name: "Node alerts" });
      await expect(alert).toContainText("1 node offline with version skew");
      await expect(alert).toContainText("disconnected 2h ago, protocol v4 < min v5 with 1 unresolved run");
      await page.screenshot({ path: info.outputPath(`nodes-${theme}-${width}.png`), fullPage: true });
      // Inspect opens the node, whose dead runs Reconcile resolves.
      await alert.getByRole("button", { name: "Inspect" }).click();
      await expect(page).toHaveURL(/\/nodes\/old-box/);
      await expect(pane(page)).toContainText("Last seen 2h ago");
      await expect(pane(page).getByRole("button", { name: "Reconcile…" })).toBeVisible();
      await expect(pane(page).getByRole("button", { name: "Drain…" })).toBeVisible();
      await page.screenshot({ path: info.outputPath(`node-pane-${theme}-${width}.png`) });
    });
  }

test("a node's tabs: overview, metrics, runtimes with Upgrade, daemon logs", async ({ page }, info) => {
  const writes = await mockFleet(page);
  await page.goto(`/nodes/cloud?${server}`);
  const p = pane(page);
  await expect(p.getByRole("heading", { name: "cloud" })).toBeVisible();
  await expect(p).toContainText("ed25519:3a9fQw…12d4");
  await expect(p).toContainText("#42");
  await expect(p).toContainText("linux/amd64");
  await expect(p).toContainText("0.19.4 (5437bf3602b8) · v6");
  await page.screenshot({ path: info.outputPath("node-overview.png") });
  // No Reconcile on a live node.
  await expect(p.getByRole("button", { name: "Reconcile…" })).toHaveCount(0);
  await p.getByRole("tab", { name: "Metrics" }).click();
  await expect(page).toHaveURL(/ntab=metrics/);
  await expect(p).toContainText("?node=cloud");
  await expect(p).toContainText("CPU");
  await expect(p).toContainText("23%");
  await p.getByRole("tab", { name: "Runtimes" }).click();
  await expect(p.locator('[data-runtime="claude-1"]:visible')).toBeVisible();
  await page.screenshot({ path: info.outputPath("node-runtimes.png") });
  await p.locator('[data-runtime="claude-1"]:visible').getByRole("button", { name: "Upgrade" }).click();
  await expect(notice(page, /Upgrading Claude 1's CLI/)).toBeVisible();
  expect(writes).toContainEqual({ method: "POST", path: "/api/runtimes/upgrade?node=cloud", body: { runtime: "claude-1" } });
  await p.getByRole("tab", { name: "Daemon logs" }).click();
  await expect(p.getByLabel("cloud log")).toContainText("ws connected epoch=42");
  // A bound bot opens its page.
  await p.getByRole("tab", { name: "Overview" }).click();
  await p.getByRole("button", { name: "ops-bot" }).click();
  await expect(page).toHaveURL(/\/bots\/ops-bot/);
});

test("drain, undrain, rotate key and remove a node", async ({ page }) => {
  const writes = await mockFleet(page);
  await page.goto(`/nodes/cloud?${server}`);
  const p = pane(page);
  await p.getByRole("button", { name: "Drain…" }).click();
  await expect(dialog(page)).toContainText("A soft drain");
  await dialog(page).getByLabel(/Also stop long-running services/).check();
  await dialog(page).getByRole("button", { name: "Start drain" }).click();
  await expect(dialog(page)).toHaveCount(0);
  expect(writes).toContainEqual({ method: "POST", path: "/api/nodes/cloud/drain", body: { stop_services: true } });
  await expect(row(page, "cloud")).toContainText("Draining");
  await p.getByRole("button", { name: "Undrain" }).click();
  await expect(row(page, "cloud")).toContainText("Active");
  expect(writes.map((w) => w.path)).toContain("/api/nodes/cloud/undrain");
  // Rotate key: the new key once, its start lines, old keys' grace.
  await p.getByRole("button", { name: "Rotate key…" }).click();
  await expect(dialog(page)).toContainText("signs with its own Ed25519 key");
  await dialog(page).getByRole("button", { name: "Rotate key" }).click();
  await expect(dialog(page).locator("[data-secret]")).toHaveText("axe_nk_SYNTHETIC_secret_value");
  await expect(dialog(page)).toContainText("Old keys stop working in 1h.");
  expect(writes).toContainEqual({ method: "POST", path: "/api/nodes/cloud/rotate-key", body: { grace_seconds: 3600 } });
  await dialog(page).getByRole("button", { name: "Done" }).click();
  await expect(dialog(page)).toHaveCount(0);
  // Remove: refused while a bot lives there (in the dialog), then forced.
  await p.getByRole("button", { name: "Remove…" }).click();
  await expect(dialog(page)).toContainText("Refused while 1 bot lives on it");
  await dialog(page).getByRole("button", { name: "Remove cloud" }).click();
  await expect(dialog(page).getByRole("alert")).toContainText("still has bots: ops-bot");
  await dialog(page).getByLabel(/^Force/).check();
  await dialog(page).getByRole("button", { name: "Force remove cloud" }).click();
  await expect(dialog(page)).toHaveCount(0);
  await expect(row(page, "cloud")).toHaveCount(0);
  expect(writes.at(-1)).toEqual({ method: "DELETE", path: "/api/nodes/cloud", body: { force: true } });
});

test("reconcile an offline node", async ({ page }) => {
  const writes = await mockFleet(page);
  await page.goto(`/nodes/old-box?${server}`);
  await pane(page).getByRole("button", { name: "Reconcile…" }).click();
  const confirm = dialog(page).getByRole("button", { name: "Reconcile" });
  await expect(confirm).toHaveAttribute("aria-disabled", "true");
  await dialog(page).getByLabel("Why (for the audit log)").fill("host lost its disk");
  await confirm.click();
  await expect(dialog(page)).toHaveCount(0);
  expect(writes).toContainEqual({ method: "POST", path: "/api/nodes/old-box/reconcile", body: { note: "host lost its disk" } });
  // An offline node's runtimes wait for it; its log cannot be read.
  await pane(page).getByRole("tab", { name: "Runtimes" }).click();
  await expect(pane(page)).toContainText("old-box is offline");
  await pane(page).getByRole("tab", { name: "Daemon logs" }).click();
  await expect(pane(page).getByRole("alert")).toContainText("not connected");
});

for (const theme of ["dark", "light"])
  test(`add node gives a 10-minute join command ${theme}`, async ({ page }, info) => {
    await page.addInitScript((t) => localStorage.setItem("axe-theme", t), theme);
    const writes = await mockFleet(page);
    await page.goto(`/nodes?${server}`);
    await page.getByRole("button", { name: "Add node" }).click();
    await expect(dialog(page)).toContainText("expires in 10 minutes");
    await dialog(page).getByLabel("Node name (optional)").fill("gpu-box-1");
    await dialog(page).getByRole("button", { name: "Create join code" }).click();
    await expect(dialog(page).locator("[data-join-command]")).toHaveText("axe node join http://axe.test jn_4k8m2p9x");
    await expect(dialog(page).getByRole("button", { name: "Copy the join command" })).toBeVisible();
    await expect(dialog(page)).toContainText("joins as gpu-box-1");
    expect(writes).toContainEqual({ method: "POST", path: "/api/nodes/join-codes", body: { name: "gpu-box-1" } });
    await dialog(page).screenshot({ path: info.outputPath(`add-node-${theme}.png`) });
    await dialog(page).getByRole("button", { name: "Done" }).click();
    await expect(dialog(page)).toHaveCount(0);
  });

for (const theme of ["dark", "light"])
  test(`connect axe desktop gives a one-time link ${theme}`, async ({ page }, info) => {
    await page.addInitScript((t) => localStorage.setItem("axe-theme", t), theme);
    const writes = await mockFleet(page);
    await page.goto(`/nodes?${server}`);
    await page.getByRole("button", { name: "Connect Axe Desktop" }).click();
    await expect(dialog(page)).toContainText("works once and expires in 10 minutes");
    await dialog(page).getByRole("button", { name: "Create link" }).click();
    await expect(dialog(page).locator("[data-desktop-link]")).toHaveText("axe-desktop://connect?server=http%3A%2F%2Faxe.test&pair=axe_p_TESTCODE");
    await expect(dialog(page).getByRole("button", { name: "Copy the Desktop link" })).toBeVisible();
    await expect(dialog(page).getByRole("button", { name: "Open in Axe Desktop" })).toBeVisible();
    expect(writes).toContainEqual({ method: "POST", path: "/api/tokens/pairing", body: {} });
    await dialog(page).screenshot({ path: info.outputPath(`connect-desktop-${theme}.png`) });
    await dialog(page).getByRole("button", { name: "Done" }).click();
    await expect(dialog(page)).toHaveCount(0);
  });

for (const theme of ["dark", "light"])
  test(`settings runtimes matrix and rules ${theme}`, async ({ page }, info) => {
    await page.addInitScript((t) => localStorage.setItem("axe-theme", t), theme);
    const writes = await mockFleet(page);
    await page.goto(`/settings?${server}`);
    const matrix = page.locator('section[aria-label="Runtimes"]');
    for (const n of ["cloud", "macbook-pro", "hlab-vm", "old-box"])
      await expect(matrix.locator(`tr[data-matrix-node="${n}"]`)).toBeVisible();
    await expect(matrix.locator("thead")).toContainText("Claude Code");
    await expect(matrix.locator("thead")).toContainText("Codex");
    await expect(matrix.locator('tr[data-matrix-node="cloud"]')).toContainText("claude-1 · ready");
    await expect(matrix.locator('tr[data-matrix-node="hlab-vm"]')).toContainText("Draining");
    await expect(matrix.locator('tr[data-matrix-node="old-box"]')).toContainText("claude-1 · offline");
    await expect(matrix.getByRole("status", { name: "Runtime attention" })).toContainText(
      "1 runtime needs attention — codex-1 on hlab-vm needs its login",
    );
    // Get started's node step counts the fleet and opens Nodes.
    await expect(page.locator('[data-step="node"]')).toContainText("4 enrolled (2 active)");
    // Rules: each rule's target bot and node and its runtime check there.
    const rules = page.locator('section[aria-label="Rules"]');
    await expect(rules.locator('tr[data-rule="1"]')).toContainText("bot=ops-bot workload=review");
    await expect(rules.locator('tr[data-rule="1"]')).toContainText("claude-code:opus:high");
    await expect(rules.locator('tr[data-rule="1"]')).toContainText("Ready on cloud");
    await expect(rules.locator('tr[data-rule="3"]')).toContainText("Ready on macbook-pro");
    await expect(rules.locator('tr[data-rule="4"]')).toContainText("Any bot's pinned node");
    await expect(rules.locator('tr[data-rule="4"]')).toContainText("ready on 2 of 4");
    await page.screenshot({ path: info.outputPath(`settings-matrix-${theme}.png`), fullPage: true });
    // A cell's login opens in place, on that node.
    await matrix.getByRole("button", { name: "codex-1 · needs login" }).click();
    await expect(dialog(page)).toHaveAccessibleName("Sign in to Codex 1 on hlab-vm");
    await expect.poll(() => writes.map((w) => w.path)).toContain("/api/runtimes/codex-1/login?node=hlab-vm");
    await expect(dialog(page).getByRole("link", { name: "sealed form" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog(page)).toHaveCount(0);
    // Manage opens the node's Runtimes tab.
    await matrix.locator('tr[data-matrix-node="macbook-pro"]').getByRole("button", { name: "Manage →" }).click();
    await expect(page).toHaveURL(/\/nodes\/macbook-pro\?.*ntab=runtimes/);
    await expect(pane(page).getByRole("tab", { name: "Runtimes" })).toHaveAttribute("aria-selected", "true");
  });

test("bots show their node and filter by it", async ({ page }) => {
  await mockFleet(page);
  await page.goto(`/bots?${server}`);
  const pills = page.getByRole("group", { name: "Filter by node" });
  await expect(pills).toContainText("All (2)");
  await expect(page.locator("#bot-ops-bot")).toContainText("cloud");
  await expect(page.locator("#bot-watch-bot")).toContainText("macbook-pro");
  await pills.getByRole("button", { name: /^cloud/ }).click();
  await expect(page).toHaveURL(/node=cloud/);
  await expect(page.locator("#bot-ops-bot")).toBeVisible();
  await expect(page.locator("#bot-watch-bot")).toHaveCount(0);
  await pills.getByRole("button", { name: /^All/ }).click();
  await expect(page.locator("#bot-watch-bot")).toBeVisible();
});

test("tasks show their owner bot's node and filter by it", async ({ page }) => {
  await mockFleet(page);
  const owned = tasks.map((t, i) => ({ ...t, owner: i % 2 ? "bot:watch-bot" : "bot:ops-bot" }));
  await page.route(/^http:\/\/axe\.test\/api\/tasks(\?.*)?$/, (route) =>
    route.fulfill({ json: taskListAnswer(new URL(route.request().url()), owned), headers: { "Access-Control-Allow-Origin": "*" } }),
  );
  await page.goto(`/tasks?${server}&state=all`);
  const pills = page.getByRole("group", { name: "Filter by node" });
  await expect(pills).toContainText("cloud (4)");
  await expect(page.locator("#task-1")).toContainText("cloud");
  await expect(page.locator("#task-2")).toContainText("macbook-pro");
  await pills.getByRole("button", { name: /^macbook-pro/ }).click();
  await expect(page.locator("#task-1")).toHaveCount(0);
  await expect(page.locator("#task-2")).toBeVisible();
});

for (const theme of ["dark", "light"])
  test(`move a bot to another node ${theme}`, async ({ page }, info) => {
    await page.addInitScript((t) => localStorage.setItem("axe-theme", t), theme);
    const writes = await mockFleet(page);
    await page.goto(`/bots/watch-bot?${server}&tab=settings`);
    const card = page.locator('section[aria-label="Placement"]');
    await expect(card.getByRole("combobox", { name: "Pinned node" })).toContainText("macbook-pro");
    await choose(card.getByRole("combobox", { name: "Pinned node" }), "cloud");
    const preview = card.getByRole("group", { name: "Move preview" });
    await expect(preview).toContainText("Moving watch-bot: macbook-pro → cloud");
    await expect(preview).toContainText("claude-1 ready on cloud");
    await expect(preview).toContainText("Its session resets");
    await card.getByLabel(/Reason/).fill("closer to the data");
    await card.getByLabel(/Stop its live run/).check();
    await card.screenshot({ path: info.outputPath(`placement-${theme}.png`) });
    await card.getByRole("button", { name: "Move bot" }).click();
    await expect(notice(page, "Moved watch-bot to cloud.")).toBeVisible();
    expect(writes).toContainEqual({
      method: "PATCH",
      path: "/api/bots/watch-bot",
      body: { node: "cloud", stop: true, why: "closer to the data" },
    });
  });

test("a draining target warns before the move", async ({ page }) => {
  await mockFleet(page);
  await page.goto(`/bots/watch-bot?${server}&tab=settings`);
  const card = page.locator('section[aria-label="Placement"]');
  await choose(card.getByRole("combobox", { name: "Pinned node" }), "hlab-vm");
  await expect(card).toContainText("hlab-vm is draining");
  await card.getByRole("button", { name: "Cancel" }).click();
  await expect(card.getByRole("group", { name: "Move preview" })).toHaveCount(0);
});
