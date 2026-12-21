/**
 * UI state across reload and relaunch (task 4157): with Full chat over a
 * canvas of two tabs, the first split into two panes, a renderer reload
 * (⌘R) and then a full app relaunch on the same user data bring back the
 * same form, chat, tabs, active tab, split and the pane in each slot. The
 * companion's first paint after a reload is already Full (no Side flash).
 *
 * Synthetic local fixtures only. On headless Linux run under `xvfb-run -a`.
 * `AXE_CAPTURE_GALLERY_DIR` saves before/after screenshots there.
 */
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { LocalAxe } from "./axe-server";

const axe = new LocalAxe();
const userData = mkdtempSync(join(tmpdir(), "axe-desktop-ui-state-"));
const galleryDir = process.env.AXE_CAPTURE_GALLERY_DIR || "";
const PRIMARY_MOD = process.platform === "darwin" ? "Meta" : "Control";
let chatId = 0;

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
  await watchFirstForm(page);
  await expect(page.getByTestId("hud-card")).toBeVisible({ timeout: 30_000 });
  return { app, page };
}

/** Records the form the companion card first appears in, from document start. */
async function watchFirstForm(page: Page) {
  await page.addInitScript(() => {
    const w = window as unknown as { __firstForm?: string };
    const look = () => {
      if (w.__firstForm !== undefined) return;
      const card = document.querySelector('[data-testid="hud-card"]');
      const form = card?.closest<HTMLElement>("[data-form]")?.dataset.form;
      if (form) w.__firstForm = form;
    };
    new MutationObserver(look).observe(document, { childList: true, subtree: true, attributes: true });
  });
}

/** What must survive: the companion form, the chat, and per tab its panes in layout order with their sizes. */
async function snapshot(page: Page) {
  return page.evaluate(() => {
    const card = document.querySelector('[data-testid="hud-card"]');
    const form = card?.closest<HTMLElement>("[data-form]")?.dataset.form;
    const tabs = [...document.querySelectorAll<HTMLElement>('[role="tab"][data-tab-id]')].map((t) => ({
      id: t.dataset.tabId,
      selected: t.getAttribute("aria-selected") === "true",
    }));
    const panels = [...document.querySelectorAll<HTMLElement>('[data-testid^="canvas-tab-panel-"]')].map((p) => ({
      tab: p.dataset.tabId,
      active: p.dataset.active === "",
      panes: [...p.querySelectorAll<HTMLElement>("[data-pane-id]")].map((el) => {
        const r = el.getBoundingClientRect();
        return { id: el.dataset.paneId, component: el.dataset.componentId, w: Math.round(r.width), h: Math.round(r.height) };
      }),
    }));
    const chat = document.querySelector('[aria-label^="Switch chat (current:"]')?.getAttribute("aria-label");
    return { form, chat, tabs, panels };
  });
}

async function shot(page: Page, name: string) {
  if (!galleryDir) return;
  mkdirSync(galleryDir, { recursive: true });
  await page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))));
  writeFileSync(join(galleryDir, `${name}.png`), await page.screenshot());
}

/** Lets the debounced store writes and the companion glide land. */
const quiet = (page: Page) => page.waitForTimeout(600);

test.beforeAll(async () => {
  await axe.start();
  axe.cli("bot", "add", "cos");
  chatId = (await axe.api<{ id: number }>("POST", "/api/chats/pair", { with: "cos" })).id;
  for (const [name, title] of [
    ["alpha", "Architecture Overview"],
    ["beta", "Release Checklist"],
    ["gamma", "Runbook"],
  ]) {
    const file = join(axe.dir, `${name}.md`);
    writeFileSync(file, `# ${title}\n\nSynthetic document.\n`);
    axe.cli("doc", "set", `notes/${name}.md`, file, "-m", `seed ${name}`);
  }
  await axe.api("POST", `/api/chats/${chatId}/messages`, {
    client: "headless_cli",
    text: "Compare doc:notes/alpha.md with doc:notes/beta.md, then doc:notes/gamma.md",
  });
});

test.afterAll(() => axe.stop());

