/**
 * Thread focus in the real app (task 4197): in Full chat against a real
 * local axe, the thread bar's focus button gives the thread the whole chat
 * area as one rounded, padded card and back, in light and dark; focus and
 * both drafts survive a renderer reload; Esc and closing the thread return
 * to the split. A focused thread stays focused going to another bot's thread.
 *
 * Synthetic local fixtures only. On headless Linux run under `xvfb-run -a`.
 * `AXE_CAPTURE_GALLERY_DIR` saves split and focused screenshots there.
 */
import { _electron as electron, expect, test, type ElectronApplication, type Locator, type Page } from "@playwright/test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { LocalAxe } from "./axe-server";

const axe = new LocalAxe();
const userData = mkdtempSync(join(tmpdir(), "axe-desktop-thread-focus-"));
const galleryDir = process.env.AXE_CAPTURE_GALLERY_DIR || "";
let chatId = 0;
let rootId = 0;

async function launch(): Promise<{ app: ElectronApplication; page: Page }> {
  const app = await electron.launch({
    args: [resolve(import.meta.dirname, "../.."), ...(process.platform === "linux" ? ["--no-sandbox"] : [])],
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: join(axe.dir, "desktop-home"),
      DISPLAY: process.env.DISPLAY ?? "",
      XAUTHORITY: process.env.XAUTHORITY ?? "",
      AXE_SERVER: axe.url,
      AXE_TOKEN_FILE: join(axe.dir, "no-token"),
      AXE_DESKTOP_USER_DATA: userData,
    },
  });
  const page = await app.firstWindow();
  await expect(page.getByTestId("hud-card")).toBeVisible({ timeout: 30_000 });
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1440, 900));
  return { app, page };
}

async function shot(page: Page, name: string) {
  if (!galleryDir) return;
  mkdirSync(galleryDir, { recursive: true });
  await page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))));
  writeFileSync(join(galleryDir, `${name}.png`), await page.screenshot());
}

const box = async (loc: Locator) => (await loc.boundingBox())!;
/** Lets the companion glide, the pane motion and debounced store writes land. */
const quiet = (page: Page) => page.waitForTimeout(600);

async function enterFull(page: Page) {
  // The notification offer sits on the canvas: answer it before Full covers it.
  const notNow = page.getByTestId("notify-offer").getByRole("button", { name: /Not now|Dismiss/i });
  if (await notNow.waitFor({ timeout: 5_000 }).then(() => true, () => false)) await notNow.click();
  const hud = page.getByTestId("hud-card").locator("xpath=ancestor::*[@data-form][1]");
  if ((await hud.getAttribute("data-form")) !== "full") await page.getByTestId("chrome-chat-layout").click();
  await expect(hud).toHaveAttribute("data-form", "full");
}

test.beforeAll(async () => {
  await axe.start();
  axe.cli("bot", "add", "cos");
  chatId = (await axe.api<{ id: number }>("POST", "/api/chats/pair", { with: "cos" })).id;
  for (let i = 1; i <= 12; i++) {
    const m = await axe.api<{ id: number }>("POST", `/api/chats/${chatId}/messages`, {
      text: i % 2 ? `Status check ${i}: the build is green and the rollout continues.` : `Noted (${i}). Next step queued.`,
      client: "test",
      ...(i % 2 ? {} : { actor: "bot:cos" }),
    });
    if (i === 9) rootId = m.id;
  }
  const thread = await axe.api<{ id: number }>("POST", `/api/chats/${chatId}/messages/${rootId}/thread`, {});
  await axe.api("PATCH", `/api/chats/${thread.id}`, { title: "Canvas rollout plan" });
  for (let r = 1; r <= 5; r++) {
    await axe.api("POST", `/api/chats/${thread.id}/messages`, {
      text: r % 2 ? `Thread reply ${r}: what is left before the rollout?` : `Reply ${r}: two checks, both running now.`,
      client: "test",
      ...(r % 2 ? {} : { actor: "bot:cos" }),
    });
  }
});

test.afterAll(() => axe.stop());

