import { test, expect } from "@playwright/test";
import { choose } from "./fixtures";
import { mockNode, tunnelList } from "./node-fixture";
import { mockFleet } from "./nodes-fixture";
import { openView } from "./nav";

for (const theme of ["dark", "light"]) for (const width of [1440, 390]) {
  test(`node view ${theme} ${width}`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 1100 });
    await page.addInitScript((theme) => localStorage.setItem("axe-theme", theme), theme);
    const ranges = await mockNode(page);
    await page.route("http://axe.test/api/tunnels", (route) =>
      route.fulfill({ json: tunnelList(Math.floor(Date.now() / 1000)) }),
    );
    await page.goto("/?server=http://axe.test");
    await openView(page, "Node");
    await expect(page).toHaveURL(/\/stats\/node(\?|$)/);
    await expect(page.getByRole("heading", { name: "Node", level: 1 })).toBeVisible();
    const versions = page.getByLabel("Versions");
    for (const v of ["Axe Core server 0.5.4 (5437bf3602b8)", "node 0.5.4 (5437bf3602b8)", "CLI 0.5.3 (7467135d8cb8)"])
      await expect(versions).toContainText(v);
    const kpis = page.getByRole("region", { name: "Current values" });
    // CPU and memory as amounts, no percent (owner #6747).
    await expect(kpis).toContainText("1.9 cores");
    await expect(kpis).toContainText("of 8 · load 1.20");
    await expect(kpis).not.toContainText("23%");
    await expect(kpis).toContainText("6.2 GiB");
    await expect(kpis).toContainText("of 16.0 GiB");
    await expect(kpis).not.toContainText("39%");
    // Disk used as an amount too (owner #6909), percent as a detail: 500 - 120.4 GiB.
    await expect(kpis).toContainText("Disk used");
    await expect(kpis).toContainText("379.6 GiB");
    await expect(kpis).toContainText("of 500.0 GiB · 76% · /srv/axe/.runs");
    // Running now: runs, services and open tunnels (task 3190).
    await expect(kpis).toContainText("Running now");
    await expect(kpis).toContainText("3 task runs · 1 bot runs · 2 services · 0 scheduled runs · 3 tunnels");
    await expect(kpis).toContainText("1.5 MiB/s in");
    await expect(kpis).toContainText("220 KiB/s out · default route");
    for (const name of ["CPU", "Memory used", "Disk used", "Network", "Tunnel traffic", "Running by kind"])
      await expect(page.getByRole("figure", { name, exact: true })).toBeVisible();
    // No Tunnels section: its charts moved (owner #8970).
    await expect(page.getByRole("region", { name: "Tunnels" })).toHaveCount(0);
    for (const name of ["Open tunnels", "Requests", "Ingress", "Egress"])
      await expect(page.getByRole("figure", { name, exact: true })).toHaveCount(0);
    // Stacked chart: a legend names every kind, tunnels last.
    const runs = page.getByRole("figure", { name: "Running by kind" });
    for (const k of ["Task runs", "Bot runs", "Services", "Scheduled runs", "Tunnels"])
      await expect(runs.getByRole("list", { name: "Legend" })).toContainText(k);
    const now = page.getByRole("region", { name: "Running now by kind" });
    await expect(now).toContainText("harvis 2, tiktape");
    const tunnelRow = now.getByRole("row", { name: /^Tunnels/ });
    await expect(tunnelRow).toContainText("3");
    await expect(tunnelRow).toContainText("p8w2n4c6za, storybook, vite");
    // Runtimes, read only: one meter per line (week, spend, none), out of
    // credit with no end time; no action buttons and no CLI hints. The quota
    // is the Goals page's budget bar: its window, share used and reset, full
    // while the window holds the runtime (task 3153).
    const rts = page.getByRole("region", { name: "Runtimes" });
    const rows = rts.getByRole("row");
    await expect(rows).toHaveCount(8);
    await expect(rts.getByRole("columnheader", { name: "Quota" })).toBeVisible();
    await expect(rows.nth(1)).toHaveText(/Claude 1\s*Claude\s*working\s*Week 20% used\s*resets in 2d 4h · \d{4}-\d\d-\d\d \d\d:\d\d\s*2/);
    const week = rows.nth(1).getByRole("meter", { name: "Claude 1 quota, Week" });
    await expect(week).toHaveAttribute("aria-valuenow", "20");
    await expect(rows.nth(2)).toHaveText(/Claude 2\s*Claude\s*working\s*This week \$1\.84\s*1/);
    await expect(rows.nth(2).getByRole("meter")).toHaveCount(0);
    await expect(rows.nth(3)).toHaveText(/Claude 3\s*Claude\s*out of credit\s*This week \$12\.00\s*0/);
    await expect(rows.nth(4)).toHaveText(/Claude 4\s*Claude\s*out until .*\s*5-hour 100% used · limit reached\s*resets in 2d 4h · \d{4}-\d\d-\d\d \d\d:\d\d\s*0/);
    const held = rows.nth(4).getByRole("meter", { name: "Claude 4 quota, 5-hour" });
    await expect(held).toHaveAttribute("aria-valuenow", "100");
    await expect(held.locator("rect")).toHaveAttribute("data-over", "true");
    await expect(rows.nth(5)).toHaveText(/Codex 1\s*Codex\s*working\s*5-hour 35% used\s*resets in 2d 4h · .*0/);
    await expect(rows.nth(5).getByRole("meter", { name: "Codex 1 quota, 5-hour" })).toHaveAttribute("aria-valuenow", "35");
    await expect(rows.nth(6)).toHaveText(/Antigravity 1\s*Antigravity\s*working\s*Week · Gemini Models 14% used\s*resets .*0/);
    await expect(rows.nth(7)).toHaveText(/Codex 2\s*Codex\s*working\s*–\s*0/);
    await expect(rts.getByRole("button")).toHaveCount(0);
    await expect(rts.getByRole("link")).toHaveCount(0);
    await expect(rts).not.toContainText("axe ");
    await rts.scrollIntoViewIfNeeded();
    await rts.screenshot({ path: info.outputPath(`runtimes-${theme}-${width}.png`) });
    // The crosshair readout lists every series at the hovered time.
    await runs.locator("svg[role=group]").scrollIntoViewIfNeeded();
    const box = (await runs.locator("svg[role=group]").boundingBox())!;
    await page.mouse.move(box.x + box.width * 0.3, box.y + box.height / 2);
    await expect(runs.locator("[aria-live=polite]")).toContainText(/\d\d:\d\d · Task runs \d/);
    await expect(runs.locator("[aria-live=polite]")).toContainText("Services 2");
    await expect(runs.locator("[aria-live=polite]")).toContainText(/Tunnels [23]/);
    // CPU history in cores against the capacity line.
    const cpu = page.getByRole("figure", { name: "CPU" });
    await expect(cpu).toContainText("capacity 8");
    await expect(cpu).toContainText("Cores");
    await cpu.locator("svg[role=group]").scrollIntoViewIfNeeded();
    const cbox = (await cpu.locator("svg[role=group]").boundingBox())!;
    await page.mouse.move(cbox.x + cbox.width * 0.3, cbox.y + cbox.height / 2);
    await expect(cpu.locator("[aria-live=polite]")).toContainText(/CPU \d+\.\d cores/);
    // Disk history: each point's least free space against the current total.
    const disk = page.getByRole("figure", { name: "Disk used" });
    await expect(disk).toContainText("of the current 500.0 GiB");
    await expect(disk).toContainText("total 500.0 GiB");
    await expect(disk).toContainText("GiB");
    await expect(disk).not.toContainText("Used %");
    await disk.locator("svg[role=group]").scrollIntoViewIfNeeded();
    const dbox = (await disk.locator("svg[role=group]").boundingBox())!;
    await page.mouse.move(dbox.x + dbox.width * 0.3, dbox.y + dbox.height / 2);
    await expect(disk.locator("[aria-live=polite]")).toContainText(/Disk used \d+\.\d GiB \(\d+%\)/);
    // Network: the host's default-route traffic, received and sent, in one unit.
    const network = page.getByRole("figure", { name: "Network", exact: true });
    await expect(network).toContainText("whole host, default route");
    await expect(network).toContainText("KiB/s");
    for (const k of ["Received", "Sent"]) await expect(network.getByRole("list", { name: "Legend" })).toContainText(k);
    await network.locator("svg[role=group]").scrollIntoViewIfNeeded();
    const nbox = (await network.locator("svg[role=group]").boundingBox())!;
    await page.mouse.move(nbox.x + nbox.width * 0.3, nbox.y + nbox.height / 2);
    await expect(network.locator("[aria-live=polite]")).toContainText(/Received \d+(\.\d+)? (KiB|MiB)\/s avg/);
    // Tunnel traffic beside it: ingress and egress as stacked bars per step.
    const traffic = page.getByRole("figure", { name: "Tunnel traffic" });
    await expect(traffic).toContainText("averaged per 1 min; ingress and egress stacked");
    await expect(traffic).toContainText("each tunnel keeps its latest 1000 requests");
    for (const k of ["Ingress", "Egress"]) await expect(traffic.getByRole("list", { name: "Legend" })).toContainText(k);
    expect(await traffic.locator("svg[role=group] rect").count()).toBeGreaterThan(100);
    await traffic.locator("svg[role=group]").scrollIntoViewIfNeeded();
    const tbox = (await traffic.locator("svg[role=group]").boundingBox())!;
    await page.mouse.move(tbox.x + tbox.width * 0.55, tbox.y + tbox.height / 2);
    await expect(traffic.locator("[aria-live=polite]")).toContainText(/Egress \d+(\.\d+)? KiB\/s/);
    // No horizontal overflow at any width.
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow).toBeLessThanOrEqual(0);
    await page.screenshot({ path: info.outputPath(`node-${theme}-${width}.png`), fullPage: true });
    expect(ranges.at(-1)).toBe("6h");
    await choose(page.getByRole("combobox", { name: "Time range" }), "7d");
    await expect(page).toHaveURL(/range=7d/);
    await expect.poll(() => ranges.at(-1)).toBe("7d");
    await expect(page.getByRole("figure", { name: "CPU" })).toContainText("5-minute rollups, averaged per 30 min");
    await choose(page.getByRole("combobox", { name: "Time range" }), "14d");
    await expect.poll(() => ranges.at(-1)).toBe("14d");
    await expect(page.getByRole("figure", { name: "Disk used" })).toContainText("5-minute rollups, peak per 1 h");
  });
}

