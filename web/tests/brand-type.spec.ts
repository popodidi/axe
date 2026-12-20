import { test, expect } from "@playwright/test";
import { mockDesk } from "./fixtures";
// The Portal's type is the axe-os.io site's: Inter for text, DM Mono for code,
// both served by the Portal itself (@axe-os/ui fonts.css), and the "Axe OS"
// wordmark is text only (the logo mark is the app icon).
const base = "/tasks?server=http://axe.test";
const style = (el: Element) => {
  const cs = getComputedStyle(el);
  return { family: cs.fontFamily, weight: cs.fontWeight, stroke: cs.webkitTextStrokeWidth, tracking: cs.letterSpacing, size: cs.fontSize };
};

test("Inter and DM Mono load from the Portal, and the wordmark is text in Inter", async ({ page }) => {
  const fonts: string[] = [];
  page.on("request", (r) => {
    if (r.resourceType() === "font") fonts.push(r.url());
  });
  await mockDesk(page);
  await page.goto(base);
  const brand = page.locator("#app-nav").getByText("Axe OS", { exact: true });
  await expect(brand).toBeVisible();
  // No logo tile beside it: the brand row holds only text and the collapse toggle.
  await expect(page.locator("#app-nav img, #app-nav [role=img], #app-nav [data-app-mark]")).toHaveCount(0);
  const mark = await brand.evaluate(style);
  expect(mark.family).toMatch(/^Inter,/);
  expect(mark.weight).toBe("400");
  // Tight tracking (-0.07em) and a hairline stroke (0.034em) at 18 px.
  expect(mark.size).toBe("18px");
  expect(parseFloat(mark.tracking)).toBeCloseTo(-1.26, 2);
  expect(parseFloat(mark.stroke)).toBeCloseTo(0.612, 2);
  // The 11 px subtitle keeps even letter spacing where Chromium would hint
  // its advances to whole pixels ("Co ntrol pla ne").
  const subtitle = page.locator("#app-nav").getByText("Control plane");
  expect(await subtitle.evaluate((el) => getComputedStyle(el).textRendering)).toBe("geometricprecision");
  expect(await brand.evaluate((el) => getComputedStyle(el).textRendering)).toBe("auto");
  expect((await page.locator("body").evaluate(style)).family).toMatch(/^Inter,/);
  expect((await page.locator("#list-heading").evaluate(style)).family).toMatch(/^Inter,/);
  await page.evaluate(() => document.fonts.ready);
  const loaded = (family: string) =>
    page.evaluate((f) => [...document.fonts].some((face) => face.family.replace(/"/g, "") === f && face.status === "loaded"), family);
  await expect.poll(() => loaded("Inter")).toBe(true);
  // DM Mono is the mono token; it loads once mono text renders.
  await page.evaluate(() => {
    const code = document.createElement("code");
    code.style.fontFamily = "var(--font-mono)";
    code.textContent = "axe task list";
    document.body.append(code);
  });
  expect((await page.locator("body > code").evaluate(style)).family).toMatch(/^"DM Mono",/);
  await expect.poll(() => loaded("DM Mono")).toBe(true);
  // Every font comes from the Portal's own origin.
  expect(fonts.length).toBeGreaterThan(0);
  for (const url of fonts) expect(new URL(url).origin).toBe(new URL(page.url()).origin);
  expect(fonts.some((u) => /\.woff2$/.test(u) && /dm-mono/.test(u))).toBe(true);
});

test("the doc page's way home is the text wordmark alone", async ({ page }) => {
  await mockDesk(page);
  await page.goto("/d/notes/x.md?server=http://axe.test");
  const home = page.getByRole("link", { name: "Axe OS home" });
  await expect(home).toHaveText("Axe OS");
  await expect(home.locator("img, [role=img], [data-app-mark], span[aria-hidden]")).toHaveCount(0);
  expect((await home.evaluate(style)).family).toMatch(/^Inter,/);
});
