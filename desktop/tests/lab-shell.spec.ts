/**
 * The Shell frame in real Chromium (1440 × 900): the chrome strip, the
 * workspace card with the canvas in it, and the companion in its three
 * forms (`full`, `side`, `pill`), docking beside the workspace on the
 * profile's side while the workspace yields, the docked width dragged and
 * saved, ⌘K centered across the full window whatever the form, and the
 * FLIP glide (the chat face never reflows mid-glide).
 */
import { expect, test, type Page } from "@playwright/test";

const mod = process.platform === "darwin" ? "Meta" : "Control";
const W = 1440;
const H = 900;

const rect = (page: Page, sel: string) =>
  page.locator(sel).first().evaluate((el) => {
    const r = el.getBoundingClientRect();
    return { x: r.x, y: r.y, w: r.width, h: r.height };
  });
/** Every animation and transition in the page has finished. */
const settled = (page: Page) => page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished.catch(() => null))));
const mid = (r: { x: number; w: number }) => r.x + r.w / 2;
const form = (page: Page) => page.getByTestId("hud");

async function open(page: Page) {
  await page.goto("/");
  await page.getByLabel("Message", { exact: true }).waitFor();
  await settled(page);
}

test("the frame: a chrome strip, the workspace inset as a card with the canvas in it, and padded full-area chat", async ({ page }) => {
  await open(page);
  expect(await rect(page, '[data-testid="title-bar"]')).toEqual({ x: 0, y: 0, w: W, h: 40 });
  const ws = await rect(page, '[data-testid="workspace"]');
  expect(ws).toEqual({ x: 8, y: 40, w: W - 16, h: H - 48 });
  expect(await page.getByTestId("workspace").evaluate((el) => getComputedStyle(el).borderTopLeftRadius)).toBe("12px");
  const rail = await rect(page, '[data-testid="canvas-tab-rail"]');
  expect(rail).toEqual({ x: ws.x, y: ws.y, w: ws.w, h: 36 });
  expect(await rect(page, '[data-testid="dot-canvas"]')).toEqual({ x: ws.x, y: ws.y + rail.h, w: ws.w, h: ws.h - rail.h });
  for (const name of ["Search (⌘K)", "Open Portal", "Side chat right (⌘B)"]) await expect(page.getByRole("button", { name, exact: true })).toBeVisible();
  await expect(page.getByTestId("chrome-theme")).toBeVisible();
  await expect(page.getByRole("button", { name: "Settings", exact: true })).toHaveCount(0);
  await expect(form(page)).toHaveAttribute("data-form", "full");
  const full = await rect(page, '[data-testid="companion"]');
  expect(full).toEqual({ x: 8, y: 40, w: W - 16, h: H - 48 });
  await expect(page.getByTestId("chat-rail")).toBeVisible();
  // The face and the frame are one rect at rest.
  expect(await rect(page, '[data-testid="hud-card"]')).toEqual(full);
});

