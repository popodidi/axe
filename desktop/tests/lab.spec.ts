/**
 * What needs a real browser: the `@container chat-surface (min-width:
 * 820px)` layout (thread beside the primary chat when wide, in place of it
 * when narrow, switching live without losing the thread or the draft),
 * focus return after the thread and ⌘K close, and reduced motion (no
 * transition time, a static canvas), and the macOS title bar: a drag strip
 * across the top whose controls cut themselves out (`-webkit-app-region`).
 */
import { expect, test, type Page } from "@playwright/test";

const mod = process.platform === "darwin" ? "Meta" : "Control";
const box = async (page: Page, sel: string) => (await page.locator(sel).boundingBox())!;

async function openThread(page: Page) {
  await page.goto("/");
  const msg = page.locator("article").filter({ hasText: "Hello, I am" });
  await msg.hover();
  await msg.getByRole("button", { name: "Reply in thread" }).click();
  await expect(page.locator('[data-pane="thread"]')).toBeVisible();
}

test("narrow: the thread replaces the primary chat in place", async ({ page }) => {
  await openThread(page);
  const surface = await box(page, '[data-testid="chat-surface"]');
  expect(surface.width).toBeLessThan(820);
  await expect(page.locator('[data-pane="primary"]')).toBeHidden();
  await expect(page.getByRole("button", { name: /^Back to cos/ })).toBeVisible();
  await expect(page.getByRole("button", { name: "Close thread" })).toBeHidden();
  const thread = await box(page, '[data-pane="thread"]');
  expect(Math.abs(thread.width - surface.width)).toBeLessThan(2);
});

test("wide: primary left and thread right, side by side; the switch keeps thread and draft", async ({ page }) => {
  await openThread(page);
  await page.getByLabel("Reply in thread").fill("half-written reply");
  await page.keyboard.press(`${mod}+Shift+F`);
  await expect(page.locator('[data-testid="hud"]')).toHaveAttribute("data-mode", "expanded");
  await expect(page.locator('[data-pane="primary"]')).toBeVisible();
  await expect
    .poll(async () => (await box(page, '[data-testid="chat-surface"]')).width)
    .toBeGreaterThanOrEqual(820);
  // Measured once the 250 ms glide to Expanded has settled.
  await expect
    .poll(async () => Math.abs((await box(page, '[data-pane="primary"]')).y - (await box(page, '[data-pane="thread"]')).y))
    .toBeLessThan(2);
  const primary = await box(page, '[data-pane="primary"]');
  const thread = await box(page, '[data-pane="thread"]');
  expect(Math.round(thread.width)).toBe(400);
  expect(primary.x + primary.width).toBeLessThanOrEqual(thread.x + 1);
  await expect(page.getByRole("button", { name: "Close thread" })).toBeVisible();
  await expect(page.getByRole("button", { name: /^Back to cos/ })).toBeHidden();
  await expect(page.getByLabel("Reply in thread")).toHaveValue("half-written reply");
  // No sideways scroll at either size.
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.keyboard.press(`${mod}+Shift+F`);
  await expect(page.locator('[data-pane="primary"]')).toBeHidden();
  await expect(page.getByLabel("Reply in thread")).toHaveValue("half-written reply");
});

test("closing the thread returns focus to what opened it", async ({ page }) => {
  await openThread(page);
  await page.keyboard.press(`${mod}+Shift+F`);
  const msg = page.locator("article").filter({ hasText: "Hello, I am" });
  await page.getByRole("button", { name: "Close thread" }).click();
  await expect(page.locator('[data-pane="thread"]')).toHaveCount(0);
  await expect(msg.getByRole("button", { name: "Reply in thread" })).toBeFocused();
  // Opened from its pill, Esc closes it with the same focus return.
  const pill = msg.getByRole("button", { name: /replies/ });
  await pill.click();
  await expect(page.locator('[data-pane="thread"]')).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator('[data-pane="thread"]')).toHaveCount(0);
  await expect(pill).toBeFocused();
});