test("Full chat and a 2-tab canvas with a 2-pane split survive reload and relaunch", async () => {
  let { app, page } = await launch();
  try {
    const alpha = page.getByRole("button", { name: /Architecture Overview|notes\/alpha\.md/ }).first();
    const beta = page.getByRole("button", { name: /Release Checklist|notes\/beta\.md/ }).first();
    await expect(alpha).toBeVisible({ timeout: 15_000 });

    // Tab 1: two doc panes side by side.
    await alpha.click({ modifiers: [PRIMARY_MOD] });
    await expect(page.locator('[data-testid="canvas-workspace"] [data-component-id="axe.doc"]')).toHaveCount(1, { timeout: 15_000 });
    await beta.click({ modifiers: [PRIMARY_MOD] });
    await expect(page.locator('[data-testid="canvas-workspace"] [data-component-id="axe.doc"]')).toHaveCount(2, { timeout: 15_000 });
    const offer = page.getByTestId("notify-offer");
    if (await offer.isVisible().catch(() => false)) await offer.getByRole("button", { name: /Not now|Dismiss/i }).click();

    // Tab 2 (⌘T picks first in ⌘K), with a third doc; then back to Tab 1 so the active tab is not the last made.
    await page.keyboard.press(`${PRIMARY_MOD}+t`);
    await expect(page.locator('[data-testid="cmdk-panel"][data-new-tab-intent]')).toBeVisible();
    await page.getByRole("combobox").fill("doc:notes/gamma.md");
    await expect(page.getByRole("option", { name: /Runbook|gamma/ }).first()).toBeVisible({ timeout: 15_000 });
    await page.getByRole("combobox").press("Enter");
    await expect(page.locator('[role="tab"][data-tab-id]')).toHaveCount(2);
    await expect(page.locator('[data-testid^="canvas-tab-panel-"][data-active] [data-component-id="axe.doc"]')).toHaveCount(1, { timeout: 15_000 });
    await page.locator('[role="tab"][data-tab-id]').first().click();
    await expect(page.locator('[role="tab"][data-tab-id]').first()).toHaveAttribute("aria-selected", "true");

    // Full chat (⌘⇧B).
    await page.getByTestId("chrome-chat-layout").click();
    await expect(page.getByTestId("hud-card").locator("xpath=ancestor::*[@data-form][1]")).toHaveAttribute("data-form", "full");
    await quiet(page);
    const before = await snapshot(page);
    expect(before.form).toBe("full");
    expect(before.tabs).toHaveLength(2);
    expect(before.tabs[0].selected).toBe(true);
    expect(before.panels.find((p) => p.tab === before.tabs[0].id)?.panes.map((p) => p.component)).toEqual(["axe.doc", "axe.doc"]);
    expect(before.panels.find((p) => p.tab === before.tabs[1].id)?.panes.map((p) => p.component)).toEqual(["axe.doc"]);
    await shot(page, "01-before-reload-full");
    await page.getByTestId("chrome-chat-layout").click();
    await quiet(page);
    await shot(page, "02-before-reload-side-canvas");
    await page.getByTestId("chrome-chat-layout").click();
    await quiet(page);

    // Reload the renderer (⌘R).
    await page.reload();
    await expect(page.getByTestId("hud-card")).toBeVisible({ timeout: 30_000 });
    await quiet(page);
    expect(await page.evaluate(() => (window as unknown as { __firstForm?: string }).__firstForm)).toBe("full");
    expect(await snapshot(page)).toEqual(before);
    await shot(page, "03-after-reload-full");
    await page.getByTestId("chrome-chat-layout").click();
    await quiet(page);
    await shot(page, "04-after-reload-side-canvas");
    await page.getByTestId("chrome-chat-layout").click();
    await quiet(page);

    // Relaunch the app on the same user data.
    await app.close();
    const saved = JSON.parse(readFileSync(join(userData, "ui-state.json"), "utf8")) as { workspaces: Record<string, { companion: { form: string } }> };
    expect(Object.values(saved.workspaces).map((e) => e.companion.form)).toEqual(["full"]);
    ({ app, page } = await launch());
    await quiet(page);
    expect(await snapshot(page)).toEqual(before);
    await shot(page, "05-after-relaunch-full");
  } finally {
    await app.close();
  }
});
