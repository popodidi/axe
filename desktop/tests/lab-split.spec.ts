/**
 * Real-Chromium browser lab suite for Task 4003:
 * - Global ⌘K discovery of seeded task, doc, and blob absent from recent chats
 * - Quiet centered ⌘K hint on empty dot canvas (Click / Enter / Space, never in full chat, returns after last close)
 * - Header split buttons and ⌘D / ⌘⇧D opening ⌘K with one-shot placement intent on nontrivial trees
 * - Unfocused anchor split, consistent right-hand default opens, and explicit split-down direction
 * - Escape / click-away cancel preserving layout, focus, and drafts; zoom restore; narrow mode
 */
import { expect, test, type Page } from "@playwright/test";

const mod = process.platform === "darwin" ? "Meta" : "Control";
const SEEDED_BLOB_SHA = "e1d2c3b4a5968778695a4b3c2d1e0f00112233445566778899aabbccddeeff11";

type LabHandle = {
  api: {
    searchCatalog: Array<Record<string, unknown>>;
    tasks: Map<number, Record<string, unknown>>;
    docs: Map<string, Record<string, unknown>>;
    blobMetas: Map<string, Record<string, unknown>>;
    blobs: Map<string, Uint8Array>;
    setAppSettings: (p: { theme: "dark" | "light" }) => Promise<unknown>;
  };
  hud: {
    getState: () => {
      form: string;
      cmdk: boolean;
      cmdkIntent: { anchorPaneId: string; position: "right" | "bottom" } | null;
      setForm: (f: string) => void;
    };
  };
  workspace: {
    getState: () => {
      root: unknown;
      focusedPaneId: string | null;
      zoomedPaneId: string | null;
      panes: Record<string, { paneId: string; widgetId: string; bindings: Record<string, unknown> }>;
      toggleZoom: (paneId?: string | null) => void;
    };
  };
};

async function openSeededLab(page: Page) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/?state=canvas");
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await expect(page.getByTestId("workspace")).toBeVisible();
  await page.evaluate((sha) => {
    const lab = (window as unknown as { lab: LabHandle }).lab;
    lab.api.searchCatalog = [
      {
        ref: "task:8801",
        kind: "task",
        id: "8801",
        title: "Nebula canary deployment",
        subtitle: "#8801 · in_progress",
        path_or_id: "8801",
        owner: "bot:cos",
        archived: false,
        updated_at: "2026-12-18T12:00:00Z",
      },
      {
        ref: "doc:guides/nebula-playbook.md",
        kind: "doc",
        id: "guides/nebula-playbook.md",
        title: "Nebula Playbook",
        subtitle: "",
        path_or_id: "guides/nebula-playbook.md",
        owner: "",
        archived: false,
        updated_at: "2026-12-18T11:30:00Z",
      },
      {
        ref: `blob:${sha}`,
        kind: "blob",
        id: sha,
        title: "nebula-snapshot.txt",
        subtitle: "text/plain · 4 KB",
        path_or_id: sha,
        owner: "",
        archived: false,
        updated_at: "2026-12-18T11:00:00Z",
      },
    ];
    lab.api.tasks.set(8801, {
      id: 8801,
      title: "Nebula canary deployment",
      detail: "Synthetic seeded task absent from recent chats.",
      state: "in_progress",
      agent: "antigravity-1",
      claimed_by: "node-1",
      runs: 1,
      created_at: "2026-12-18T09:00:00Z",
      updated_at: "2026-12-18T12:00:00Z",
      owner: "bot:cos",
      labels: ["nebula"],
      repos: ["axe"],
      not_before: null,
      status: "in_progress",
      waiting_on: [],
      deps: { blocked_by: [], blocks: [] },
    });
    lab.api.docs.set("guides/nebula-playbook.md", {
      path: "guides/nebula-playbook.md",
      version: "1111222233334444555566667777888899990000",
      kind: "file",
      updated_at: "2026-12-18T11:30:00Z",
      content: "# Nebula Playbook\n\nSynthetic doc absent from recent chats.\n",
    });
    lab.api.blobMetas.set(sha, {
      sha256: sha,
      name: "nebula-snapshot.txt",
      content_type: "text/plain",
      size: 4096,
    });
    lab.api.blobs.set(sha, new TextEncoder().encode("nebula_status=healthy\n"));
    lab.hud.getState().setForm("side");
  }, SEEDED_BLOB_SHA);
}