test("forms: Esc to the Pill, Pill returns to last expanded mode, ⌘B and ⌘⇧F switch Full and Side", async ({ page }) => {
  await open(page);
  await expect(form(page)).toHaveAttribute("data-form", "full");
  const full = await rect(page, '[data-testid="companion"]');
  expect(full).toEqual({ x: 8, y: 40, w: W - 16, h: H - 48 });
  expect(await page.getByTestId("companion").evaluate((el) => getComputedStyle(el).borderTopLeftRadius)).toBe("16px");
  expect(await page.locator('[data-pane="primary"]').evaluate((el) => getComputedStyle(el).borderTopLeftRadius)).toBe("16px");
  // Title bar controls remain accessible above full area without overlap.
  expect(await rect(page, '[data-testid="title-bar"]')).toEqual({ x: 0, y: 0, w: W, h: 40 });
  await expect(page.getByTestId("chat-rail")).toBeVisible();
  // Gutter between left chat rail and rounded primary chat surface matches shell frame (8px).
  const railRect = await rect(page, '[data-testid="chat-rail"]');
  const primaryRect = await rect(page, '[data-pane="primary"]');
  expect(Math.round(primaryRect.x - (railRect.x + railRect.w))).toBe(8);
  // Open a thread in full mode: thread is a separate rounded card (16px) with an 8px gutter from primary.
  const firstMsg = page.locator('[data-pane="primary"] article').first();
  await firstMsg.hover();
  await firstMsg.getByRole("button", { name: "Reply in thread" }).click();
  await expect(page.locator('[data-pane="thread"]')).toBeVisible();
  await settled(page);
  expect(await page.locator('[data-pane="thread"]').evaluate((el) => getComputedStyle(el).borderTopLeftRadius)).toBe("16px");
  const primaryWithThread = await rect(page, '[data-pane="primary"]');
  const threadRect = await rect(page, '[data-pane="thread"]');
  expect(Math.round(threadRect.x - (primaryWithThread.x + primaryWithThread.w))).toBe(8);
  await page.locator('[data-pane="thread"]').getByRole("button", { name: "Close thread" }).click();
  await settled(page);

  // Esc collapses Full directly to Pill (no intermediate floating focus mode).
  await page.keyboard.press("Escape");
  await expect(form(page)).toHaveAttribute("data-form", "pill");
  await settled(page);
  const pill = await rect(page, '[data-testid="companion"]');
  expect(pill).toEqual({ x: (W - 430) / 2, y: H - 8 - 26 - 48, w: 430, h: 48 });
  expect(await rect(page, '[data-testid="hud-pill"]')).toEqual(pill);

  // Clicking Pill returns to the last retained expanded mode (Full).
  await page.getByTestId("hud-pill").click();
  await expect(form(page)).toHaveAttribute("data-form", "full");
  await settled(page);

  // ⌘B docks to Side chat.
  await page.keyboard.press(`${mod}+B`);
  await expect(form(page)).toHaveAttribute("data-form", "side");
  await settled(page);
  expect(await rect(page, '[data-testid="companion"]')).toEqual({ x: W - 8 - 380, y: 40, w: 380, h: H - 48 });
  expect(await rect(page, '[data-testid="workspace"]')).toEqual({ x: 8, y: 40, w: W - 16 - 388, h: H - 48 });
  expect(await page.getByTestId("companion").evaluate((el) => getComputedStyle(el).borderTopLeftRadius)).toBe("16px");
  // No duplicate sidebars when docked; outer shell offers Full-area chat and Collapse.
  await expect(page.getByTestId("chat-rail")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Full-area chat (⌘⇧F)" })).toBeVisible();
  await expect(page.getByTestId("chrome-dock")).toHaveCount(0);
  // Docked, Esc does not collapse it away.
  await page.getByLabel("Message", { exact: true }).focus();
  await page.keyboard.press("Escape");
  await expect(form(page)).toHaveAttribute("data-form", "side");

  // Collapsing from Side via outer shell button and clicking Pill returns to Side.
  await page.getByTestId("chrome-collapse").click();
  await expect(form(page)).toHaveAttribute("data-form", "pill");
  await settled(page);
  await page.getByTestId("hud-pill").click();
  await expect(form(page)).toHaveAttribute("data-form", "side");
  await settled(page);

  // ⌘B toggles Side back to Full.
  await page.keyboard.press(`${mod}+B`);
  await expect(form(page)).toHaveAttribute("data-form", "full");
  await settled(page);
  expect(await rect(page, '[data-testid="companion"]')).toEqual({ x: 8, y: 40, w: W - 16, h: H - 48 });

  // ⌘⇧F toggles Full -> Side and back to Full.
  await page.keyboard.press(`${mod}+Shift+F`);
  await expect(form(page)).toHaveAttribute("data-form", "side");
  await page.keyboard.press(`${mod}+Shift+F`);
  await expect(form(page)).toHaveAttribute("data-form", "full");

  // Esc collapses Full directly to Pill.
  await page.keyboard.press("Escape");
  await expect(form(page)).toHaveAttribute("data-form", "pill");
});

test("companion side left from Settings: docks below the strip on the left, ⌘K stays centered across the window", async ({ page }) => {
  await open(page);
  await page.getByRole("button", { name: /^Profile: / }).click();
  await page.getByRole("menuitem", { name: "Settings" }).click();
  await page.getByRole("button", { name: "General" }).click();
  await page.getByRole("radiogroup", { name: "Companion side" }).getByText("Left").click();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("settings")).toHaveCount(0);
  await page.keyboard.press(`${mod}+B`);
  await expect(form(page)).toHaveAttribute("data-side", "left");
  await settled(page);
  expect(await rect(page, '[data-testid="companion"]')).toEqual({ x: 8, y: 40, w: 380, h: H - 48 });
  const ws = await rect(page, '[data-testid="workspace"]');
  expect(ws).toEqual({ x: 8 + 388, y: 40, w: W - 16 - 388, h: H - 48 });

  await page.keyboard.press(`${mod}+K`);
  await settled(page);
  const palette = await rect(page, '[data-testid="cmdk-panel"]');
  expect(palette.w).toBe(600);
  expect(mid(palette)).toBe(W / 2);
  expect(mid(palette)).not.toBe(mid(ws));
  expect(palette.y).toBeCloseTo(40 + 0.16 * H, 0);
  // The companion stays as it was, under the scrim.
  await expect(form(page)).toHaveAttribute("data-form", "side");
});

