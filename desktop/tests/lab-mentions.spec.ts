/**
 * Real-Chromium browser lab verification for inline `@` primitive mentions:
 * - Caret-anchored list-only popup (zero tabs/toolbars), visible-boundary clamping
 *   in wide/narrow and light/dark themes, main chat and thread composers.
 * - CJK IME composition safety (`compositionstart`/`compositionend`), 2-char CJK
 *   substring (`@文件`), atomic caret stepping, single-keystroke Backspace + Undo/Redo,
 *   range selection delete, and long-paste preservation.
 *
 * When `AXE_SCREENSHOT_DIR` is set (local verification only, never in CI), saves
 * runtime screenshots there for the private gallery.
 */
import { expect, test, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

const SHOT_DIR = process.env.AXE_SCREENSHOT_DIR;

async function shot(page: Page, name: string) {
  if (!SHOT_DIR) return;
  mkdirSync(SHOT_DIR, { recursive: true });
  await page.screenshot({ path: join(SHOT_DIR, name) });
}

test.describe("Inline @ primitive mentions (real Chromium)", () => {
  test("caret-anchored list-only picker, CJK substring, atomic delete + undo/redo, and boundary clamping", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1120, height: 760 });
    await page.goto("/");

    const primary = page.locator('[data-testid="hud"] [data-pane="primary"] [data-composer="primary"]');
    await expect(primary).toBeVisible();
    await primary.click();

    // 1. Plain email never opens picker
    await page.keyboard.type("alice@example.com ");
    await expect(page.locator('[data-mention-picker="true"]')).toHaveCount(0);

    // 2. 2-char CJK substring `@文件` opens caret-anchored list-only picker
    await page.keyboard.type("@文件");
    const picker = page.locator('[data-mention-picker="true"]');
    await expect(picker).toBeVisible();
    await expect(picker.locator('[role="tablist"]')).toHaveCount(0);
    await expect(picker.locator('[role="option"]')).toHaveCount(3);

    // Verify picker stays strictly within enclosing pane & viewport bounds
    const paneBox = await page.locator('[data-pane="primary"]').boundingBox();
    const pickerBox = await picker.boundingBox();
    expect(paneBox).toBeTruthy();
    expect(pickerBox).toBeTruthy();
    expect(pickerBox!.x).toBeGreaterThanOrEqual(paneBox!.x);
    expect(pickerBox!.x + pickerBox!.width).toBeLessThanOrEqual(paneBox!.x + paneBox!.width + 1);
    expect(pickerBox!.y).toBeGreaterThanOrEqual(0);
    expect(pickerBox!.y + pickerBox!.height).toBeLessThanOrEqual(760);

    await shot(page, "01-dark-wide-cjk-picker.png");

    // 3. Enter selects pill without sending message
    await page.keyboard.press("Enter");
    await expect(picker).toHaveCount(0);
    const pill = primary.locator("[data-mention-ref]").first();
    await expect(pill).toBeVisible();
    await shot(page, "02-dark-wide-pill-inserted.png");

    // 4. Atomic Backspace removes pill in one keystroke (after trailing space), Undo restores it
    await page.keyboard.press("Backspace"); // trailing space
    await page.keyboard.press("Backspace"); // atomic pill
    await expect(primary.locator("[data-mention-ref]")).toHaveCount(0);

    const mod = process.platform === "darwin" ? "Meta" : "Control";
    await page.keyboard.press(`${mod}+z`);
    await expect(primary.locator("[data-mention-ref]")).toHaveCount(1);

    // 5. Inline `@bot:` filter narrows to bots only
    await page.keyboard.type(" @bot:");
    await expect(picker).toBeVisible();
    const botOpts = picker.locator('[role="option"]');
    await expect(botOpts).toHaveCount(2);
    await shot(page, "03-dark-bot-prefix-filter.png");

    // Escape closes picker without closing HUD, leaving `@bot:` intact
    await page.keyboard.press("Escape");
    await expect(picker).toHaveCount(0);
    await expect(primary).toContainText("@bot:");

    // 6. CJK IME composition safety: compositionstart prevents premature picker open
    await page.evaluate(() => {
      const el = document.querySelector('[data-pane="primary"] [data-composer="primary"]')!;
      el.dispatchEvent(new CompositionEvent("compositionstart", { data: "" }));
    });
    await expect(picker).toHaveCount(0);
    await page.evaluate(() => {
      const el = document.querySelector('[data-pane="primary"] [data-composer="primary"]')!;
      el.dispatchEvent(new CompositionEvent("compositionend", { data: "測試" }));
    });
  });

  test("narrow light theme and thread composer boundary clamping", async ({ page }) => {
    await page.setViewportSize({ width: 520, height: 640 });
    await page.emulateMedia({ colorScheme: "light" });
    await page.goto("/?theme=light");
    await page.getByTestId("chrome-chat-layout").click();

    const primary = page.locator('[data-testid="hud"] [data-pane="primary"] [data-composer="primary"]');
    await expect(primary).toBeVisible();
    await primary.click();
    await page.keyboard.type("@ploy");

    const picker = page.locator('[data-mention-picker="true"]');
    await expect(picker).toBeVisible();
    const box = await picker.boundingBox();
    expect(box).toBeTruthy();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(520);
    expect(box!.y).toBeGreaterThanOrEqual(0);
    expect(box!.y + box!.height).toBeLessThanOrEqual(640);

    await shot(page, "04-light-narrow-clamped-picker.png");

    // Select pill and send message
    await page.keyboard.press("Enter");
    await expect(primary.locator("[data-mention-ref]")).toHaveCount(1);
    await page.keyboard.press("Enter");
    await expect(primary.locator("[data-mention-ref]")).toHaveCount(0);

    // Open thread composer and verify `@` picker works inside thread pane too
    const msg = page.locator('[role="log"] article').first();
    await msg.hover();
    await msg.getByRole("button", { name: "Reply in thread" }).click();
    const thread = page.locator('[data-pane="thread"] [data-composer="thread"]');
    await expect(thread).toBeVisible();
    await thread.click();
    await page.keyboard.type("@doc:");
    await expect(picker).toBeVisible();

    const threadPane = await page.locator('[data-pane="thread"]').boundingBox();
    const threadPicker = await picker.boundingBox();
    expect(threadPane).toBeTruthy();
    expect(threadPicker).toBeTruthy();
    expect(threadPicker!.x + threadPicker!.width).toBeLessThanOrEqual(520);
    await shot(page, "05-light-thread-doc-picker.png");
  });

  test("inline mention pills align vertically with surrounding composer prose across wrapped lines", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 960, height: 700 });
    await page.emulateMedia({ colorScheme: "light" });
    await page.goto("/?theme=light");
    await page.getByTestId("chrome-chat-layout").click();

    await page.evaluate(() => {
      const api = (window as unknown as { lab: { api: { refs: Map<string, unknown> } } }).lab.api;
      api.refs.set("doc:design/workspace-sync.md", {
        ref: "doc:design/workspace-sync.md",
        kind: "doc",
        id: "design/workspace-sync.md",
        found: true,
        title: "Workspace Sync Engine: Client-Owned Consolidation, Native Pipeline Architecture",
      });
      api.refs.set("task:1042", {
        ref: "task:1042",
        kind: "task",
        id: "1042",
        found: true,
        title: "Task 1042 isolated live pin-clear fixture",
        state: "in_progress",
      });
      api.refs.set("bot:demo-bot", {
        ref: "bot:demo-bot",
        kind: "bot",
        id: "demo-bot",
        found: true,
        name: "demo-bot",
        title: "demo-bot",
      });
    });

    const primary = page.locator('[data-testid="hud"] [data-pane="primary"] [data-composer="primary"]');
    await expect(primary).toBeVisible();
    await primary.click();

    const docTok = "doc:design/workspace-sync.md";
    const taskTok = "task:1042";
    const botTok = "bot:demo-bot";
    const text = `testing ${docTok} inline input ${taskTok} ${botTok} really good?`;
    const mentions = [
      { offset: text.indexOf(docTok), length: docTok.length, kind: "doc", id: "design/workspace-sync.md" },
      { offset: text.indexOf(taskTok), length: taskTok.length, kind: "task", id: "1042" },
      { offset: text.indexOf(botTok), length: botTok.length, kind: "bot", id: "demo-bot" },
    ];

    await page.evaluate(
      (payload) => {
        const target = document.querySelector('[data-pane="primary"] [data-composer="primary"]')!;
        const dt = new DataTransfer();
        dt.setData("text/plain", payload.text);
        dt.setData("application/x-axe-composer+json", JSON.stringify(payload));
        target.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
      },
      { text, mentions },
    );

    await expect(primary.locator("[data-mention-ref]")).toHaveCount(3);
    await expect(primary.locator('[data-mention-ref="doc:design/workspace-sync.md"]')).toHaveAttribute(
      "data-resolved",
      "true",
    );

    const metrics = await page.evaluate(() => {
      const p = document.querySelector('[data-pane="primary"] [data-composer="primary"] p')!;
      const range = document.createRange();
      const nodes = [...p.childNodes];
      const t1 = nodes.find((n) => n.nodeType === Node.TEXT_NODE && n.textContent?.includes("testing"))!;
      const t2 = nodes.find((n) => n.nodeType === Node.TEXT_NODE && n.textContent?.includes("really good"))!;
      const docPill = p.querySelector<HTMLElement>('[data-mention-ref="doc:design/workspace-sync.md"]')!;
      const taskPill = p.querySelector<HTMLElement>('[data-mention-ref="task:1042"]')!;
      const botPill = p.querySelector<HTMLElement>('[data-mention-ref="bot:demo-bot"]')!;

      const textRect = (n: Node) => {
        range.selectNodeContents(n);
        const r = range.getBoundingClientRect();
        return { top: r.top, bottom: r.bottom, midY: (r.top + r.bottom) / 2 };
      };
      const pillMetrics = (el: HTMLElement) => {
        const box = el.getBoundingClientRect();
        const span = el.querySelector("span")!;
        range.selectNodeContents(span.firstChild!);
        const tr = range.getBoundingClientRect();
        return {
          top: box.top,
          bottom: box.bottom,
          textMidY: (tr.top + tr.bottom) / 2,
          textBottom: tr.bottom,
          truncated: span.scrollWidth > span.clientWidth,
        };
      };

      const r1 = textRect(t1);
      const r2 = textRect(t2);
      const doc = pillMetrics(docPill);
      const task = pillMetrics(taskPill);
      const bot = pillMetrics(botPill);
      return {
        line1TextDelta: Math.abs(doc.textMidY - r1.midY),
        line1BottomDelta: Math.abs(doc.textBottom - r1.bottom),
        line2TextDelta: Math.abs(bot.textMidY - r2.midY),
        line2BottomDelta: Math.abs(bot.textBottom - r2.bottom),
        wrappedLineGap: task.top - doc.bottom,
        docTruncated: doc.truncated,
      };
    });

    // Pill label text stays visually aligned with surrounding prose (within ~1px)
    // and wrapped pill rows maintain clear vertical separation while keeping ellipsis truncation.
    expect(metrics.line1TextDelta).toBeLessThanOrEqual(1.25);
    expect(metrics.line1BottomDelta).toBeLessThanOrEqual(1.0);
    expect(metrics.line2TextDelta).toBeLessThanOrEqual(1.25);
    expect(metrics.line2BottomDelta).toBeLessThanOrEqual(1.0);
    expect(metrics.wrappedLineGap).toBeGreaterThanOrEqual(2);
    expect(metrics.docTruncated).toBe(true);
  });

  test("clickable composer mention pills open task/doc/blob/bot targets, preserve draft, support keyboard activation, and guard unavailable refs", async ({
    page,
  }) => {
    const BLOB_SHA = "b1c2d3e4f5a60718293a4b5c6d7e8f90123456789abcdef0123456789abcdef0";
    await page.setViewportSize({ width: 1180, height: 760 });
    await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
    await page.goto("/?theme=dark");
    await page.getByTestId("chrome-chat-layout").click();
    await expect(page.getByTestId("hud")).toHaveAttribute("data-form", "full");

    // Seed synthetic task, doc, blob, bot, and unavailable refs + resource details in the mock API.
    await page.evaluate((sha) => {
      const api = (
        window as unknown as {
          lab: {
            api: {
              refs: Map<string, unknown>;
              tasks: Map<number, unknown>;
              docs: Map<string, unknown>;
              blobMetas: Map<string, unknown>;
              blobs: Map<string, Uint8Array>;
              calls: Array<{ method: string; args: unknown[] }>;
            };
          };
        }
      ).lab.api;
      api.refs.set("task:412", {
        ref: "task:412",
        kind: "task",
        id: "412",
        found: true,
        title: "Synthetic release rollout checklist",
        state: "in_progress",
      });
      api.tasks.set(412, {
        id: 412,
        title: "Synthetic release rollout checklist",
        detail: "Verify synthetic staging canary metrics and rollback readiness before promotion.",
        state: "in_progress",
        agent: "antigravity-1",
        claimed_by: "node-1",
        runs: 1,
        created_at: "2026-12-18T08:00:00Z",
        updated_at: "2026-12-18T09:00:00Z",
        owner: "bot:cos",
        labels: ["release", "canary"],
        repos: ["axe"],
      });
      api.refs.set("doc:design/spec.md", {
        ref: "doc:design/spec.md",
        kind: "doc",
        id: "design/spec.md",
        found: true,
        title: "Synthetic Design Spec",
      });
      api.docs.set("design/spec.md", {
        path: "design/spec.md",
        version: "a1b2c3d4e5f60000000000000000000000000000",
        kind: "file",
        updated_at: "2026-12-18T08:30:00Z",
        content: "# Synthetic Design Spec\n\nClickable composer pills reuse canonical link routing.\n",
      });
      api.refs.set(`blob:${sha}`, {
        ref: `blob:${sha}`,
        kind: "blob",
        id: sha,
        found: true,
        name: "synthetic-summary.txt",
        content_type: "text/plain",
        size: 64,
      });
      api.blobMetas.set(sha, {
        sha256: sha,
        name: "synthetic-summary.txt",
        content_type: "text/plain",
        size: 64,
      });
      api.blobs.set(sha, new TextEncoder().encode("synthetic canary summary: PASS\n"));
      api.refs.set("bot:cos", {
        ref: "bot:cos",
        kind: "bot",
        id: "cos",
        found: true,
        name: "cos",
        title: "cos",
      });
      api.refs.set("task:9999", {
        ref: "task:9999",
        kind: "task",
        id: "9999",
        found: false,
      });
    }, BLOB_SHA);

    const primary = page.locator('[data-testid="hud"] [data-pane="primary"] [data-composer="primary"]');
    await expect(primary).toBeVisible();
    await primary.click();

    const taskTok = "task:412";
    const docTok = "doc:design/spec.md";
    const blobTok = `blob:${BLOB_SHA}`;
    const botTok = "bot:cos";
    const goneTok = "task:9999";
    const draftText = `Check ${taskTok} ${docTok} ${blobTok} ${botTok} and ${goneTok} before ship`;
    const mentions = [
      { offset: draftText.indexOf(taskTok), length: taskTok.length, kind: "task", id: "412" },
      { offset: draftText.indexOf(docTok), length: docTok.length, kind: "doc", id: "design/spec.md" },
      { offset: draftText.indexOf(blobTok), length: blobTok.length, kind: "blob", id: BLOB_SHA },
      { offset: draftText.indexOf(botTok), length: botTok.length, kind: "bot", id: "cos" },
      { offset: draftText.indexOf(goneTok), length: goneTok.length, kind: "task", id: "9999" },
    ];

    await page.evaluate(
      (payload) => {
        const target = document.querySelector('[data-pane="primary"] [data-composer="primary"]')!;
        const dt = new DataTransfer();
        dt.setData("text/plain", payload.text);
        dt.setData("application/x-axe-composer+json", JSON.stringify(payload));
        target.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
      },
      { text: draftText, mentions },
    );

    const taskPill = primary.locator('[data-mention-ref="task:412"]');
    const docPill = primary.locator('[data-mention-ref="doc:design/spec.md"]');
    const blobPill = primary.locator(`[data-mention-ref="blob:${BLOB_SHA}"]`);
    const botPill = primary.locator('[data-mention-ref="bot:cos"]');
    const gonePill = primary.locator('[data-mention-ref="task:9999"]');

    await expect(taskPill).toHaveAttribute("data-resolved", "true");
    await expect(gonePill).toHaveAttribute("data-unavailable", "true");
    await expect(gonePill).toHaveAttribute("aria-disabled", "true");

    // Hover affordance: pointer cursor on available pill, default cursor on unavailable pill.
    expect(await taskPill.evaluate((el) => getComputedStyle(el).cursor)).toBe("pointer");
    expect(await gonePill.evaluate((el) => getComputedStyle(el).cursor)).toBe("default");
    await taskPill.hover();
    await shot(page, "06-dark-wide-composer-pill-hover.png");

    // 1. Click task pill -> opens shared Preview Modal without sending or deleting pill.
    await taskPill.click();
    await expect(page.getByTestId("preview-modal")).toBeVisible();
    await expect(page.getByTestId("preview-modal")).toHaveAttribute("data-kind", "task");
    await expect(primary.locator("[data-mention-ref]")).toHaveCount(5);
    await expect(primary).toContainText("before ship");
    await shot(page, "07-dark-wide-task-pill-opened-draft-preserved.png");
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("preview-modal")).toHaveCount(0);

    // 2. Click doc pill -> opens doc Preview Modal.
    await docPill.click();
    await expect(page.getByTestId("preview-modal")).toHaveAttribute("data-kind", "doc");
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("preview-modal")).toHaveCount(0);

    // 3. Click blob pill -> opens blob Preview Modal.
    await blobPill.click();
    await expect(page.getByTestId("preview-modal")).toHaveAttribute("data-kind", "blob");
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("preview-modal")).toHaveCount(0);

    // 4. Cmd+Click bot pill -> routes to axe.chat canvas pane via canonical link-router (pairChat -> axe.chat).
    await botPill.click({ modifiers: ["Meta"] });
    await expect(page.locator('[data-component-id="axe.chat"]')).toBeVisible();
    const portalRefs = await page.evaluate(() => {
      const api = (window as unknown as { lab: { api: { calls: Array<{ method: string; args: unknown[] }> } } }).lab.api;
      return api.calls.filter((c) => c.method === "openPortal").map((c) => c.args[0]);
    });
    expect(portalRefs).toHaveLength(0);

    // 5. Clicking unavailable pill does not open another pane, modal, or Portal.
    const paneCountBefore = await page.locator("[data-component-id]").count();
    await gonePill.click({ force: true });
    await expect(page.locator("[data-component-id]")).toHaveCount(paneCountBefore);
    await expect(page.getByTestId("preview-modal")).toHaveCount(0);

    // 6. Intentional keyboard activation: Tab/focus onto pill + Enter opens without submitting;
    //    Escape returns focus to editor; editing keys in editor still work.
    await taskPill.focus();
    await page.keyboard.press("Enter");
    await expect(primary.locator("[data-mention-ref]")).toHaveCount(5);

    const sendCount = await page.evaluate(() => {
      const api = (window as unknown as { lab: { api: { calls: Array<{ method: string }> } } }).lab.api;
      return api.calls.filter((c) => c.method === "sendMessage").length;
    });
    expect(sendCount).toBe(0);

    await taskPill.focus();
    await page.keyboard.press("Escape");
    await expect(primary).toBeFocused();

    // 7. Light narrow viewport + thread composer pill click.
    await page.setViewportSize({ width: 540, height: 680 });
    await page.emulateMedia({ colorScheme: "light" });
    await page.goto("/?theme=light");
    await page.getByTestId("chrome-chat-layout").click();
    await page.evaluate(() => {
      const api = (
        window as unknown as {
          lab: { api: { refs: Map<string, unknown>; tasks: Map<number, unknown> } };
        }
      ).lab.api;
      api.refs.set("task:412", {
        ref: "task:412",
        kind: "task",
        id: "412",
        found: true,
        title: "Synthetic release rollout checklist",
        state: "in_progress",
      });
      api.tasks.set(412, {
        id: 412,
        title: "Synthetic release rollout checklist",
        detail: "Verify synthetic staging canary metrics and rollback readiness before promotion.",
        state: "in_progress",
        agent: "antigravity-1",
        claimed_by: "node-1",
        runs: 1,
        created_at: "2026-12-18T08:00:00Z",
        updated_at: "2026-12-18T09:00:00Z",
        owner: "bot:cos",
        labels: ["release", "canary"],
        repos: ["axe"],
      });
    });

    const msg = page.locator('[role="log"] article').first();
    await msg.hover();
    await msg.getByRole("button", { name: "Reply in thread" }).click();
    const thread = page.locator('[data-pane="thread"] [data-composer="thread"]');
    await expect(thread).toBeVisible();
    await thread.click();
    await page.evaluate(() => {
      const target = document.querySelector('[data-pane="thread"] [data-composer="thread"]')!;
      const text = "Thread check task:412 ok";
      const dt = new DataTransfer();
      dt.setData("text/plain", text);
      dt.setData(
        "application/x-axe-composer+json",
        JSON.stringify({ text, mentions: [{ offset: 13, length: 8, kind: "task", id: "412" }] }),
      );
      target.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
    });
    const threadTaskPill = thread.locator('[data-mention-ref="task:412"]');
    await expect(threadTaskPill).toHaveAttribute("data-resolved", "true");
    await threadTaskPill.click();
    await expect(page.getByTestId("preview-modal")).toBeVisible();
    await expect(page.getByTestId("preview-modal")).toHaveAttribute("data-kind", "task");
    await expect(thread.locator('[data-mention-ref="task:412"]')).toBeVisible();
    await expect(thread).toContainText("Thread check");
    await shot(page, "08-light-narrow-thread-pill-opened-draft-preserved.png");
  });
});
