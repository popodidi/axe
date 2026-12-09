import { expect, type Page } from "@playwright/test";
// Stats' inner tabs (app/dashboard.tsx `statsLabels`): Cost, Attention and
// Node were views until task 3033.
const statsTabs = ["Delivery", "Cost", "Attention", "Node"];
/** The Stats tab named `name`. */
export const statsTab = (page: Page, name: string) =>
  page.getByRole("tablist", { name: "Stats" }).getByRole("tab", { name, exact: true });
/** Opens view `name` from the navigation as a user would: on phones through
 * the views menu, and a Stats tab (`Cost`) through Stats and its tab. */
export async function openView(page: Page, name: string) {
  const tab = statsTabs.includes(name) ? name : null;
  if (tab && (await statsTab(page, tab).isVisible())) return statsTab(page, tab).click();
  const menu = page.getByRole("button", { name: /^Views: / });
  // A press before hydration does nothing: press until the menu opens.
  if (await menu.isVisible())
    await expect(async () => {
      if ((await menu.getAttribute("aria-expanded")) !== "true") await menu.click();
      await expect(menu).toHaveAttribute("aria-expanded", "true", { timeout: 1000 });
    }).toPass();
  const view = page
    .getByRole("navigation", { name: "Views" })
    .getByRole("button", { name: tab ? "Stats" : name, exact: true });
  await view.click();
  // The next step acts on the view it opened, not the one it left (a CSS
  // locator: on phones the closed menu hides the views from role queries).
  await expect(page.locator('#app-views [aria-current="page"]')).toHaveText(
    new RegExp(`^${tab ? "Stats" : name}`),
  );
  if (tab) {
    await statsTab(page, tab).click();
    await expect(statsTab(page, tab)).toHaveAttribute("aria-selected", "true");
  }
}