test("⌘K centers across the full window across floating, docked left/right, resized, narrow bounds, scrim and modal stacking", async ({ page }) => {
  await open(page);
  const composer = page.getByLabel("Message", { exact: true });
  const checkCentered = async (winW: number, winH: number) => {
    await settled(page);
    const scrim = await rect(page, '[data-testid="cmdk"]');
    expect(scrim).toEqual({ x: 0, y: 0, w: winW, h: winH });
    const palette = await rect(page, '[data-testid="cmdk-panel"]');
    expect(mid(palette)).toBe(winW / 2);
    expect(palette.x).toBeGreaterThanOrEqual(8);
    expect(palette.x + palette.w).toBeLessThanOrEqual(winW - 8);
    expect(palette.y).toBeCloseTo(40 + 0.16 * winH, 0);
    const input = await rect(page, '[data-testid="cmdk-panel"] [role="combobox"]');
    expect(input.h).toBe(48);
    return palette;
  };

  // 1. Floating (Card)
  await composer.focus();
  await page.keyboard.press(`${mod}+K`);
  const cardPalette = await checkCentered(W, H);
  expect(cardPalette.w).toBe(600);
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("cmdk")).toHaveCount(0);
  await expect(composer).toBeFocused();

  // 2. Docked right (default 380px): overlays both workspace and companion
  await page.keyboard.press(`${mod}+B`);
  await settled(page);
  await page.getByRole("button", { name: "Search (⌘K)" }).click();
  const rightPalette = await checkCentered(W, H);
  expect(rightPalette.x).toBe(cardPalette.x);
  // Scrim intercepts hits over both the workspace and the docked companion.
  const rightCompanion = await rect(page, '[data-testid="companion"]');
  const rightWs = await rect(page, '[data-testid="workspace"]');
  for (const pt of [
    [rightCompanion.x + rightCompanion.w / 2, rightCompanion.y + rightCompanion.h / 2],
    [rightWs.x + 20, rightWs.y + rightWs.h / 2],
  ] as const) {
    expect(await page.evaluate(([x, y]) => document.elementFromPoint(x, y)?.closest('[data-testid="cmdk"]') !== null, pt)).toBe(true);
  }
  await page.keyboard.press("Escape");

  // 3. Docked right resized (520px): palette does not shift
  await page.evaluate(() => (window as unknown as { lab: { hud: { getState: () => { setWidth: (w: number) => void } } } }).lab.hud.getState().setWidth(520));
  await settled(page);
  expect((await rect(page, '[data-testid="companion"]')).w).toBe(520);
  await page.keyboard.press(`${mod}+K`);
  const rightResized = await checkCentered(W, H);
  expect(rightResized.x).toBe(cardPalette.x);
  await page.keyboard.press("Escape");

  // 4. Docked left (resized to 500px): palette does not shift
  await page.evaluate(() => {
    const s = (window as unknown as { lab: { hud: { getState: () => { setSide: (s: "left" | "right") => void; setWidth: (w: number) => void } } } }).lab.hud.getState();
    s.setSide("left");
    s.setWidth(500);
  });
  await settled(page);
  expect((await rect(page, '[data-testid="companion"]')).x).toBe(8);
  expect((await rect(page, '[data-testid="companion"]')).w).toBe(500);
  await page.keyboard.press(`${mod}+K`);
  const leftResized = await checkCentered(W, H);
  expect(leftResized.x).toBe(cardPalette.x);

  // 5. Blocking app dialog stays above ⌘K
  await page.getByRole("button", { name: /^Profile: / }).evaluate((el: HTMLButtonElement) => el.click());
  await page.getByRole("menuitem", { name: "Settings" }).evaluate((el: HTMLElement) => el.click());
  await expect(page.getByTestId("settings")).toBeVisible();
  const settingsTop = await page.evaluate(([x, y]) => document.elementFromPoint(x, y)?.closest('[data-testid="settings"]') !== null, [W / 2, H / 2]);
  expect(settingsTop).toBe(true);
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("settings")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("cmdk")).toHaveCount(0);

  // 6. Narrow window bounds (560 × 480)
  await page.setViewportSize({ width: 560, height: 480 });
  await settled(page);
  await page.keyboard.press(`${mod}+K`);
  const narrow = await checkCentered(560, 480);
  expect(narrow.w).toBe(560 - 16 - 48);
  await page.keyboard.press("Escape");
});