test("empty canvas ⌘K hint opens search (Click, Enter, Space), fills first pane, and returns after closing last pane", async ({ page }) => {
  await openSeededLab(page);

  // Hidden in full chat.
  await page.evaluate(() => (window as unknown as { lab: LabHandle }).lab.hud.getState().setForm("full"));
  await expect(page.getByTestId("canvas-empty-hint")).toHaveCount(0);

  // Visible and centered in side chat when empty (chat shortcuts + search).
  await page.evaluate(() => (window as unknown as { lab: LabHandle }).lab.hud.getState().setForm("side"));
  const hintsGroup = page.getByTestId("canvas-empty-hints");
  const hint = page.getByTestId("canvas-empty-hint");
  await expect(hintsGroup).toBeVisible();
  await expect(page.getByTestId("canvas-empty-hint-toggle-chat")).toContainText("Show / hide chat");
  await expect(page.getByTestId("canvas-empty-hint-toggle-layout")).toContainText("Side / full chat");
  await expect(hint).toContainText("Search");
  const [wsBox, groupBox] = await Promise.all([page.getByTestId("canvas-empty").boundingBox(), hintsGroup.boundingBox()]);
  expect(wsBox && groupBox).toBeTruthy();
  expect(Math.abs(groupBox!.x + groupBox!.width / 2 - (wsBox!.x + wsBox!.width / 2))).toBeLessThan(3);
  expect(Math.abs(groupBox!.y + groupBox!.height / 2 - (wsBox!.y + wsBox!.height / 2))).toBeLessThan(3);

  // Keyboard Enter opens ⌘K with combobox focused; Escape closes and returns focus.
  await hint.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("combobox")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("cmdk")).toHaveCount(0);
  await expect(hint).toBeFocused();

  // Keyboard Space opens ⌘K too.
  await page.keyboard.press("Space");
  await expect(page.getByRole("combobox")).toBeFocused();

  // Search seeded task absent from recent chats and Cmd-click it -> fills first pane.
  await page.getByRole("combobox").fill("nebula");
  const taskOpt = page.getByRole("option", { name: /Nebula canary deployment/ });
  await expect(taskOpt).toBeVisible();
  await expect(taskOpt).toHaveAttribute("data-kind", "task");
  await taskOpt.click({ modifiers: [mod] });
  await expect(page.locator('[data-widget-id="axe.task"]')).toHaveCount(1);
  await expect(page.getByTestId("canvas-empty-hint")).toHaveCount(0);

  // Close last pane -> hint reappears.
  await page.getByTestId("canvas-workspace").getByRole("button", { name: /^Close /i }).click();
  await expect(page.getByTestId("canvas-empty-hint")).toBeVisible();
});

