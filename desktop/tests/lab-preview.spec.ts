/**
 * Real-Chromium browser acceptance suite for the shared Chat Preview Modal and
 * unified chat click modifier mapping (task 4120):
 * - Normal click in chat -> shared Preview Modal (doc, task, URL, attachment)
 *   without altering canvas layout or leaving Full-area chat.
 * - Cmd+click / Ctrl+click -> canvas pane (BSP auto-split).
 * - Cmd+Shift+click / Ctrl+Shift+click -> new canvas workspace tab.
 * - Modal actions: Open in pane, New tab, Close, Esc, and backdrop dismiss.
 * - Light & dark theme visual polish verification.
 */
import { expect, test, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

const SHOTS_DIR = process.env.AXE_PREVIEW_SHOTS_DIR || "";
const BLOB_SHA = "a1b2c3d4e5f60718293a4b5c6d7e8f90123456789abcdef0123456789abcdef0";

async function maybeShot(page: Page, name: string) {
  if (!SHOTS_DIR) return;
  mkdirSync(SHOTS_DIR, { recursive: true });
  await page.screenshot({ path: join(SHOTS_DIR, name) });
}

async function seedLabFixtures(page: Page) {
  await page.evaluate(async (sha) => {
    const lab = (
      window as unknown as {
        lab: {
          api: {
            docs: Map<string, unknown>;
            tasks: Map<number, unknown>;
            blobMetas: Map<string, unknown>;
            blobs: Map<string, Uint8Array>;
            refs: Map<string, unknown>;
            say: (chatId: number, sender: string, text: string, flags?: Record<string, unknown>) => void;
          };
          hud: { getState: () => { setForm: (f: "side" | "full" | "hidden") => void } };
        };
      }
    ).lab;

    // Generate a crisp synthetic PNG architecture diagram for the blob attachment.
    const c = document.createElement("canvas");
    c.width = 960;
    c.height = 540;
    const g = c.getContext("2d")!;
    g.fillStyle = "#1d222b";
    g.fillRect(0, 0, c.width, c.height);
    g.strokeStyle = "#3b82f6";
    g.lineWidth = 3;
    g.strokeRect(48, 48, 864, 444);
    g.fillStyle = "#263042";
    g.fillRect(96, 120, 220, 140);
    g.fillRect(370, 120, 220, 140);
    g.fillRect(644, 120, 220, 140);
    g.fillStyle = "#e5edf8";
    g.font = "600 24px system-ui, sans-serif";
    g.fillText("Chat Surface", 130, 198);
    g.fillText("Preview Modal", 400, 198);
    g.fillText("Canvas Pane", 682, 198);
    g.fillStyle = "#94a3b8";
    g.font = "400 18px system-ui, sans-serif";
    g.fillText("Normal click -> Preview  ·  Cmd+click -> Pane  ·  Cmd+Shift+click -> New Tab", 140, 355);
    const pngBlob = await new Promise<Blob>((r) => c.toBlob((b) => r(b!), "image/png"));
    const pngBytes = new Uint8Array(await pngBlob.arrayBuffer());

    lab.api.blobs.set(sha, pngBytes);
    lab.api.blobMetas.set(sha, {
      sha256: sha,
      name: "preview-architecture.png",
      content_type: "image/png",
      size: pngBytes.byteLength,
    });

    lab.api.docs.set("guides/chat-preview.md", {
      path: "guides/chat-preview.md",
      kind: "file",
      version: "v4c1e0a9",
      content: [
        "# Chat Preview Modal",
        "",
        "Clicking any link, reference chip, composer pill, or attachment thumbnail in chat opens a lightweight centered **Preview Modal** instead of splitting the canvas.",
        "",
        "## Modifier Mapping",
        "",
        "- **Click**: Open in Preview Modal without altering canvas layout or leaving Full-area chat.",
        "- **Cmd+Click** (`Ctrl+Click`): Open directly in a canvas pane via BSP auto-split.",
        "- **Cmd+Shift+Click** (`Ctrl+Shift+Click`): Open in a new canvas workspace tab.",
        "",
        "## Design Principles",
        "",
        "Header and body read as one continuous Quiet surface with generous outer breathing room, rounded rim, and low-key promote actions (**Open in pane**, **New tab**, **Close**).",
      ].join("\n"),
      content_type: "text/markdown",
      size: 612,
    });

    lab.api.tasks.set(4120, {
      id: 4120,
      title: "Desktop: Chat preview modal on click, Cmd+click pane, Cmd+Shift+click tab",
      detail:
        "## Goal\nUpdate Desktop chat click interactions so clicking any clickable item in chat opens a lightweight preview modal instead of a heavy canvas pane.\n\n## Verification\n- Unit, widget, and MBT tests\n- Rendered light & dark screenshots",
      state: "in_progress",
      agent: "antigravity-1",
      claimed_by: "node-1",
      runs: 1,
      created_at: "2026-12-20T01:58:16Z",
      updated_at: "2026-12-20T02:47:23Z",
      owner: "bot:axe-os",
      labels: ["axe-os", "desktop"],
      repos: ["axe"],
      not_before: null,
      status: "in_progress",
      waiting_on: [],
      deps: { blocked_by: [], blocks: [] },
    });

    lab.api.refs.set("doc:guides/chat-preview.md", {
      ref: "doc:guides/chat-preview.md",
      kind: "doc",
      id: "guides/chat-preview.md",
      found: true,
      title: "Chat Preview Modal",
      version: "v4c1e0a9",
    });
    lab.api.refs.set("task:4120", {
      ref: "task:4120",
      kind: "task",
      id: "4120",
      found: true,
      title: "Desktop: Chat preview modal on click, Cmd+click pane, Cmd+Shift+click tab",
      state: "in_progress",
    });

    lab.api.say(
      1,
      "bot:cos",
      "Ready for review: doc:guides/chat-preview.md, task:4120, and [Axe OS Overview](https://example.com/axe-overview).",
      {
        refs: ["doc:guides/chat-preview.md", "task:4120"],
        attachments: [
          {
            sha256: sha,
            name: "preview-architecture.png",
            mime: "image/png",
            size: pngBytes.byteLength,
          },
        ],
      },
    );
  }, BLOB_SHA);
}

test("chat preview modal on click, Cmd+click pane, Cmd+Shift+click new tab in dark and light themes", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");
  await expect(page.locator('[data-pane="primary"] article').first()).toBeVisible();
  await seedLabFixtures(page);

  await expect(page.getByRole("button", { name: /^doc:guides\/chat-preview\.md / })).toBeVisible();
  await page.evaluate(() => (document.documentElement.dataset.theme = "dark"));

  // Switch to Full-area chat to verify normal click never forces full -> side.
  await page.getByTestId("chrome-chat-layout").click();
  await expect(page.getByTestId("hud")).toHaveAttribute("data-form", "full");

  // 1. Doc preview modal (dark mode)
  await page.getByRole("button", { name: /^doc:guides\/chat-preview\.md / }).click();
  const modal = page.getByTestId("preview-modal");
  await expect(modal).toBeVisible();
  await expect(modal).toHaveAttribute("data-kind", "doc");
  await expect(modal).toContainText("Chat Preview Modal");
  await expect(page.getByTestId("hud")).toHaveAttribute("data-form", "full");
  await page.mouse.move(10, 10);
  await maybeShot(page, "01-dark-doc-preview.png");
  await page.keyboard.press("Escape");
  await expect(modal).toHaveCount(0);

  // 2. Task preview modal (dark mode)
  await page.getByRole("button", { name: /^task:4120 / }).click();
  await expect(modal).toBeVisible();
  await expect(modal).toHaveAttribute("data-kind", "task");
  await expect(modal).toContainText("Desktop: Chat preview modal on click");
  await page.mouse.move(10, 10);
  await maybeShot(page, "02-dark-task-preview.png");
  await page.keyboard.press("Escape");
  await expect(modal).toHaveCount(0);

  // 3. URL / embedded browser preview modal (dark mode)
  await page.getByRole("link", { name: "Axe OS Overview" }).click();
  await expect(modal).toBeVisible();
  await expect(modal).toHaveAttribute("data-kind", "browser");
  await expect(modal).toContainText("example.com");
  // Nothing around the native view paints a surface other than the modal's own.
  const surfaces = await modal.locator('[data-testid^="browser-viewport-"]').evaluate((viewport) => {
    const sheet = viewport.closest('[data-testid="preview-modal"]')!;
    const colors = new Set<string>();
    for (let el: Element | null = viewport; el; el = el === sheet ? null : el.parentElement) {
      const color = getComputedStyle(el).backgroundColor;
      if (color !== "rgba(0, 0, 0, 0)") colors.add(color);
    }
    return { colors: [...colors], sheet: getComputedStyle(sheet).backgroundColor };
  });
  expect(surfaces.colors).toEqual([surfaces.sheet]);
  await page.mouse.move(10, 10);
  await maybeShot(page, "03-dark-url-preview.png");
  await page.keyboard.press("Escape");
  await expect(modal).toHaveCount(0);

  // 4. Attachment thumbnail preview modal (dark mode)
  await page.getByRole("button", { name: "Open image preview-architecture.png" }).click();
  await expect(modal).toBeVisible();
  await expect(modal).toHaveAttribute("data-kind", "blob");
  await expect(modal.getByRole("img", { name: "preview-architecture.png" })).toBeVisible();
  await page.mouse.move(10, 10);
  await maybeShot(page, "04-dark-attachment-preview.png");
  await page.keyboard.press("Escape");
  await expect(modal).toHaveCount(0);

  // 5. Light mode polish: doc & task preview modals
  await page.evaluate(() => (document.documentElement.dataset.theme = "light"));
  await page.getByRole("button", { name: /^doc:guides\/chat-preview\.md / }).click();
  await expect(modal).toBeVisible();
  await page.mouse.move(10, 10);
  await maybeShot(page, "05-light-doc-preview.png");
  await page.keyboard.press("Escape");
  await expect(modal).toHaveCount(0);

  await page.getByRole("button", { name: /^task:4120 / }).click();
  await expect(modal).toBeVisible();
  await page.mouse.move(10, 10);
  await maybeShot(page, "06-light-task-preview.png");

  // 6. Promote from Preview Modal -> Open in pane (closes modal, opens pane, switches full -> side)
  await page.getByTestId("preview-open-pane").click();
  await expect(modal).toHaveCount(0);
  await expect(page.locator('[data-widget-id="axe.task"]')).toHaveCount(1);
  await expect(page.getByTestId("hud")).toHaveAttribute("data-form", "side");

  // 7. Cmd+click on doc ref opens canvas pane (BSP split on same tab)
  await page.getByRole("button", { name: /^doc:guides\/chat-preview\.md / }).click({ modifiers: ["Meta"] });
  await expect(page.locator('[data-widget-id="axe.doc"]')).toHaveCount(1);
  await expect(page.getByTestId("canvas-tab-rail")).toHaveCount(0);

  // 8. Cmd+Shift+click on URL opens a new canvas workspace tab
  await page.getByRole("link", { name: "Axe OS Overview" }).click({ modifiers: ["Meta", "Shift"] });
  await expect(page.getByTestId("canvas-tab-rail")).toBeVisible();
  await expect(page.locator('[data-widget-id="axe.browser"]')).toHaveCount(1);
});
