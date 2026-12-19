/**
 * Real-Chromium browser acceptance suite for `axe.doc` source code & plain-text
 * rendering (task 4052):
 * - Monospaced code view with distinct light/dark syntax colors
 * - Quiet CSS ::before line-number gutter excluded from DOM selection & Copy
 * - Exact whitespace, tabs, blank lines, underscores, backticks, HTML-like
 *   strings, and Unicode fidelity
 * - Horizontal scrolling vs Wrap toggle across wide and narrow split panes
 * - Markdown doc preserved alongside code doc
 */
import { expect, test, type Page } from "@playwright/test";

type DocCodeLabHandle = {
  api: {
    docs: Map<string, { path: string; version: string; kind: string; content: string; size?: number; updated_at?: string }>;
    docLogs: Map<string, Array<{ version: string; at: string; author?: string; message?: string }>>;
    clipboard: string[];
    setAppSettings: (p: { theme: "dark" | "light" }) => Promise<unknown>;
  };
  hud: {
    getState: () => { setForm: (f: string) => void };
  };
  workspace: {
    getState: () => {
      splitPaneManual: (input: Record<string, unknown>) => { ok: boolean; value?: { pane: { paneId: string } } };
    };
  };
};

const SYNTHETIC_PY = [
  '"""Synthetic scheduler panel with _underscores_ and `backticks`."""',
  "",
  "from dataclasses import dataclass",
  "",
  "@dataclass",
  "class TaskPanel:",
  "    def __init__(self, *args, **kwargs):",
  "\tself._name = kwargs.get('name', 'café — 日本語 🚀')",
  '\tself._raw_html = "<script>window.__xss = 1</script><div class=\\"ok\\">safe</div>"',
  "",
  "    def format_long_line(self, prefix: str) -> str:",
  '        # Long line to exercise horizontal scroll and optional soft-wrapping cleanly inside narrow and wide canvas panes',
  '        return f"{prefix}: {self._name} :: __init__(*args, **kwargs) :: `raw_backticks` :: very_long_identifier_segment_alpha_beta_gamma_delta_epsilon"',
  "",
].join("\n");

const SYNTHETIC_PLAIN = "plain_entry\t_not_italic_\n\n  *not_bullet* `not_code`\n";

async function seedAndOpenDocs(page: Page, width = 1440, height = 900) {
  await page.setViewportSize({ width, height });
  await page.goto("/?state=canvas");
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await expect(page.getByTestId("workspace")).toBeVisible();

  const paneIds = await page.evaluate(
    ({ py, plain }) => {
      const lab = (window as unknown as { lab: DocCodeLabHandle }).lab;
      lab.hud.getState().setForm("side");
      lab.api.docs.set("tools/scheduler_panel.py", {
        path: "tools/scheduler_panel.py",
        version: "c0de123456780000000000000000000000000000",
        kind: "file",
        content: py,
        size: py.length,
        updated_at: "2026-12-19T02:00:00Z",
      });
      lab.api.docLogs.set("tools/scheduler_panel.py", [
        { version: "c0de123456780000000000000000000000000000", at: "2026-12-19T02:00:00Z", author: "bot:axe-os", message: "synthetic python fixture" },
      ]);
      lab.api.docs.set("notes/raw.log", {
        path: "notes/raw.log",
        version: "a110123456780000000000000000000000000000",
        kind: "file",
        content: plain,
        size: plain.length,
        updated_at: "2026-12-19T02:00:00Z",
      });

      const ws = lab.workspace.getState();
      const pyRes = ws.splitPaneManual({
        componentId: "axe.doc",
        bindings: { path: "tools/scheduler_panel.py" },
        position: "replace",
        focus: true,
      });
      const mdRes = ws.splitPaneManual({
        componentId: "axe.doc",
        bindings: { path: "guides/release-checklist.md" },
        position: "right",
        focus: false,
      });
      return {
        pyPaneId: pyRes.value!.pane.paneId,
        mdPaneId: mdRes.value!.pane.paneId,
      };
    },
    { py: SYNTHETIC_PY, plain: SYNTHETIC_PLAIN },
  );

  return paneIds;
}

