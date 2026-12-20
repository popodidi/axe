import { expect, test } from "@playwright/test";

/**
 * The shared Markdown renderer in a real browser (tests/lab/markdown.tsx),
 * in both themes: a mermaid fence draws as an SVG (never left as code), one
 * that does not parse keeps its source with Mermaid's whole error, math is
 * typeset by KaTeX, a callout gets its label, and a theme switch redraws
 * the diagram in the new theme's tokens.
 */
for (const theme of ["dark", "light"] as const)
  test(`Mermaid, math and callouts render (${theme})`, async ({ page }) => {
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto("/markdown.html");
    if (theme === "light") await page.evaluate(() => (document.documentElement.dataset.theme = "light"));

    const drawn = page.locator('[data-mermaid="rendered"]');
    await expect(drawn).toHaveCount(1);
    await expect(drawn.locator("svg")).toBeVisible();
    await expect(drawn).toContainText("Ingest");
    await expect(drawn).toContainText("Publish");
    await expect(page.locator("code.language-mermaid", { hasText: "Ingest" })).toHaveCount(0);

    const failed = page.locator('[data-mermaid="error"]');
    await expect(failed.locator("code.language-mermaid")).toContainText("A --> --> ((");
    const note = failed.getByRole("note");
    await expect(note).toContainText(/Parse error on line \d+:/);
    await expect(note).toContainText("Expecting");

    await expect(page.locator('[data-math="rendered"] .katex')).toHaveCount(2);
    await expect(page.locator('[data-math="rendered"] .katex-display')).toHaveCount(1);
    await expect(page.getByText("at $19 and $29 the price stays text.")).toBeVisible();
    await expect(page.locator('[data-callout="tip"]')).toContainText("Tip");
    await expect(page.locator("code.hljs .hljs-keyword").first()).toHaveText("const");

    // Node fill is the theme's --surface-2, and follows a switch.
    const fill = () =>
      drawn.locator(".node rect, .node polygon").first().evaluate((e) => getComputedStyle(e).fill);
    const token = (name: string) =>
      page.evaluate((n) => {
        const el = document.createElement("div");
        el.style.color = `var(${n})`;
        document.body.append(el);
        const c = getComputedStyle(el).color;
        el.remove();
        return c;
      }, name);
    await expect.poll(fill).toBe(await token("--surface-2"));
    await page.evaluate(() => {
      const root = document.documentElement;
      if (root.dataset.theme === "light") delete root.dataset.theme;
      else root.dataset.theme = "light";
    });
    await expect.poll(fill).toBe(await token("--surface-2"));
    expect(errors).toEqual([]);
  });