test("the docked width drags pointer-exact within 320-560 and is saved to the profile on release", async ({ page }) => {
  await open(page);
  await page.keyboard.press(`${mod}+B`);
  await settled(page);
  const edge = await rect(page, '[data-testid="companion-resizer"]');
  await page.mouse.move(edge.x + edge.w / 2, 400);
  await page.mouse.down();
  await page.mouse.move(W - 8 - 470, 400, { steps: 4 });
  // No glide while dragging: the side and the workspace follow at once.
  expect((await rect(page, '[data-testid="companion"]')).w).toBe(470);
  expect((await rect(page, '[data-testid="workspace"]')).w).toBe(W - 16 - 478);
  await page.mouse.move(100, 400, { steps: 2 });
  expect((await rect(page, '[data-testid="companion"]')).w).toBe(560);
  await page.mouse.up();
  await expect
    .poll(() => page.evaluate(() => (window as unknown as { lab: { api: { profiles: { profiles: { client: { sideWidth?: number } }[] } } } }).lab.api.profiles.profiles[0].client.sideWidth))
    .toBe(560);
  // Keys move it too.
  await page.getByTestId("companion-resizer").focus();
  await page.keyboard.press("ArrowRight");
  await settled(page);
  expect((await rect(page, '[data-testid="companion"]')).w).toBe(544);
});