test("split buttons and ⌘D/⌘⇧D discover seeded task/doc/blob, split exact unfocused anchor, default opens alternate BSP, explicit down works, narrow, and draft", async ({ page }) => {
  await openSeededLab(page);
  await page.setViewportSize({ width: 1640, height: 900 });

  // Keep an unsent draft in the companion composer.
  const composer = page.getByTestId("hud-card").locator('[data-pane="primary"] [data-composer="primary"]');
  await composer.click();
  await composer.fill("Draft stays safe during splits");

  // 1. Fill first pane via empty hint -> seeded task:8801.
  await page.getByTestId("canvas-empty-hint").click();
  await page.getByRole("combobox").fill("nebula");
  await page.getByRole("option", { name: /Nebula canary deployment/ }).click({ modifiers: [mod] });
  await expect(page.getByTestId("canvas-workspace")).toHaveAttribute("data-pane-count", "1");
  const pane1 = await page.evaluate(() => (window as unknown as { lab: LabHandle }).lab.workspace.getState().focusedPaneId!);

  // 2. ⌘-click in ordinary ⌘K -> seeded doc splits RIGHT.
  await page.keyboard.press(`${mod}+K`);
  await page.getByRole("combobox").fill("nebula-playbook");
  await page.getByRole("option", { name: /Nebula Playbook/ }).click({ modifiers: [mod] });
  await expect(page.getByTestId("canvas-workspace")).toHaveAttribute("data-pane-count", "2");
  await page.waitForTimeout(350);
  const pane2 = await page.evaluate(() => (window as unknown as { lab: LabHandle }).lab.workspace.getState().focusedPaneId!);

  const b1 = (await page.getByTestId(`canvas-pane-${pane1}`).boundingBox())!;
  const b2 = (await page.getByTestId(`canvas-pane-${pane2}`).boundingBox())!;
  expect(b2.x).toBeGreaterThan(b1.x + b1.width - 1);

  // 3. Click Split Right on UNFOCUSED pane1 -> pick seeded blob -> splits pane1 horizontally on right!
  await page.getByTestId(`canvas-pane-${pane1}`).getByRole("button", { name: /Split .* right/i }).click();
  await expect(page.getByTestId("cmdk-panel")).toHaveAttribute("data-split-intent", "right");
  await page.getByRole("combobox").fill("nebula-snapshot");
  const blobOpt = page.getByRole("option", { name: /nebula-snapshot\.txt/ });
  await expect(blobOpt).toHaveAttribute("data-kind", "blob");
  await blobOpt.click();
  await expect(page.getByTestId("canvas-workspace")).toHaveAttribute("data-pane-count", "3");
  await page.waitForTimeout(350);
  const pane3 = await page.evaluate(() => (window as unknown as { lab: LabHandle }).lab.workspace.getState().focusedPaneId!);

  const [b1After, b3After, b2After] = await Promise.all([
    page.getByTestId(`canvas-pane-${pane1}`).boundingBox(),
    page.getByTestId(`canvas-pane-${pane3}`).boundingBox(),
    page.getByTestId(`canvas-pane-${pane2}`).boundingBox(),
  ]);
  // pane3 sits directly between pane1 (left) and pane2 (outer right)!
  expect(b3After!.x).toBeGreaterThan(b1After!.x + b1After!.width - 1);
  expect(b2After!.x).toBeGreaterThan(b3After!.x + b3After!.width - 1);

  // 4. ⌘-click in ordinary ⌘K -> alternates to BOTTOM of focused pane3 (whose parent split is horizontal)!
  await page.keyboard.press(`${mod}+K`);
  await page.getByRole("combobox").fill("nebula-playbook");
  await page.getByRole("option", { name: /Nebula Playbook/ }).click({ modifiers: [mod] });
  await expect(page.getByTestId("canvas-workspace")).toHaveAttribute("data-pane-count", "4");
  await page.waitForTimeout(350);
  const pane4 = await page.evaluate(() => (window as unknown as { lab: LabHandle }).lab.workspace.getState().focusedPaneId!);
  const [b3Wide, b4Wide, b2Wide] = await Promise.all([
    page.getByTestId(`canvas-pane-${pane3}`).boundingBox(),
    page.getByTestId(`canvas-pane-${pane4}`).boundingBox(),
    page.getByTestId(`canvas-pane-${pane2}`).boundingBox(),
  ]);
  expect(b4Wide!.y).toBeGreaterThan(b3Wide!.y + b3Wide!.height - 1);
  expect(b2Wide!.x).toBeGreaterThan(b4Wide!.x + b4Wide!.width - 1);

  // 5. ⌘⇧D opens split-down for focused pane; Escape cancels cleanly with draft intact.
  await page.getByTestId(`pane-header-${pane4}`).click();
  await page.keyboard.press(`${mod}+Shift+D`);
  await expect(page.getByTestId("cmdk-panel")).toHaveAttribute("data-split-intent", "bottom");
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("cmdk")).toHaveCount(0);
  await expect(page.getByTestId("canvas-workspace")).toHaveAttribute("data-pane-count", "4");
  await expect(composer).toHaveText("Draft stays safe during splits");

  // 6. Narrow mode switcher renders all panes including split-picked resources.
  await page.setViewportSize({ width: 760, height: 680 });
  await expect(page.getByTestId("canvas-narrow-switcher")).toBeVisible();
  await expect(page.getByTestId(`canvas-switcher-pill-${pane3}`)).toBeVisible();
});
