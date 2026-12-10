import { test, expect, type Page } from "@playwright/test";
import { choose, mockDesk, mockStatsHistory, tasks } from "./fixtures";
// Owner #8818: with ten owners the six cycled colors repeated ("No owner" and
// bot:tn-cos both teal). Every legend entry must now have its own color, "No
// owner" a muted grey and the fold beyond eight hues a separate "Other" grey.
const base = "/?server=http://axe.test&view=stats";
const now = Date.parse("2026-10-29T12:00:00Z");
const owners = [
  "",
  ...["agy", "axe", "cc", "ds", "hlab", "pi", "rake", "tn", "tt", "zz"].map(
    (b) => `bot:${b}`,
  ),
];
const ids = Array.from({ length: 66 }, (_, i) => 4000 + i);
const ownerOf = (id: number) => owners[(id - 4000) % owners.length];
const done = (id: number) => now - 3600000 - (id - 4000) * 7200000;
async function fixture(page: Page) {
  await page.clock.setFixedTime(new Date(now));
  await mockDesk(
    page,
    ids.map((id) => ({
      ...tasks[7],
      id,
      title: `Color task ${id}`,
      owner: ownerOf(id),
      state: "done",
      created_at: new Date(done(id) - 3600000).toISOString(),
    })),
  );
  await mockStatsHistory(
    page,
    ids,
    (id) => [
      {
        id: 20,
        kind: "state",
        from_value: "pending",
        to_value: "done",
        at: new Date(done(id)).toISOString(),
      },
    ],
    [],
  );
}
const swatches = (page: Page) =>
  page
    .getByRole("figure", { name: "Completions per day" })
    .getByRole("list", { name: "Legend" })
    .locator("li")
    .evaluateAll((lis) =>
      lis.map((li) => [
        li.textContent ?? "",
        getComputedStyle(li.querySelector("rect")!).fill,
      ]),
    );
const token = (page: Page, name: string) =>
  page.evaluate(
    (n) => {
      const probe = document.createElement("div");
      probe.style.color = `var(${n})`;
      document.body.append(probe);
      const c = getComputedStyle(probe).color;
      probe.remove();
      return c;
    },
    name,
  );
for (const width of [1280, 390])
  test(`Completions per day gives every owner its own color at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    await fixture(page);
    await page.goto(base);
    await choose(page.getByLabel("Split by", { exact: true }), "owner");
    for (const theme of ["dark", "light"]) {
      await page.evaluate((t) => {
        if (t === "light") document.documentElement.dataset.theme = "light";
      }, theme);
      const legend = await swatches(page);
      // Ten bots, equal counts: the first eight keep a hue, bot:tt and
      // bot:zz fold into Other; No owner stays.
      expect(legend.map(([l]) => l)).toHaveLength(10);
      expect(legend.map(([l]) => l)).toContain("No owner");
      expect(legend.map(([l]) => l)).toContain("Other (2 groups)");
      expect(new Set(legend.map(([, f]) => f)).size).toBe(legend.length);
      const fill = Object.fromEntries(legend);
      expect(fill["No owner"]).toBe(await token(page, "--series-none"));
      expect(fill["Other (2 groups)"]).toBe(await token(page, "--series-other"));
      await page
        .getByRole("figure", { name: "Completions per day" })
        .screenshot({ path: test.info().outputPath(`completions-${theme}-${width}.png`) });
    }
  });