test("⌘K opens over everything and gives focus back on Esc", async ({ page }) => {
  await page.goto("/");
  const composer = page.getByLabel("Message", { exact: true });
  await composer.focus();
  await page.keyboard.press(`${mod}+K`);
  const cmdk = page.getByTestId("cmdk");
  await expect(cmdk).toBeVisible();
  await expect(page.getByRole("combobox")).toBeFocused();
  // It sits above the HUD card at its center.
  const b = await box(page, '[data-testid="cmdk"] [role="dialog"]');
  const top = await page.evaluate(([x, y]) => document.elementFromPoint(x, y)?.closest('[data-testid="cmdk"]') !== null, [b.x + b.width / 2, b.y + 10]);
  expect(top).toBe(true);
  await page.keyboard.press("Escape");
  await expect(cmdk).toHaveCount(0);
  await expect(composer).toBeFocused();
  // Esc again collapses to the pill, which then has focus.
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("hud")).toHaveAttribute("data-mode", "collapsed");
  await expect(page.getByTestId("hud-pill")).toBeFocused();
});

test.describe("reduced motion", () => {
  test.use({ reducedMotion: "reduce" });
  test("HUD transitions take 0 ms and the canvas is static", async ({ page }) => {
    await page.goto("/");
    await page.getByTestId("hud-card").waitFor();
    const d = await page.evaluate(() => getComputedStyle(document.querySelector('[data-testid="hud-card"]')!).transitionDuration);
    expect(d.split(",").every((x) => parseFloat(x) === 0)).toBe(true);
    await expect(page.getByTestId("dot-canvas")).toHaveAttribute("data-motion", "static");
  });
});

test("with motion, the HUD glides for 250 ms and the canvas animates", async ({ page }) => {
  await page.goto("/");
  await page.getByTestId("hud-card").waitFor();
  const d = await page.evaluate(() => getComputedStyle(document.querySelector('[data-testid="hud-card"]')!).transitionDuration);
  expect(d.split(",").map((x) => parseFloat(x))).toContain(0.25);
  await expect(page.getByTestId("dot-canvas")).toHaveAttribute("data-motion", "animated");
  const radius = await page.evaluate(() => getComputedStyle(document.querySelector('[data-testid="hud-card"]')!).borderTopLeftRadius);
  expect(radius).toBe("24px");
});

test("State (d): the Bot Picker sits in the HUD card and opens a chat with the composer focused", async ({ page }) => {
  await page.goto("/?state=d");
  const card = page.locator('[data-testid="hud-card"]');
  const picker = card.locator('[data-testid="bot-picker"]');
  await expect(picker).toBeVisible();
  await expect(picker.getByRole("button", { name: /^Open chat with / })).toHaveCount(3);
  await page.keyboard.press(`${mod}+k`);
  await expect(page.getByRole("option").filter({ hasText: "Start a chat" })).toHaveCount(3);
  await page.keyboard.press("Escape");
  await picker.getByRole("button", { name: "Open chat with axe-os" }).click();
  await expect(page.getByRole("button", { name: /^Switch chat \(current: axe-os\)/ })).toBeVisible();
  await expect(page.locator('[data-pane="primary"] textarea[data-composer="primary"]')).toBeFocused();
  await page.keyboard.press(`${mod}+k`);
  await expect(page.getByRole("option").filter({ hasText: "Start a chat" })).toHaveCount(2);
});

/**
 * Onboarding before the first bot, in Dark and Light: the calm Waiting-for-
 * node card, the harness picker once a node connects, and the three sign-in
 * shapes (browser code, device code, masked key with its format check).
 * Each stays inside the HUD card with no sideways scroll; the screenshots
 * are the visual check (`test-results/`).
 */