test("renders source code with syntax colors in dark & light themes, excludes line numbers from selection & copy, toggles wrap/scroll, and keeps Markdown intact", async ({
  page,
}) => {
  const { pyPaneId, mdPaneId } = await seedAndOpenDocs(page, 1440, 900);
  const pyPane = page.getByTestId(`doc-preset-${pyPaneId}`);
  const mdPane = page.getByTestId(`doc-preset-${mdPaneId}`);

  await expect(pyPane.locator("[data-code-viewer]")).toBeVisible();
  await expect(pyPane.locator("[data-code-language-label]")).toHaveText("Python");
  await expect(mdPane.locator('[data-doc-kind="markdown"]')).toBeVisible();
  await expect(mdPane.getByRole("heading", { level: 1, name: "Release Checklist" })).toBeVisible();

  // Verify syntax colors differ from base text in BOTH dark and light themes.
  for (const theme of ["dark", "light"] as const) {
    await page.evaluate((t) => (window as unknown as { lab: DocCodeLabHandle }).lab.api.setAppSettings({ theme: t }), theme);
    if (theme === "light") {
      await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
    } else {
      await expect(page.locator("html")).not.toHaveAttribute("data-theme", "light");
    }

    const styles = await pyPane.evaluate((el) => {
      const code = el.querySelector("code")!;
      const kw = el.querySelector(".hljs-keyword")!;
      const str = el.querySelector(".hljs-string")!;
      const comment = el.querySelector(".hljs-comment")!;
      return {
        fontFamily: getComputedStyle(code).fontFamily,
        baseColor: getComputedStyle(code).color,
        kwColor: getComputedStyle(kw).color,
        strColor: getComputedStyle(str).color,
        commentColor: getComputedStyle(comment).color,
      };
    });
    expect(styles.kwColor).not.toBe(styles.baseColor);
    expect(styles.strColor).not.toBe(styles.baseColor);
    expect(styles.commentColor).not.toBe(styles.baseColor);
    expect(styles.kwColor).not.toBe(styles.strColor);
  }

  // Selection inside <code> excludes CSS ::before line numbers.
  const selectedText = await pyPane.evaluate((el) => {
    const code = el.querySelector("code")!;
    const range = document.createRange();
    range.selectNodeContents(code);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);
    return sel.toString();
  });
  // Chromium Selection.toString() strips the trailing newline after the final block line;
  // every line, tab, blank line, underscore, backtick, HTML-like string, and Unicode char is preserved without line numbers.
  expect(selectedText).toBe(SYNTHETIC_PY.replace(/\n$/, ""));
  expect(selectedText).not.toMatch(/^\s*1\s*"""/);

  // Copy button keeps stable width and copies exact original source without line numbers.
  const copyBtn = pyPane.getByRole("button", { name: "Copy tools/scheduler_panel.py" });
  const beforeBox = (await copyBtn.boundingBox())!;
  await copyBtn.click();
  await expect(copyBtn).toHaveText("Copied");
  const afterBox = (await copyBtn.boundingBox())!;
  expect(Math.abs(afterBox.width - beforeBox.width)).toBeLessThanOrEqual(2);
  const copied = await page.evaluate(() => (window as unknown as { lab: DocCodeLabHandle }).lab.api.clipboard[0]);
  expect(copied).toBe(SYNTHETIC_PY);

  // Horizontal scroll when wrap is off; no horizontal overflow when wrap is on.
  const scroller = pyPane.locator("pre[data-wrap]");
  await expect(scroller).toHaveAttribute("data-wrap", "false");
  const overflowOff = await scroller.evaluate((el) => el.scrollWidth - el.clientWidth);
  expect(overflowOff).toBeGreaterThan(20);

  await pyPane.getByRole("button", { name: "Wrap" }).click();
  await expect(scroller).toHaveAttribute("data-wrap", "true");
  const overflowOn = await scroller.evaluate((el) => el.scrollWidth - el.clientWidth);
  expect(overflowOn).toBeLessThanOrEqual(1);

  // Narrow viewport keeps code viewer usable without horizontal page overflow.
  await page.setViewportSize({ width: 820, height: 720 });
  await expect(pyPane.locator("[data-code-viewer]")).toBeVisible();
  const narrowOverflow = await scroller.evaluate((el) => el.scrollWidth - el.clientWidth);
  expect(narrowOverflow).toBeLessThanOrEqual(1);

  // Confirm no script execution from HTML-like string.
  const xss = await page.evaluate(() => (window as unknown as { __xss?: number }).__xss);
  expect(xss).toBeUndefined();

  // Focused reading mode (task 4033) works on code docs without requiring a Markdown TOC:
  // close the Markdown split so the Python pane is wide, enter reading mode, verify code widens, then exit.
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.getByTestId(`canvas-pane-${mdPaneId}`).getByRole("button", { name: /^Close /i }).click();
  await expect(page.getByTestId("canvas-workspace")).toHaveAttribute("data-pane-count", "1");
  await page.waitForTimeout(350);

  const pyHeader = page.getByTestId(`pane-header-${pyPaneId}`);
  const widthBeforeReading = (await pyPane.locator("[data-code-viewer]").boundingBox())!.width;
  await pyHeader.getByRole("button", { name: /Enter reading mode/i }).click();
  await expect(pyHeader.getByRole("button", { name: /Exit reading mode/i })).toBeVisible();
  await page.waitForTimeout(350);
  const widthInReading = (await pyPane.locator("[data-code-viewer]").boundingBox())!.width;
  expect(widthInReading).toBeGreaterThan(widthBeforeReading + 60);
  await expect(pyPane.locator("[data-toc-rail]")).toHaveCount(0);

  await pyHeader.getByRole("button", { name: /Exit reading mode/i }).click();
  await expect(pyHeader.getByRole("button", { name: /Enter reading mode/i })).toBeVisible();
  await page.waitForTimeout(350);
  const widthAfterExit = (await pyPane.locator("[data-code-viewer]").boundingBox())!.width;
  expect(widthAfterExit).toBeCloseTo(widthBeforeReading, -1);
});