test("Full chat: focus a thread over the whole chat area and back, in light and dark, across a reload", async () => {
  const { app, page } = await launch();
  try {
    await enterFull(page);

    const surface = page.getByTestId("chat-surface");
    const primary = page.locator('[data-pane="primary"]');
    const thread = page.locator('[data-pane="thread"]');
    const main = primary.locator('[data-composer="primary"]');
    await main.fill("Half-written main chat draft");
    await primary.locator(`[data-message-id="${rootId}"]`).getByRole("button", { name: /5 replies/ }).click();
    await expect(thread).toBeVisible();
    await thread.locator('[data-composer="thread"]').fill("Half-written thread draft");
    await quiet(page);
    const split = await box(thread);

    for (const theme of ["light", "dark"] as const) {
      const toggle = page.getByTestId("chrome-theme");
      if ((await toggle.getAttribute("aria-label")) !== (theme === "light" ? "Switch to dark theme" : "Switch to light theme")) await toggle.click();
      await expect(toggle).toHaveAttribute("aria-label", theme === "light" ? "Switch to dark theme" : "Switch to light theme");
      await quiet(page);
      await expect(surface).not.toHaveAttribute("data-thread-focus");
      await page.mouse.move(130, 600);
      await shot(page, `${theme}-1-split`);

      const focus = thread.getByTestId("thread-focus-btn");
      await expect(focus).toHaveAttribute("title", "Focus thread");
      await focus.click();
      await expect(surface).toHaveAttribute("data-thread-focus", "true");
      await expect(primary).toBeHidden();
      await expect(focus).toHaveAttribute("title", "Show main chat");
      await quiet(page);
      const s = await box(surface);
      const t = await box(thread);
      expect(Math.abs(t.width - s.width)).toBeLessThan(2);
      expect(t.width).toBeGreaterThan(split.width + 200);
      // Padded off the window edge and rounded, never edge to edge.
      const win = page.viewportSize() ?? (await page.evaluate(() => ({ width: innerWidth, height: innerHeight })));
      expect(t.x + t.width).toBeLessThan(win.width);
      expect(t.y + t.height).toBeLessThan(win.height);
      expect(await thread.evaluate((el) => parseFloat(getComputedStyle(el).borderBottomRightRadius))).toBeGreaterThan(0);
      await shot(page, `${theme}-2-focused`);
      await focus.hover();
      await page.waitForTimeout(200);
      if (galleryDir) writeFileSync(join(galleryDir, `${theme}-3-thread-bar.png`), await thread.locator("header").first().screenshot());

      await focus.click();
      await expect(surface).not.toHaveAttribute("data-thread-focus");
      await expect(primary).toBeVisible();
      await expect(main).toHaveText("Half-written main chat draft");
    }

    // Focus is kept with the open thread across a reload, with both drafts.
    await thread.getByTestId("thread-focus-btn").click();
    await expect(surface).toHaveAttribute("data-thread-focus", "true");
    await quiet(page);
    await page.reload();
    await expect(page.getByTestId("hud-card")).toBeVisible({ timeout: 30_000 });
    await expect(surface).toHaveAttribute("data-thread-focus", "true", { timeout: 15_000 });
    await expect(thread.locator('[data-composer="thread"]')).toHaveText("Half-written thread draft");

    // Esc: back beside the main chat, the thread still open; then closing it.
    await page.keyboard.press("Escape");
    await expect(surface).not.toHaveAttribute("data-thread-focus");
    await expect(thread).toBeVisible();
    await expect(main).toHaveText("Half-written main chat draft");
    await thread.getByTestId("thread-focus-btn").click();
    await expect(surface).toHaveAttribute("data-thread-focus", "true");
    await thread.getByRole("button", { name: "Close thread" }).click();
    await expect(thread).toHaveCount(0);
    await expect(surface).not.toHaveAttribute("data-thread-focus");
    await expect(primary).toBeVisible();
  } finally {
    await app.close();
  }
});

test("Full chat: a focused thread stays focused going to another bot's thread and back", async () => {
  axe.cli("bot", "add", "ops");
  const ops = (await axe.api<{ id: number }>("POST", "/api/chats/pair", { with: "ops" })).id;
  const root = await axe.api<{ id: number }>("POST", `/api/chats/${ops}/messages`, { text: "Is the nightly backup done?", client: "test" });
  const other = await axe.api<{ id: number }>("POST", `/api/chats/${ops}/messages/${root.id}/thread`, {});
  await axe.api("PATCH", `/api/chats/${other.id}`, { title: "Nightly backup" });
  await axe.api("POST", `/api/chats/${other.id}/messages`, { text: "The backup finished and its restore test passed.", client: "test", actor: "bot:ops" });

  const { app, page } = await launch();
  try {
    await enterFull(page);
    const surface = page.getByTestId("chat-surface");
    const primary = page.locator('[data-pane="primary"]');
    const thread = page.locator('[data-pane="thread"]');
    const rail = page.getByTestId("chat-rail");
    const row = async (chat: number, title: string) => {
      const r = rail.locator("button[data-thread-id]", { hasText: title });
      if (!(await r.isVisible())) await page.getByTestId(`chat-expand-${chat}`).click();
      await expect(r).toBeVisible();
      await quiet(page);
      return r;
    };

    await (await row(chatId, "Canvas rollout plan")).click();
    await expect(thread).toContainText("Thread reply 5");
    if (await primary.isVisible()) await thread.getByTestId("thread-focus-btn").click();
    await expect(primary).toBeHidden();
    const steps = [
      [ops, "Nightly backup", "its restore test passed"],
      [chatId, "Canvas rollout plan", "Thread reply 5"],
    ] as const;
    for (const [i, [chat, title, text]] of steps.entries()) {
      const next = await row(chat, title);
      await shot(page, `bots-${i + 1}-before`);
      await next.click();
      await expect(thread).toContainText(text);
      await quiet(page);
      await shot(page, `bots-${i + 1}-after`);
      await expect(surface).toHaveAttribute("data-thread-focus", "true");
      await expect(primary).toBeHidden();
    }
  } finally {
    await app.close();
  }
});