for (const scheme of ["dark", "light"] as const) {
  test(`onboarding: waiting for a node, then Step 1 sign-in shapes (${scheme})`, async ({ page }, info) => {
    await page.emulateMedia({ colorScheme: scheme });
    await page.goto("/?state=setup");
    const card = page.locator('[data-testid="hud-card"]');
    const ob = card.locator('[data-testid="onboarding"]');
    const shot = async (name: string) => {
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      const c = (await card.boundingBox())!;
      const o = (await ob.boundingBox())!;
      expect(o.x).toBeGreaterThanOrEqual(c.x - 1);
      expect(o.x + o.width).toBeLessThanOrEqual(c.x + c.width + 1);
      await page.screenshot({ path: info.outputPath(`${scheme}-${name}.png`) });
    };
    if (scheme === "light") await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
    else await expect(page.locator("html")).not.toHaveAttribute("data-theme", /./);
    await expect(ob.getByRole("heading", { name: "No node is online on this server yet" })).toBeVisible();
    await expect(ob.locator('[data-testid="waiting-for-node"]')).toBeVisible();
    await shot("1-waiting");
    // A node connects: the next 3 s poll moves on by itself.
    await page.evaluate(() => {
      (window as unknown as { lab: { api: { nodes: unknown[] } } }).lab.api.nodes = [{ name: "mac", state: "active", connected: true }];
    });
    await expect(ob.getByRole("radiogroup", { name: "Runtime" })).toBeVisible({ timeout: 8000 });
    await expect(ob.getByRole("list", { name: "Setup steps" })).toContainText("Runtime");
    await shot("2-picker");
    // Shape 1: browser sign-in, code pasted back, sealed here.
    await ob.getByRole("button", { name: "Continue" }).click();
    await ob.getByRole("button", { name: "Web sign-in" }).click();
    await expect(ob.getByRole("button", { name: "Open Sign-In ↗" })).toBeVisible();
    await expect(ob.getByTestId("sealed-note")).toContainText("SHA256:");
    await ob.getByPlaceholder("Paste the code from your browser…").fill("authcode-123#state");
    await expect(ob.getByRole("button", { name: "Finish sign-in" })).toBeEnabled();
    await shot("3-browser-code");
    // Shape 2: a device code to enter in the browser.
    await ob.getByRole("button", { name: "Back to runtimes" }).click();
    await ob.getByRole("radio", { name: /^Codex/ }).check({ force: true });
    await ob.getByRole("button", { name: "Continue" }).click();
    await ob.getByRole("button", { name: "Device code" }).click();
    await expect(ob.getByTestId("device-code")).toHaveText("WDXJ-9K4P");
    await shot("4-device-code");
    // Shape 3: a masked key with a live format check.
    await ob.getByRole("button", { name: "Back to runtimes" }).click();
    await ob.getByRole("radio", { name: /^Claude/ }).check({ force: true });
    await ob.getByRole("button", { name: "Continue" }).click();
    await ob.getByRole("button", { name: "API key" }).click();
    await ob.getByLabel("API key").fill("sk-ant-api03 wrapped");
    await expect(ob.getByTestId("format-problem")).toHaveText("API key contains 1 space: likely a wrapped line");
    await expect(ob.getByRole("button", { name: "Seal and send" })).toBeDisabled();
    await shot("5-api-key");
    await ob.getByLabel("API key").fill("sk-ant-" + "k".repeat(48));
    await ob.getByRole("button", { name: "Seal and send" }).click();
    // Sealed, sent, checked: Step 2.
    await expect(ob.getByRole("heading", { name: "Create your first bot" })).toBeVisible();
    await shot("6-first-bot");
  });
}

/**
 * Step 2 in Dark and Light: the pre-filled `cos`, the one ready runtime as
 * a badge (a dropdown once a second one is ready), no node picker, a taken
 * name on the field with the inputs kept, then Create & Start Chatting
 * lands in the live chat with the composer focused.
 */
