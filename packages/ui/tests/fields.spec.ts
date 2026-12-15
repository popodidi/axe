import { expect, test, type Page } from "@playwright/test";

/**
 * The soft rounded scale on the lab page (task 3590), in both themes: each
 * tier's computed radius, one focus boundary on a composite InputBox at its
 * rounded outer edge (the bare field inside draws none), and one-line text
 * and placeholders on the vertical center of Input, Search and InputBox.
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
  test(`rounded tiers, InputBox focus and centered fields (${theme})`, async ({ page }) => {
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

    // Focus: the box draws the ring on its rounded edge; the inner field none.
    await inner.focus();
    const ring = await box.evaluate((el) => {
      const s = getComputedStyle(el);
      return { style: s.outlineStyle, width: s.outlineWidth, radius: s.borderTopLeftRadius };
    });
    expect(ring).toEqual({ style: "solid", width: "2px", radius: "12px" });
    expect(await inner.evaluate((el) => getComputedStyle(el).outlineStyle)).toBe("none");
    expect(await inner.evaluate((el) => getComputedStyle(el).boxShadow)).toBe("none");
    await page.keyboard.press("Tab");
    // Focus moved to the Send button: the box still contains focus.
    expect(await box.evaluate((el) => el.matches(":focus-within"))).toBe(true);
    await page.getByLabel("Plain").focus();
    expect(await box.evaluate((el) => getComputedStyle(el).outlineStyle)).toBe("none");
    // A plain Input's own ring follows its 12px radius (outline traces it).
    expect(await page.getByLabel("Plain").evaluate((el) => getComputedStyle(el).outlineStyle)).toBe("solid");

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
