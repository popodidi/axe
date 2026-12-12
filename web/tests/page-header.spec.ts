import { test, expect } from "@playwright/test";
import { mockBots } from "./bots-fixture";
import { openView } from "./nav";

// Every view opens with Settings' title section (owner #8758, #8761, task
// 3127): an h1 with the view's name and a lede in the "View header" card,
// holding the list views' shared search and filters (the Store's too). Bots
// is the first view.
const lists = ["Bots", "Tasks", "Routines", "Services", "Goals", "Store"];

for (const width of [1440, 390]) {
  test(`every view has the title section ${width}`, async ({ page }, info) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.setViewportSize({ width, height: 900 });
    await mockBots(page);
    await page.goto("/tasks?server=http://axe.test");
    const nav = page.locator("#app-views > button");
    await expect(nav.first()).toHaveText(/^Bots/);
    for (const name of [...lists, "Access", "Settings"]) {
      await openView(page, name);
      const header = page.getByRole("region", { name: "View header" });
      await expect(header).toHaveCount(1);
      await expect(header.getByRole("heading", { level: 1, name, exact: true })).toBeVisible();
      await expect(header.locator("p").first()).not.toBeEmpty();
      if (!["Access", "Settings", "Store"].includes(name))
        await expect(header.getByRole("searchbox")).toBeVisible();
      // The header starts the pane: nothing above it but the pane's padding.
      const top = await header.evaluate((h) => {
        const pane = document.getElementById("list-pane")!;
        return h.getBoundingClientRect().top - pane.getBoundingClientRect().top;
      });
      expect(top).toBeLessThan(40);
      await page.screenshot({ path: info.outputPath(`${name.toLowerCase()}-${width}.png`) });
    }
  });
}
