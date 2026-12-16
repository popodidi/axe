import { expect, test, type Page } from "@playwright/test";

/**
 * The soft rounded scale on the lab page (task 3590), in both themes: each
 * tier's computed radius, no focus ring anywhere (owner msg #118, task 3674:
 * mouse or keyboard, fields, boxes and buttons), and one-line text and
 * placeholders on the vertical center of Input, Search and InputBox.
 */

const radius = (page: Page, selector: string) =>
  page.locator(selector).first().evaluate((el) => getComputedStyle(el).borderTopLeftRadius);

/** Vertical offset of the field's content box center from its border box center. */
const offCenter = (page: Page, selector: string) =>
  page.locator(selector).first().evaluate((el) => {
    const s = getComputedStyle(el);
    const top = parseFloat(s.paddingTop) + parseFloat(s.borderTopWidth);
    const bottom = parseFloat(s.paddingBottom) + parseFloat(s.borderBottomWidth);
    const r = el.getBoundingClientRect();
    const lineBox = parseFloat(s.lineHeight);
    return { delta: Math.abs(top - bottom), fits: r.height - top - bottom >= lineBox - 0.5 };
  });

for (const theme of ["dark", "light"] as const)
  test(`rounded tiers, no focus ring and centered fields (${theme})`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto("/");
    if (theme === "light") await page.evaluate(() => (document.documentElement.dataset.theme = "light"));

    const fields = page.getByTestId("fields");
    // Tiers: controls 10, inputs 12, pills 99; overlays below.
    expect(await radius(page, "header button")).toBe("10px");
    expect(await radius(page, '[data-testid="fields"] > input')).toBe("12px");
    expect(await radius(page, '[data-testid="box"]')).toBe("12px");
    expect(await fields.locator("span").filter({ hasText: "pending" }).first().evaluate((el) => {
      // The pill is the StatusPill's own element or its nearest styled box.
      for (let n: Element | null = el; n; n = n.parentElement)
        if (getComputedStyle(n).borderTopLeftRadius !== "0px") return getComputedStyle(n).borderTopLeftRadius;
      return "0px";
    })).toBe("99px");

    // Single-line text and placeholders are centered in every field.
    for (const sel of ['[data-testid="fields"] > input[aria-label="Plain"]', 'input[aria-label="Find"]', 'input[aria-label="Message"]']) {
      const c = await offCenter(page, sel);
      expect(c.delta, sel).toBeLessThanOrEqual(0.5);
      expect(c.fits, sel).toBe(true);
    }
    const box = page.getByTestId("box");
    const inner = page.getByLabel("Message");
    const [b, i] = [await box.boundingBox(), await inner.boundingBox()];
    expect(Math.abs(b!.y + b!.height / 2 - (i!.y + i!.height / 2))).toBeLessThanOrEqual(1);

    // No focus ring: neither the box nor the field inside, by mouse or keyboard.
    const outline = (el: Element) => getComputedStyle(el).outlineStyle;
    await inner.click();
    expect(await box.evaluate(outline)).toBe("none");
    expect(await inner.evaluate(outline)).toBe("none");
    expect(await inner.evaluate((el) => getComputedStyle(el).boxShadow)).toBe("none");
    await page.keyboard.press("Tab");
    // Focus moved to the Send button: the box still contains focus, no ring.
    expect(await box.evaluate((el) => el.matches(":focus-within"))).toBe(true);
    expect(await box.evaluate(outline)).toBe("none");
    await page.getByLabel("Plain").click();
    expect(await page.getByLabel("Plain").evaluate(outline)).toBe("none");
    // Every keyboard stop on the page: focus-visible, and still no ring.
    await page.locator("body").focus();
    let stops = 0;
    for (let i = 0; i < 12; i++) {
      await page.keyboard.press("Tab");
      const seen = await page.evaluate(() => {
        const el = document.activeElement;
        if (!el || el === document.body) return null;
        return { visible: el.matches(":focus-visible"), style: getComputedStyle(el).outlineStyle };
      });
      if (!seen) continue;
      stops++;
      expect(seen).toEqual({ visible: true, style: "none" });
    }
    expect(stops).toBeGreaterThan(3);

    // Overlays: popovers 16, dialogs 20.
    await page.getByRole("button", { name: "Cron" }).first().click();
    const pop = page.getByRole("dialog").filter({ hasText: "Next runs" });
    await expect(pop).toBeVisible();
    expect(await pop.evaluate((el) => {
      for (let n: Element | null = el; n; n = n.parentElement)
        if (getComputedStyle(n).borderTopLeftRadius !== "0px") return getComputedStyle(n).borderTopLeftRadius;
      return "0px";
    })).toBe("16px");
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Rename…" }).click();
    const dialog = page.getByRole("dialog", { name: "Rename bot" });
    await expect(dialog).toBeVisible();
    expect(await dialog.evaluate((el) => getComputedStyle(el).borderTopLeftRadius)).toBe("20px");
  });