for (const scheme of ["dark", "light"] as const) {
  test(`onboarding: Step 2, create the first bot and start chatting (${scheme})`, async ({ page }, info) => {
    await page.emulateMedia({ colorScheme: scheme });
    await page.goto("/?state=bot");
    const card = page.locator('[data-testid="hud-card"]');
    const ob = card.locator('[data-testid="onboarding"]');
    const shot = async (name: string) => {
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      const c = (await card.boundingBox())!;
      const o = (await ob.boundingBox())!;
      expect(o.x).toBeGreaterThanOrEqual(c.x - 1);
      expect(o.x + o.width).toBeLessThanOrEqual(c.x + c.width + 1);
      await page.screenshot({ path: info.outputPath(`${scheme}-${name}.png`) });
    };
    await expect(ob.getByRole("heading", { name: "Create your first bot" })).toBeVisible();
    await expect(ob.getByLabel("Name")).toHaveValue("cos");
    await expect(ob.getByTestId("runtime-badge")).toHaveText("Claude claude-1");
    await expect(ob.getByRole("combobox")).toHaveCount(0);
    await expect(ob.getByLabel(/node/i)).toHaveCount(0);
    await shot("7-first-bot");
    // A taken name: on the field, nothing cleared.
    await ob.getByLabel("Name").fill("ops");
    await ob.getByLabel("Role (optional)").fill("Chief of staff");
    await ob.getByRole("button", { name: "Create & Start Chatting" }).click();
    await expect(ob.getByTestId("name-problem")).toHaveText("A bot named ops already exists. Pick another name.");
    await expect(ob.getByLabel("Role (optional)")).toHaveValue("Chief of staff");
    await expect(ob.getByRole("button", { name: "Create & Start Chatting" })).toBeDisabled();
    await shot("8-name-taken");
    // A second ready runtime: the dropdown, on the next 3 s poll.
    await page.evaluate(() => {
      const api = (window as unknown as { lab: { api: { runtimes: unknown[] } } }).lab.api;
      api.runtimes = [...api.runtimes, { name: "codex-1", harness: "codex", state: "ok", pending: false, healthy: true, never_logged_in: false, last_failure: null, logins: [], login_providers: [] }];
    });
    await expect(ob.getByRole("combobox", { name: "Runtime" })).toBeVisible({ timeout: 8000 });
    await ob.getByRole("combobox", { name: "Runtime" }).click();
    await page.getByRole("option", { name: "Codex · codex-1" }).click();
    await expect(ob.getByRole("combobox", { name: "Runtime" })).toHaveAttribute("data-value", "codex-1");
    await ob.getByLabel("Name").fill("cos");
    await expect(ob.getByRole("button", { name: "Create & Start Chatting" })).toBeEnabled();
    await shot("9-two-runtimes");
    await ob.getByRole("button", { name: "Create & Start Chatting" }).click();
    await expect(ob).toHaveCount(0);
    const composer = card.locator('[data-pane="primary"] textarea[data-composer="primary"]');
    await expect(composer).toBeFocused();
    await expect(page.getByRole("button", { name: /^Switch chat/ })).toContainText("cos");
    const created = await page.evaluate(() => (window as unknown as { lab: { api: { created: unknown[] } } }).lab.api.created);
    expect(created).toEqual([{ name: "cos", agent: "codex-1", identity: "Chief of staff" }]);
    await page.screenshot({ path: info.outputPath(`${scheme}-10-chat.png`) });
  });
}

/** Each element's `-webkit-app-region` (Chromium computes it; Electron drags by it). */
const regions = (page: Page, sels: string[]) =>
  page.evaluate((sels) => sels.map((s) => getComputedStyle(document.querySelector(s)!).getPropertyValue("-webkit-app-region")), sels);

test("title bar: the top strip drags the window, its controls do not (main window)", async ({ page }) => {
  await page.goto("/");
  await page.getByTestId("hud-card").waitFor();
  const bar = (await page.getByTestId("title-bar").boundingBox())!;
  expect(bar).toMatchObject({ x: 0, y: 0, width: 1440, height: 40 });
  const pill = page.getByRole("button", { name: /This Mac/ });
  expect(await regions(page, ['[data-testid="title-bar"]', '[data-testid="hud-card"]'])).toEqual(["drag", "no-drag"]);
  expect(await pill.evaluate((el) => getComputedStyle(el).getPropertyValue("-webkit-app-region"))).toBe("no-drag");
  // The pill sits inside the strip: it stays clickable.
  const p = (await pill.boundingBox())!;
  expect(p.y).toBeLessThan(bar.height);
  await pill.click();
  await expect(page.getByRole("menu")).toBeVisible();
});

test("title bar: First-Run drags by the top strip too, the card does not", async ({ page }) => {
  await page.goto("/");
  await page.evaluate(() => (window as unknown as { lab: { api: { noProfiles(): void } } }).lab.api.noProfiles());
  await page.getByTestId("profile-setup").waitFor();
  expect(await regions(page, ['[data-testid="title-bar"]', '[data-testid="profile-setup"]', '[data-testid="profile-setup"] input'])).toEqual([
    "drag",
    "no-drag",
    "no-drag",
  ]);
  expect((await page.getByTestId("title-bar").boundingBox())!.y).toBe(0);
});