test("FLIP: the frame glides 275 ms while the chat face keeps its final size, and the content follows the frame", async ({ page }) => {
  await open(page);
  await page.keyboard.press("Escape");
  await settled(page);
  // Pill to Card: sample every frame.
  const frames = await page.evaluate(async () => {
    const frame = document.querySelector('[data-testid="companion"]')!;
    const face = document.querySelector<HTMLElement>('[data-testid="hud-card"]')!;
    const content = face.parentElement!;
    const out: { w: number; h: number; face: number; anims: number }[] = [];
    (document.querySelector('[data-testid="hud-pill"]') as HTMLElement).click();
    const t0 = performance.now();
    while (performance.now() - t0 < 400) {
      await new Promise((r) => requestAnimationFrame(r));
      const r = frame.getBoundingClientRect();
      out.push({ w: r.width, h: r.height, face: face.offsetWidth, anims: content.getAnimations().length });
    }
    return out;
  });
  const widths = frames.map((f) => f.w);
  // Monotonic growth from the Pill to the Full-area view, with frames in between.
  for (let i = 1; i < widths.length; i++) expect(widths[i]).toBeGreaterThanOrEqual(widths[i - 1] - 0.5);
  expect(widths.at(-1)).toBe(W - 16);
  expect(widths.filter((w) => w > 440 && w < W - 36).length).toBeGreaterThanOrEqual(3);
  // The chat face is laid out once, at Full's size.
  expect(new Set(frames.map((f) => f.face))).toEqual(new Set([W - 16]));
  // The content is moved by an animation (transform + clip), then rests.
  expect(frames[0].anims).toBe(1);
  expect(frames.at(-1)!.anims).toBe(0);
});

test.describe("reduced motion", () => {
  test.use({ reducedMotion: "reduce" });
  test("forms change at once: no glide, no content animation", async ({ page }) => {
    await open(page);
    await page.keyboard.press(`${mod}+B`);
    expect(await page.evaluate(() => document.getAnimations().length)).toBe(0);
    expect(await rect(page, '[data-testid="companion"]')).toEqual({ x: W - 8 - 380, y: 40, w: 380, h: H - 48 });
  });
});

for (const scheme of ["dark", "light"] as const)
  test(`title-bar theme toggle switches resolved appearance directly (${scheme} system scheme)`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: scheme });
    await open(page);
    const toggle = page.getByTestId("chrome-theme");
    if (scheme === "light") {
      await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
      await expect(toggle).toHaveAttribute("aria-label", "Switch to dark theme");
      await expect(toggle).toHaveAttribute("title", "Switch to dark theme");
      await toggle.click();
      await expect(page.locator("html")).not.toHaveAttribute("data-theme", /./);
      await expect(toggle).toHaveAttribute("aria-label", "Switch to light theme");
    } else {
      await expect(page.locator("html")).not.toHaveAttribute("data-theme", /./);
      await expect(toggle).toHaveAttribute("aria-label", "Switch to light theme");
      await expect(toggle).toHaveAttribute("title", "Switch to light theme");
      await toggle.click();
      await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
      await expect(toggle).toHaveAttribute("aria-label", "Switch to dark theme");
    }
    await expect(page.getByRole("dialog", { name: "Settings" })).toHaveCount(0);
    // Keyboard activation toggles back without opening Settings.
    await toggle.focus();
    await page.keyboard.press("Enter");
    if (scheme === "light") await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
    else await expect(page.locator("html")).not.toHaveAttribute("data-theme", /./);
    await expect(page.getByRole("dialog", { name: "Settings" })).toHaveCount(0);
    // Settings stays reachable via the profile menu with System preserved.
    await page.getByRole("button", { name: /^Profile: / }).click();
    await page.getByRole("menuitem", { name: "Settings" }).click();
    const settings = page.getByRole("dialog", { name: "Settings" });
    await expect(settings).toBeVisible();
    await settings.getByRole("button", { name: "General" }).click();
    await expect(settings.getByRole("radio", { name: "System" })).toBeVisible();
  });