test("node view before any sample", async ({ page }) => {
  await mockNode(page, true);
  await page.goto("/?server=http://axe.test&view=node");
  await expect(page.getByText("No node samples yet.")).toBeVisible();
});

test("node view hides tunnels when the server has them off", async ({ page }) => {
  await mockNode(page, false, true);
  await page.goto("/?server=http://axe.test&view=node");
  await expect(page.getByRole("figure", { name: "CPU" })).toBeVisible();
  await expect(page.getByRole("figure", { name: "Network", exact: true })).toBeVisible();
  await expect(page.getByRole("region", { name: "Runtimes" })).toBeVisible();
  await expect(page.getByRole("figure", { name: "Tunnel traffic" })).toHaveCount(0);
  const runs = page.getByRole("figure", { name: "Running by kind" });
  await expect(runs.getByRole("list", { name: "Legend" })).toContainText("Scheduled runs");
  await expect(runs.getByRole("list", { name: "Legend" })).not.toContainText("Tunnels");
  const now = page.getByRole("region", { name: "Running now by kind" });
  await expect(now.getByRole("row")).toHaveCount(5);
  await expect(page.getByRole("region", { name: "Current values" })).not.toContainText("tunnels");
  await expect(page.getByText(/Could not load tunnel/)).toHaveCount(0);
});

