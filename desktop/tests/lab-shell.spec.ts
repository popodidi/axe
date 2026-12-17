/**
 * The Shell frame in real Chromium (1440 × 900): the chrome strip, the
 * workspace card with the canvas in it, and the companion in its four
 * forms, centered on the workspace (never the window), docking beside it
 * on the profile's side while the workspace yields, the docked width
 * dragged and saved, ⌘K centered across the full window whatever the form, and
 * the FLIP glide (the chat face never reflows mid-glide).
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

test("the frame: a chrome strip, the workspace inset as a card with the canvas in it, the Card centered on the workspace", async ({ page }) => {
  await open(page);
  expect(await rect(page, '[data-testid="title-bar"]')).toEqual({ x: 0, y: 0, w: W, h: 40 });
  const ws = await rect(page, '[data-testid="workspace"]');
  expect(ws).toEqual({ x: 8, y: 40, w: W - 16, h: H - 48 });
  expect(await page.getByTestId("workspace").evaluate((el) => getComputedStyle(el).borderTopLeftRadius)).toBe("12px");
  expect(await rect(page, '[data-testid="dot-canvas"]')).toEqual(ws);
  for (const name of ["Search (⌘K)", "Open Portal", "Dock companion right (⌘B)"]) await expect(page.getByRole("button", { name, exact: true })).toBeVisible();
  await expect(page.getByTestId("chrome-theme")).toBeVisible();
  await expect(page.getByRole("button", { name: "Settings", exact: true })).toHaveCount(0);
  const card = await rect(page, '[data-testid="companion"]');
  expect(card.w).toBe(688);
  expect(card.h).toBeCloseTo((H - 48) * 0.68, 0);
  expect(mid(card)).toBe(mid(ws));
  // The face and the frame are one rect at rest.
  expect(await rect(page, '[data-testid="hud-card"]')).toEqual(card);
});

test("forms: Esc to the Pill, ⌘⇧F to Focus, ⌘B docks right (the workspace yields) and floats back to Focus", async ({ page }) => {
  await open(page);
  await page.keyboard.press("Escape");
  await expect(form(page)).toHaveAttribute("data-form", "pill");
  await settled(page);
  const pill = await rect(page, '[data-testid="companion"]');
  expect(pill).toEqual({ x: (W - 430) / 2, y: H - 8 - 26 - 48, w: 430, h: 48 });
  expect(await rect(page, '[data-testid="hud-pill"]')).toEqual(pill);

  await page.keyboard.press(`${mod}+Shift+F`);
  await expect(form(page)).toHaveAttribute("data-form", "focus");
  await settled(page);
  const focus = await rect(page, '[data-testid="companion"]');
  expect(focus.w).toBe(1120);
  expect(mid(focus)).toBe(W / 2);

  await page.keyboard.press(`${mod}+B`);
  await expect(form(page)).toHaveAttribute("data-form", "side");
  await settled(page);
  expect(await rect(page, '[data-testid="companion"]')).toEqual({ x: W - 8 - 380, y: 40, w: 380, h: H - 48 });
  expect(await rect(page, '[data-testid="workspace"]')).toEqual({ x: 8, y: 40, w: W - 16 - 388, h: H - 48 });
  expect(await page.getByTestId("companion").evaluate((el) => getComputedStyle(el).borderTopLeftRadius)).toBe("16px");
  await expect(page.getByRole("button", { name: "Float companion (⌘B)" })).toHaveAttribute("aria-pressed", "true");
  // Docked, Esc does not float it away.
  await page.getByLabel("Message", { exact: true }).focus();
  await page.keyboard.press("Escape");
  await expect(form(page)).toHaveAttribute("data-form", "side");

  await page.keyboard.press(`${mod}+B`);
  await expect(form(page)).toHaveAttribute("data-form", "focus");
  await settled(page);
  expect(await rect(page, '[data-testid="workspace"]')).toEqual({ x: 8, y: 40, w: W - 16, h: H - 48 });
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
  // Monotonic growth from the Pill to the Card, with frames in between.
  for (let i = 1; i < widths.length; i++) expect(widths[i]).toBeGreaterThanOrEqual(widths[i - 1] - 0.5);
  expect(widths.at(-1)).toBe(688);
  expect(widths.filter((w) => w > 440 && w < 680).length).toBeGreaterThanOrEqual(3);
  // The chat face is laid out once, at the Card's size.
  expect(new Set(frames.map((f) => f.face))).toEqual(new Set([688]));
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
