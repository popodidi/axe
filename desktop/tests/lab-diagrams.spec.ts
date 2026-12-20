/**
 * Markdown parity with the portal (task 4140): Desktop's chat messages and
 * `axe.doc` panes render through the shared @axe-os/ui renderer, so a
 * ```mermaid fence draws as a diagram (never as plain code with a Copy),
 * math is typeset and a callout gets its label, in both themes. Synthetic
 * content only.
 *
 * When `AXE_SCREENSHOT_DIR` is set (local verification only, never in CI),
 * saves screenshots there for the parity gallery.
 */
import { expect, test, type Locator, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

type Lab = {
  api: {
    say: (chat: number, sender: string, text: string) => unknown;
    docs: Map<string, { path: string; version: string; kind: string; content: string; size?: number; updated_at?: string }>;
    setAppSettings: (p: { theme: "dark" | "light" }) => Promise<unknown>;
  };
  hud: { getState: () => { setForm: (f: string) => void } };
  workspace: {
    getState: () => {
      splitPaneManual: (input: Record<string, unknown>) => { ok: boolean; value?: { pane: { paneId: string } } };
    };
  };
};

const BODY = [
  "## Pipeline",
  "```mermaid\nflowchart LR\n  A[Ingest] --> B{Check}\n  B -->|ok| C[Publish]\n```",
  "Euler: $e^{i\\pi} + 1 = 0$, and $$\\sum_{k=1}^{n} k$$.",
  "> [!NOTE]\n> Diagrams follow the theme.",
  "```sh\necho hi\n```",
].join("\n\n");

const SHOT_DIR = process.env.AXE_SCREENSHOT_DIR;
async function shot(target: Page | Locator, name: string) {
  if (!SHOT_DIR) return;
  mkdirSync(SHOT_DIR, { recursive: true });
  await target.screenshot({ path: join(SHOT_DIR, name) });
}

async function expectRendered(root: Locator) {
  const drawn = root.locator('[data-mermaid="rendered"]');
  await expect(drawn).toHaveCount(1);
  await expect(drawn.locator("svg")).toBeVisible();
  await expect(drawn).toContainText("Ingest");
  // Not plain code: no mermaid source left anywhere in the message.
  await expect(root.locator("code", { hasText: "flowchart LR" })).toHaveCount(0);
  await expect(root.locator('[data-math="rendered"] .katex')).toHaveCount(2);
  await expect(root.locator('[data-callout="note"]')).toContainText("Note");
  await expect(root.locator("code.hljs").first()).toContainText("echo hi");
}

const setTheme = (page: Page, theme: "dark" | "light") =>
  page.evaluate((t) => (window as unknown as { lab: Lab }).lab.api.setAppSettings({ theme: t }), theme);

test("a chat message draws Mermaid, math and callouts like the portal", async ({ page }) => {
  await page.setViewportSize({ width: 1200, height: 900 });
  await page.goto("/");
  await expect(page.locator('[data-pane="primary"] [role="log"] article').first()).toBeVisible();
  await page.evaluate((body) => (window as unknown as { lab: Lab }).lab.api.say(1, "bot:cos", body), BODY);
  const message = page.locator('[data-pane="primary"] [role="log"] article', { hasText: "Euler" });
  for (const theme of ["dark", "light"] as const) {
    await setTheme(page, theme);
    await expectRendered(message);
    // Plain fenced code keeps the chat's Copy; the diagram has none.
    await expect(message.locator("div:has(> pre code.hljs) > button", { hasText: "Copy" })).toHaveCount(1);
    await expect(message.locator("[data-mermaid] button")).toHaveCount(0);
    await shot(message, `desktop-chat-${theme}.png`);
  }
});

test("an axe.doc pane draws Mermaid, math and callouts like the portal", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/?state=canvas");
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await expect(page.getByTestId("workspace")).toBeVisible();
  const paneId = await page.evaluate((body) => {
    const lab = (window as unknown as { lab: Lab }).lab;
    lab.hud.getState().setForm("side");
    const content = `# Diagrams\n\n${body}`;
    lab.api.docs.set("guides/diagrams.md", {
      path: "guides/diagrams.md",
      version: "v1",
      kind: "file",
      content,
      size: content.length,
      updated_at: "2026-12-20T00:00:00Z",
    });
    return lab.workspace.getState().splitPaneManual({
      componentId: "axe.doc",
      bindings: { path: "guides/diagrams.md" },
      position: "replace",
      focus: true,
    }).value!.pane.paneId;
  }, BODY);
  const doc = page.getByTestId(`doc-preset-${paneId}`).locator('[data-doc-kind="markdown"]');
  for (const theme of ["dark", "light"] as const) {
    await setTheme(page, theme);
    await expectRendered(doc);
    await shot(page, `desktop-doc-${theme}.png`);
  }
});