// Stats → Node picks the node (task 3724, owner #216): every enrolled node
// by name and state, the choice in the URL; cards and charts follow it.
for (const theme of ["dark", "light"])
  test(`the node picker lists every node and keeps the choice ${theme}`, async ({ page }, info) => {
    await page.addInitScript((t) => localStorage.setItem("axe-theme", t), theme);
    await mockFleet(page);
    const asked: (string | null)[] = [];
    page.on("request", (r) => {
      const u = new URL(r.url());
      if (u.pathname === "/api/node/metrics") asked.push(u.searchParams.get("node"));
    });
    await page.goto("/stats/node?server=http://axe.test");
    const picker = page.getByRole("combobox", { name: "Node" });
    // No choice yet: the server's own node, as the metrics API answers.
    await expect(picker).toHaveText(/cloud · Active/);
    await expect(page.getByLabel("Versions")).toBeVisible();
    await picker.click();
    const options = page.locator('[role="listbox"] [role="option"]');
    await expect(options).toHaveText([/cloud · Active/, /hlab-vm · Draining/, /macbook-pro · Active/, /old-box · Offline/]);
    await page.screenshot({ path: info.outputPath(`stats-node-picker-${theme}.png`) });
    await page.keyboard.press("Escape");
    await choose(picker, "macbook-pro");
    await expect(page).toHaveURL(/\/stats\/node\?.*node=macbook-pro/);
    await expect.poll(() => asked.at(-1)).toBe("macbook-pro");
    await expect(page.getByRole("region", { name: "Current values" })).toBeVisible();
    // Shareable: a reload keeps it.
    await page.reload();
    await expect(page.getByRole("combobox", { name: "Node" })).toHaveText(/macbook-pro · Active/);
  });

test("with one node the picker still shows it", async ({ page }) => {
  await mockNode(page);
  await page.route(/^http:\/\/axe\.test\/api\/nodes$/, (route) =>
    route.fulfill({ json: [{ name: "default", state: "active", connected: true }] }),
  );
  await page.goto("/stats/node?server=http://axe.test");
  const picker = page.getByRole("combobox", { name: "Node" });
  await expect(picker).toHaveText(/default · Active/);
  await picker.click();
  await expect(page.locator('[role="listbox"] [role="option"]')).toHaveCount(1);
});
