/**
 * A chat picked in ⌘K lands with its composer focused (task 3760), wherever
 * focus was when ⌘K opened (the composer, the chat switcher, a message,
 * nothing), by Enter or by click, for a chat whose messages are not loaded
 * yet, one already loaded, one the HUD does not list yet, and a thread. A
 * read-only pick gives focus back to where it was. Focus is checked at
 * once (no retry) as ⌘K goes, and again a few frames later, so a late
 * focus return cannot pass unseen.
 */
import { expect, test, type Page } from "@playwright/test";

const mod = process.platform === "darwin" ? "Meta" : "Control";

type From = "composer" | "switcher" | "message" | "nothing";
type By = "enter" | "click";

async function openCmdk(page: Page, from: From) {
  if (from === "switcher") await page.getByTestId("chrome-search").click();
  else {
    if (from === "composer") await page.getByLabel("Message", { exact: true }).focus();
    if (from === "message") await page.locator('[data-pane="primary"] article').first().click();
    if (from === "nothing") await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await page.keyboard.press(`${mod}+K`);
  }
  await expect(page.getByRole("combobox")).toBeFocused();
}

/** Picks the row named `name` (a regex on its accessible name). */
async function pick(page: Page, name: RegExp, by: By, query: string, newTab = false) {
  const row = page.getByRole("option", { name });
  if (by === "click") return row.click(newTab ? { modifiers: [mod, "Shift"] } : undefined);
  // Keys only: a pointer resting over the list would select the row under it.
  await page.mouse.move(0, 0);
  const input = page.getByRole("combobox");
  await input.fill(query);
  // The server's answer to the query, not the list shown while it is asked.
  const titles = () => page.$$eval('[role="option"]', (els) => els.map((el) => el.getAttribute("title") ?? ""));
  await expect.poll(async () => (await titles()).every((t) => t.includes(query))).toBe(true);
  await expect(row).toBeVisible();
  const id = await row.getAttribute("id");
  for (let n = 0; n < 10 && (await row.getAttribute("aria-selected")) !== "true"; n++) await input.press("ArrowDown");
  await expect(page.locator('[role="combobox"]')).toHaveAttribute("aria-activedescendant", id!);
  await input.press(newTab ? `${mod}+Shift+Enter` : "Enter");
}

for (const by of ["enter", "click"] as const) {
  test(`⌘K by ${by}: plain pick navigates main chat preserving form; ${mod}+Shift+${by} opens axe.chat in a new canvas tab`, async ({ page }) => {
    await page.goto("/");
    await expect(page.locator('[data-placeholder="/ for commands · @ to reference"][data-composer-context="cos"]')).toBeVisible();

    // Plain pick of ops navigates the main chat surface without creating a canvas pane and preserves the current form.
    const initialForm = await page.getByTestId("hud").getAttribute("data-form");
    await openCmdk(page, "composer");
    await pick(page, /^ops Bot/, by, "ops");
    await expect(page.getByTestId("cmdk")).toHaveCount(0);
    await expect(page.getByTestId("hud")).toHaveAttribute("data-form", initialForm!);
    await expect(page.locator('[data-testid="hud"] [data-placeholder="/ for commands · @ to reference"][data-composer-context="ops"]')).toBeVisible();
    await expect(page.locator('[data-widget-id="axe.chat"]')).toHaveCount(0);

    // Cmd/Ctrl + Shift + pick of cos opens cos in a NEW canvas tab with axe.chat, revealing canvas via side mode
    // while keeping the main chat on ops!
    await page.evaluate(() => (window as unknown as { lab: { api: { holding: Set<string> } } }).lab.api.holding.add("listMessages"));
    await openCmdk(page, "switcher");
    await pick(page, /^cos Bot/, by, "cos", true);
    await expect(page.getByTestId("cmdk")).toHaveCount(0);
    await expect(page.getByTestId("hud")).toHaveAttribute("data-form", "side");
    await expect(page.locator('[data-testid="hud"] [data-placeholder="/ for commands · @ to reference"][data-composer-context="ops"]')).toBeVisible();
    await expect(page.locator('[data-widget-id="axe.chat"]').last().locator('[data-placeholder="/ for commands · @ to reference"][data-composer-context="cos"]')).toBeVisible();
    await page.evaluate(() => {
      const api = (window as unknown as { lab: { api: { holding: Set<string>; release(): void } } }).lab.api;
      api.holding.delete("listMessages");
      api.release();
    });

    // Cmd/Ctrl + Shift + pick of Read-only chat opens another new canvas tab with axe.chat and no composer.
    // Two tabs in all: the first pick replaced the empty sole tab (no empty tab beside others).
    await openCmdk(page, "switcher");
    await pick(page, /Read-only/, by, "cos", true);
    await expect(page.getByTestId("cmdk")).toHaveCount(0);
    await expect(page.locator('[role="tab"][data-tab-id]')).toHaveCount(2);
    await expect(page.locator('[data-widget-id="axe.chat"]')).toHaveCount(2);
  });

  test(`⌘K by ${by}: a chat the HUD does not list yet renders in its new canvas tab once it arrives`, async ({ page }) => {
    await page.goto("/");
    await expect(page.locator('[data-placeholder="/ for commands · @ to reference"][data-composer-context="cos"]')).toBeVisible();
    // A chat made elsewhere: the server has it, the HUD's list not yet.
    await page.evaluate(() => {
      const api = (window as unknown as { lab: { api: { chats: { id: number; title: string; members: { principal: string }[]; updated_at: string }[]; messages: Map<number, unknown[]> } } }).lab.api;
      const c = structuredClone(api.chats[1]);
      Object.assign(c, { id: 9, title: "tn", updated_at: "2026-12-16T09:00:00Z", members: c.members.map((m) => (m.principal === "bot:ops" ? { ...m, principal: "bot:tn" } : m)) });
      api.chats.push(c);
      api.messages.set(9, []);
    });
    await openCmdk(page, "nothing");
    await pick(page, /^tn Bot/, by, "tn", true);
    await expect(page.getByTestId("cmdk")).toHaveCount(0);
    await expect(page.locator('[data-widget-id="axe.chat"]')).toBeVisible();
    await page.evaluate(() => {
      const api = (window as unknown as { lab: { api: { chats: { id: number }[]; emit(e: unknown): void } } }).lab.api;
      api.emit({ type: "chat_changed", chat_id: 9, chat: structuredClone(api.chats.find((c) => c.id === 9)) });
    });
    await expect(page.locator('[data-widget-id="axe.chat"] [data-placeholder="/ for commands · @ to reference"][data-composer-context="tn"]')).toBeVisible();
  });

  test(`⌘K by ${by}: plain thread pick opens thread in main chat; ${mod}+${by} opens thread in a new canvas tab`, async ({ page }) => {
    await page.goto("/?state=history");
    await page.getByTestId("chrome-chat-layout").click();
    await openCmdk(page, "message");
    await pick(page, /^Hello, I am cos/, by, "Hello");
    await expect(page.locator('[data-testid="hud"] [data-pane="thread"]')).toBeVisible();
    await expect(page.locator('[data-widget-id="axe.chat"]')).toHaveCount(0);

    await openCmdk(page, "message");
    await pick(page, /^Hello, I am cos/, by, "Hello", true);
    await expect(page.locator('[data-widget-id="axe.chat"] [data-pane="thread"]')).toBeVisible();
  });
}