test("full-area left chat list: selection, unread, per-chat drafts, toggle, keyboard access, narrow fallback, and restore to wide", async ({ page }) => {
  await open(page);
  // Seed unread messages in ops (chat 2) and a draft in cos (chat 1).
  await page.evaluate(() => {
    const lab = (window as unknown as { lab: { api: { say(chat: number, sender: string, text: string): void } } }).lab;
    lab.api.say(2, "bot:ops", "Cluster check started.");
    lab.api.say(2, "bot:ops", "All pods healthy.");
    lab.api.say(2, "bot:ops", "Cluster check complete.");
  });
  const primaryInput = page.locator('[data-pane="primary"] [data-composer="primary"]');
  await primaryInput.fill("Draft for cos kept across chat switches");

  // Starts in full-area chat by default.
  await expect(form(page)).toHaveAttribute("data-form", "full");
  await settled(page);
  expect(await rect(page, '[data-testid="companion"]')).toEqual({ x: 8, y: 40, w: W - 16, h: H - 48 });

  // Left chat list is visible by default at wide width (~248px), with cos selected and ops showing unread count.
  const rail = page.getByTestId("chat-rail");
  await expect(rail).toBeVisible();
  expect(Math.round((await rect(page, '[data-testid="chat-rail"]')).w)).toBe(248);
  const cosItem = rail.locator('button[title="cos"]');
  const opsItem = rail.locator('button[title="ops"]');
  await expect(cosItem).toHaveAttribute("aria-current", "true");
  await expect(opsItem).toContainText("3");

  // Unread-first ordering places unread ops above read cos; ArrowUp from cos focuses ops, Enter selects it.
  await cosItem.focus();
  await page.keyboard.press("ArrowUp");
  await expect(opsItem).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(opsItem).toHaveAttribute("aria-current", "true");
  await expect(page.getByRole("button", { name: "Switch chat (current: ops)" })).toBeVisible();
  await expect(primaryInput).toBeFocused();
  await primaryInput.fill("Draft for ops");

  // Switch back to cos via click: cos's draft is preserved.
  await cosItem.click();
  await expect(cosItem).toHaveAttribute("aria-current", "true");
  await expect(primaryInput).toHaveText("Draft for cos kept across chat switches");

  // Switch to ops again: ops's draft is preserved too.
  await opsItem.click();
  await expect(primaryInput).toHaveText("Draft for ops");

  // Collapse and reopen the left chat list via the outer TitleBar toggle (animated slot stays mounted for scroll stability).
  const toggle = page.getByTestId("chat-list-toggle");
  const railSlot = page.getByTestId("chat-rail-slot");
  await expect(toggle).toHaveAttribute("aria-label", "Hide chat list");
  await expect(railSlot).toHaveAttribute("data-open", "true");
  await toggle.click();
  await expect(railSlot).not.toHaveAttribute("data-open");
  await expect(railSlot).toHaveAttribute("aria-hidden", "true");
  await expect(toggle).toHaveAttribute("aria-label", "Show chat list");
  await toggle.click();
  await expect(railSlot).toHaveAttribute("data-open", "true");
  await expect(rail).toBeVisible();

  // Responsive fallback at narrow width (< 760px): rail auto-collapses; toggle opens overlay drawer; Esc closes it.
  await page.setViewportSize({ width: 640, height: 760 });
  await settled(page);
  await expect(railSlot).not.toHaveAttribute("data-open");
  await expect(toggle).toHaveAttribute("aria-label", "Show chat list");
  await toggle.click();
  await expect(railSlot).toHaveAttribute("data-open", "true");
  await expect(rail).toBeVisible();
  await expect(page.getByTestId("chat-rail-scrim")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(railSlot).not.toHaveAttribute("data-open");
  await expect(toggle).toBeFocused();
  // Still in full-area mode after Esc closed only the narrow overlay.
  await expect(form(page)).toHaveAttribute("data-form", "full");

  // Resize back to wide: docked rail returns automatically.
  await page.setViewportSize({ width: W, height: H });
  await settled(page);
  await expect(railSlot).toHaveAttribute("data-open", "true");
  await expect(rail).toBeVisible();
  await expect(page.getByTestId("chat-rail-scrim")).toHaveCount(0);

  // Switch to Side chat via outer TitleBar button: rail disappears, active chat and draft stay.
  await page.getByRole("button", { name: "Side chat right (⌘B)" }).click();
  await expect(form(page)).toHaveAttribute("data-form", "side");
  await expect(rail).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Switch chat (current: ops)" })).toBeVisible();
  await expect(primaryInput).toHaveText("Draft for ops");
});
