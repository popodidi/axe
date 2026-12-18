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
  if (from === "switcher") await page.getByRole("button", { name: /^Switch chat/ }).click();
  else {
    if (from === "composer") await page.getByLabel("Message", { exact: true }).focus();
    if (from === "message") await page.locator('[data-pane="primary"] article').first().click();
    if (from === "nothing") await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await page.keyboard.press(`${mod}+K`);
  }
  await expect(page.getByRole("combobox")).toBeFocused();
}

/** Picks the row named `name` (a regex on its accessible name). */
async function pick(page: Page, name: RegExp, by: By, query: string) {
  const row = page.getByRole("option", { name });
  if (by === "click") return row.click();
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
  await input.press("Enter");
}

/** Whether the focused element is the composer in `pane` showing `placeholder`. */
const focusedOn = (page: Page, pane: string, placeholder: string) =>
  page.evaluate(
    ([pane, placeholder]) => {
      const a = document.activeElement;
      return (
        a instanceof HTMLElement &&
        a.matches("[data-composer-input]") &&
        a.closest(`[data-pane="${pane}"]`) !== null &&
        a.getAttribute("data-placeholder") === placeholder
      );
    },
    [pane, placeholder],
  );

const frames = (page: Page) => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 50)))));

async function expectComposer(page: Page, placeholder: string, pane = "primary") {
  await expect(page.getByTestId("cmdk")).toHaveCount(0);
  expect(await focusedOn(page, pane, placeholder)).toBe(true);
  await frames(page);
  expect(await focusedOn(page, pane, placeholder)).toBe(true);
}

for (const by of ["enter", "click"] as const) {
  test(`⌘K by ${by}: the picked chat's composer has focus, loaded or not, from anywhere`, async ({ page }) => {
    await page.goto("/");
    await expect(page.locator('[data-placeholder="Message cos…"]')).toBeVisible();

    // ops: its messages not loaded yet (held), from a message.
    await page.evaluate(() => (window as unknown as { lab: { api: { holding: Set<string> } } }).lab.api.holding.add("listMessages"));
    await openCmdk(page, "message");
    await pick(page, /^ops Bot/, by, "ops");
    await expectComposer(page, "Message ops…");
    await page.keyboard.type("hi");
    await expect(page.getByRole("textbox", { name: "Message" })).toHaveText("hi");
    await page.evaluate(() => {
      const api = (window as unknown as { lab: { api: { holding: Set<string>; release(): void } } }).lab.api;
      api.holding.delete("listMessages");
      api.release();
    });

    // cos: loaded, from the switcher.
    await openCmdk(page, "switcher");
    await pick(page, /^cos Bot/, by, "cos");
    await expectComposer(page, "Message cos…");

    // ops again (loaded now), from nothing focused, then from the composer.
    await openCmdk(page, "nothing");
    await pick(page, /^ops Bot/, by, "ops");
    await expectComposer(page, "Message ops…");
    await openCmdk(page, "composer");
    await pick(page, /^cos Bot/, by, "cos");
    await expectComposer(page, "Message cos…");

    // A read-only chat has no composer: focus goes back where it was.
    const switcher = page.getByRole("button", { name: /^Switch chat/ });
    await openCmdk(page, "switcher");
    await pick(page, /Read-only/, by, "cos");
    await expect(page.getByTestId("cmdk")).toHaveCount(0);
    await expect(switcher).toBeFocused();
  });

  test(`⌘K by ${by}: a chat the HUD does not list yet gets focus once it shows`, async ({ page }) => {
    await page.goto("/");
    await expect(page.locator('[data-placeholder="Message cos…"]')).toBeVisible();
    // A chat made elsewhere: the server has it, the HUD's list not yet.
    await page.evaluate(() => {
      const api = (window as unknown as { lab: { api: { chats: { id: number; title: string; members: { principal: string }[]; updated_at: string }[]; messages: Map<number, unknown[]> } } }).lab.api;
      const c = structuredClone(api.chats[1]);
      Object.assign(c, { id: 9, title: "tn", updated_at: "2026-12-16T09:00:00Z", members: c.members.map((m) => (m.principal === "bot:ops" ? { ...m, principal: "bot:tn" } : m)) });
      api.chats.push(c);
      api.messages.set(9, []);
    });
    await openCmdk(page, "nothing");
    await pick(page, /^tn Bot/, by, "tn");
    await expect(page.getByTestId("cmdk")).toHaveCount(0);
    await expect(page.getByText("Loading…")).toBeVisible();
    await page.evaluate(() => {
      const api = (window as unknown as { lab: { api: { chats: { id: number }[]; emit(e: unknown): void } } }).lab.api;
      api.emit({ type: "chat_changed", chat_id: 9, chat: structuredClone(api.chats.find((c) => c.id === 9)) });
    });
    await expect(page.locator('[data-placeholder="Message tn…"]')).toBeVisible();
    await expectComposer(page, "Message tn…");
  });

  test(`⌘K by ${by}: a picked thread focuses the thread's composer`, async ({ page }) => {
    await page.goto("/?state=history");
    await openCmdk(page, "message");
    await pick(page, /^Hello, I am cos/, by, "Hello");
    await expect(page.locator('[data-pane="thread"]')).toBeVisible();
    await expectComposer(page, "Reply in thread…", "thread");
  });
}
