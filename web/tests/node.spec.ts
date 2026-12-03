import { test, expect } from "@playwright/test";
import { choose } from "./fixtures";
import { mockNode } from "./node-fixture";

for (const theme of ["dark", "light"]) for (const width of [1440, 390]) {
  test(`node view ${theme} ${width}`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 1100 });
    await page.addInitScript((theme) => localStorage.setItem("axe-theme", theme), theme);
    const ranges = await mockNode(page);
    await page.goto("/?server=http://axe.test");
    await page.getByRole("button", { name: "Node", exact: true }).click();
    await expect(page).toHaveURL(/\/node(\/|\?|$)/);
    await expect(page.getByRole("heading", { name: "Node", level: 1 })).toBeVisible();
    const versions = page.getByLabel("Versions");
    for (const v of ["axe server 0.5.4 (5437bf3602b8)", "node 0.5.4 (5437bf3602b8)", "CLI 0.5.3 (7467135d8cb8)"])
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
    await expect(kpis).toContainText("3 task runs · 1 bot runs · 2 services · 0 scheduled runs");
    for (const name of ["CPU", "Memory used", "Disk used", "Running runs by kind"])
      await expect(page.getByRole("figure", { name })).toBeVisible();
    // Stacked chart: a legend names every kind.
    const runs = page.getByRole("figure", { name: "Running runs by kind" });
    for (const k of ["Task runs", "Bot runs", "Services", "Scheduled runs"])
      await expect(runs.getByRole("list", { name: "Legend" })).toContainText(k);
    await expect(page.getByRole("region", { name: "Running now" })).toContainText("harvis 2, tiktape");
    // Runtimes, read only: one meter per line (week, spend, none), out of
    // credit with no end time; no action buttons and no CLI hints.
    const rts = page.getByRole("region", { name: "Runtimes" });
    const rows = rts.getByRole("row");
    await expect(rows).toHaveCount(5);
    await expect(rows.nth(1)).toHaveText(/Claude 1\s*Claude\s*working\s*20% of week\s*2/);
    await expect(rows.nth(2)).toHaveText(/Claude 2\s*Claude\s*working\s*\$1\.84 this week\s*1/);
    await expect(rows.nth(3)).toHaveText(/Claude 3\s*Claude\s*out of credit\s*\$12\.00 this week\s*0/);
    await expect(rows.nth(4)).toHaveText(/Codex 1\s*Codex\s*working\s*–\s*0/);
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