/**
 * The multi-node contract's Desktop screens (signed-off Quiet mockup, store
 * doc harvis/docs/decisions/axe-multi-node-ux.md §5), Dark and Light: the
 * local profile's "No runtime connected on this Mac" banner inside the HUD
 * card, the 426 "Update Axe Desktop required" banner, the remote profile's
 * enrolled node in Settings and its toggle-off prompt, and the
 * axe-desktop://connect pairing dialog. Screenshots in test-results/.
 */
for (const scheme of ["dark", "light"] as const) {
  test(`multi-node: runtime banner, 426, enrolled node, toggle-off and pairing (${scheme})`, async ({ page }, info) => {
    await page.emulateMedia({ colorScheme: scheme });
    await page.goto("/?state=multinode");
    const shot = async (name: string) => {
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      // Dialogs fade in: shoot them settled.
      await page.waitForFunction(() => document.getAnimations().every((x) => x.playState !== "running"));
      await page.screenshot({ path: info.outputPath(`${scheme}-mn-${name}.png`) });
    };
    type Lab = { lab: { api: { setUpdates(p: unknown): void; pushPairing(p: unknown): void; switchProfile(id: string): Promise<unknown>; probe: unknown } } };

    // 1. The banner sits inside the card, above the chat.
    const card = page.locator('[data-testid="hud-card"]');
    const banner = card.getByTestId("runtime-banner");
    await expect(banner).toContainText("No runtime connected on this Mac");
    const c = (await card.boundingBox())!;
    const b = (await banner.boundingBox())!;
    expect(b.x).toBeGreaterThan(c.x);
    expect(b.x + b.width).toBeLessThan(c.x + c.width);
    expect(b.y).toBeGreaterThan(c.y);
    await expect(card.locator('[data-pane="primary"] textarea')).toBeVisible();
    await shot("1-runtime-banner");

    // 2. The node's 426: the update is required.
    await page.evaluate(() => (window as unknown as Lab).lab.api.setUpdates({ nodeSkew: { host: "changhao.axe-os.app", need: 6, have: 2, version: "axe 0.19.4" } }));
    await expect(page.getByTestId("update-banner")).toContainText("Update Axe Desktop required (426)");
    await shot("2-skew-banner");
    await page.evaluate(() => (window as unknown as Lab).lab.api.setUpdates({ nodeSkew: null }));

    // 3. Settings of the remote profile: its enrolled node.
    await page.evaluate(async () => {
      const api = (window as unknown as Lab).lab.api as Lab["lab"]["api"] & { setProfiles(p: unknown): void; profiles: { activation: object } };
      await api.switchProfile("axe-cloud");
      api.setProfiles({ activation: { ...api.profiles.activation, node: "running", runs: 0 } });
    });
    await page.getByRole("button", { name: /^Profile: / }).click();
    await page.getByRole("menuitem", { name: "Settings" }).click();
    const settings = page.getByRole("dialog", { name: "Settings" });
    const node = settings.getByTestId("local-node");
    await node.scrollIntoViewIfNeeded();
    await expect(node.getByRole("note")).toContainText("macbook-pro already existed on this server");
    await shot("3-enrolled-node");

    // 4. Turning it off asks first.
    await node.getByRole("switch", { name: "Also run a local node on this Mac" }).click();
    await settings.getByRole("button", { name: "Save" }).click();
    const ask = page.getByRole("alertdialog", { name: "Stop local node macbook-pro-2?" });
    await expect(ask.getByRole("button", { name: "Drain & stop" })).toBeVisible();
    await shot("4-toggle-off");
    await ask.getByRole("button", { name: "Cancel" }).click();
    await page.keyboard.press("Escape");
    await expect(settings).toHaveCount(0);

    // 5. A pairing link from Axe Cloud.
    await page.evaluate(() => (window as unknown as Lab).lab.api.pushPairing({ server: "https://changhao.axe-os.app", host: "changhao.axe-os.app", code: "PAIR-8X2M" }));
    const pair = page.getByRole("dialog", { name: "Connect to changhao.axe-os.app?" });
    await expect(pair.getByRole("checkbox", { name: /Also run a local node on this Mac/ })).toBeChecked();
    await shot("5-pairing");
  });
}
