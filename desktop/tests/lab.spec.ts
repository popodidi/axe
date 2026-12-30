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

/** A draft thread's first send (task 3826): the thread exists from here on. */
async function firstReply(page: Page, text: string) {
  await page.getByRole("textbox", { name: "Reply in thread" }).fill(text);
  await page.getByRole("textbox", { name: "Reply in thread" }).press("Enter");
  await expect(page.getByRole("log", { name: "Thread messages" })).toContainText(text);
}

test("narrow: the thread replaces the primary chat in place", async ({ page }) => {
  await page.setViewportSize({ width: 720, height: 820 });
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
  await page.getByTestId("chrome-chat-layout").click();
  await expect(page.locator('[data-testid="hud"]')).toHaveAttribute("data-form", "full");
  await settled(page);
  await page.getByRole("textbox", { name: "Reply in thread" }).fill("half-written reply");
  await expect(page.locator('[data-pane="primary"]')).toBeVisible();
  await expect
    .poll(async () => (await box(page, '[data-testid="chat-surface"]')).width)
    .toBeGreaterThanOrEqual(820);
  await expect
    .poll(async () => Math.abs((await box(page, '[data-pane="primary"]')).y - (await box(page, '[data-pane="thread"]')).y))
    .toBeLessThan(2);
  await expect.poll(async () => Math.round((await box(page, '[data-pane="thread"]')).width)).toBe(400);
  const primary = await box(page, '[data-pane="primary"]');
  const thread = await box(page, '[data-pane="thread"]');
  expect(primary.x + primary.width).toBeLessThanOrEqual(thread.x + 9);
  await expect(page.getByRole("button", { name: "Close thread" })).toBeVisible();
  await expect(page.getByRole("button", { name: /^Back to cos/ })).toBeHidden();
  await expect(page.getByRole("textbox", { name: "Reply in thread" })).toHaveText("half-written reply");
  // No sideways scroll at either size.
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  // Docking to narrow side switches thread to overlay mode while keeping draft.
  await page.keyboard.press(`${mod}+Shift+KeyB`);
  await expect(page.locator('[data-testid="hud"]')).toHaveAttribute("data-form", "side");
  await expect(page.locator('[data-pane="primary"]')).toBeHidden();
  await expect(page.getByRole("textbox", { name: "Reply in thread" })).toHaveText("half-written reply");
  // Returning to full area restores primary + thread side by side and preserves draft.
  await page.keyboard.press(`${mod}+Shift+KeyB`);
  await expect(page.locator('[data-testid="hud"]')).toHaveAttribute("data-form", "full");
  await expect(page.locator('[data-pane="primary"]')).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Reply in thread" })).toHaveText("half-written reply");
});

test("closing the thread returns focus to what opened it", async ({ page }) => {
  await openThread(page);
  await page.getByTestId("chrome-chat-layout").click();
  await firstReply(page, "first");
  const msg = page.locator("article").filter({ hasText: "Hello, I am" });
  await page.getByRole("button", { name: "Close thread" }).click();
  await expect(page.locator('[data-pane="thread"]')).toHaveCount(0);
  await expect(msg.getByRole("button", { name: "Reply in thread" })).toBeFocused();
  // Opened from its pill, its input takes focus (task 3826); Esc while
  // writing there goes back to the chat's input, else to the pill.
  const pill = msg.getByRole("button", { name: /^↳ 1 reply/ });
  await pill.click();
  await expect(page.getByRole("textbox", { name: "Reply in thread" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.locator('[data-pane="thread"]')).toHaveCount(0);
  await expect(page.getByLabel("Message", { exact: true })).toBeFocused();
  await pill.click();
  await pill.focus();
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
  // In side mode, Esc does not hide chat away; Cmd/Ctrl+\ hides it cleanly with no HUD pill.
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("hud")).toHaveAttribute("data-form", "side");
  await page.keyboard.press(`${mod}+KeyB`);
  await expect(page.getByTestId("hud")).toHaveAttribute("data-form", "hidden");
  await expect(page.getByTestId("hud-pill")).toHaveCount(0);
});

test.describe("reduced motion", () => {
  test.use({ reducedMotion: "reduce" });
  test("companion transitions take 0 ms and the canvas is static", async ({ page }) => {
    await page.goto("/");
    await page.getByTestId("hud-card").waitFor();
    for (const sel of ['[data-testid="companion"]', '[data-testid="hud-card"]']) {
      const d = await page.evaluate((s) => getComputedStyle(document.querySelector(s)!).transitionDuration, sel);
      expect(d.split(",").every((x) => parseFloat(x) === 0)).toBe(true);
    }
    await expect(page.getByTestId("dot-canvas")).toHaveAttribute("data-motion", "static");
  });
});

test("with motion, the companion glides for 275 ms, its faces fade in 160 ms, and the canvas animates", async ({ page }) => {
  await page.goto("/");
  await page.getByTestId("hud-card").waitFor();
  const style = (sel: string) =>
    page.evaluate((s) => {
      const cs = getComputedStyle(document.querySelector(s)!);
      return { d: cs.transitionDuration, ease: cs.transitionTimingFunction, radius: cs.borderTopLeftRadius };
    }, sel);
  const frame = await style('[data-testid="companion"]');
  const frameDurations = new Set(frame.d.split(",").map((x) => parseFloat(x)));
  expect(frameDurations.has(0.275)).toBe(true);
  expect(frame.ease).toContain("cubic-bezier(0.2, 0.8, 0.2, 1)");
  expect(frame.radius).toBe("16px");
  expect((await style('[data-testid="hud-card"]')).d.split(",").map((x) => parseFloat(x))).toContain(0.16);
  await expect(page.getByTestId("dot-canvas")).toHaveAttribute("data-motion", "animated");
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
  await expect(page.locator('[data-pane="primary"] [data-composer="primary"]')).toBeFocused();
  await page.keyboard.press(`${mod}+k`);
  await expect(page.getByRole("option").filter({ hasText: "Start a chat" })).toHaveCount(2);
});

type LabApi = {
  nodes: unknown[];
  notInstalled: Set<string>;
  installPercent: Map<string, number>;
  created: unknown[];
  chats: { id: number }[];
  notifyOffer: boolean;
  notifyLater: boolean;
  say(chat: number, sender: string, text: string): unknown;
  installing: Set<string>;
  finishInstall(harness: string, error?: string): void;
  settleLogin(name: string, ok: boolean): void;
  setProfiles(p: object): void;
  noProfiles(): void;
  emit(e: object): void;
  profiles: { activation: object };
};
/** Changes the mock server and tells the page which topics did. */
const change = (page: Page, fn: (api: LabApi) => void) =>
  page.evaluate(
    ([body]) => {
      const api = (window as unknown as { lab: { api: LabApi } }).lab.api;
      (new Function("api", `(${body})(api)`) as (a: LabApi) => void)(api);
      const w = window as unknown as { seq?: number };
      api.emit({ type: "topics_changed", seq: (w.seq = (w.seq ?? 1000) + 1), topics: ["node", "runtimes", "bots"] });
    },
    [fn.toString()],
  );

/**
 * The first run over the window (components/first-run.tsx), in Dark and
 * Light, at the standard size and the smallest window: every screen fits
 * its width, keeps its main button in reach, and is a picture to look at
 * (`test-results/`). It ends in full chat with the greeting.
 */
for (const scheme of ["dark", "light"] as const)
  for (const [w, h] of [
    [1440, 900],
    [560, 480],
  ] as const)
    test(`first run: the account, its sign-in, a bot, then the first chat (${scheme}, ${w}x${h})`, async ({ page }, info) => {
      await page.setViewportSize({ width: w, height: h });
      await page.emulateMedia({ colorScheme: scheme, reducedMotion: "reduce" });
      await page.goto("/?state=first");
      const run = page.getByTestId("first-run");
      const shot = async (name: string, main?: string) => {
        await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        expect(await run.evaluateAll((els) => els.every((e) => e.scrollWidth <= e.clientWidth))).toBe(true);
        if (main) {
          const button = page.getByRole("button", { name: main, exact: true });
          await button.scrollIntoViewIfNeeded();
          const b = (await button.boundingBox())!;
          expect(b.y).toBeGreaterThanOrEqual(0);
          expect(b.y + b.height).toBeLessThanOrEqual(h);
        }
        await page.screenshot({ path: info.outputPath(`${name}.png`) });
      };
      await expect(run.getByRole("heading", { name: "Connect your AI account" })).toBeVisible();
      await shot("1-connect");
      await run.getByRole("button", { name: /^More/ }).click();
      await expect(run.locator("[data-account]")).toHaveCount(4);
      await shot("1b-more");
      await run.getByRole("button", { name: "Use Axe Cloud or your own server" }).click();
      await expect(run.getByLabel("Address")).toBeVisible();
      await shot("1c-elsewhere", "Connect");
      await run.getByRole("button", { name: "← Back" }).click();

      // Its program is not on this Mac yet: progress, a failure, then again.
      await run.getByRole("button", { name: /^ChatGPT/ }).click();
      await expect(run.locator('[data-wait="installing"]')).toBeVisible();
      await change(page, (api) => void api.installPercent.set("codex", 42));
      await expect(run.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "42");
      // The bar says what the number says: the fill ends there and nothing else is painted.
      const bar = await run.getByRole("progressbar").evaluate((el) => {
        const svg = el.querySelector("svg")!;
        return { share: el.querySelector("rect")!.getBoundingClientRect().width / el.getBoundingClientRect().width, behind: getComputedStyle(svg).backgroundColor };
      });
      expect(bar.share).toBeCloseTo(0.42, 2);
      expect(bar.behind).toBe("rgba(0, 0, 0, 0)");
      await shot("2-install");
      await change(page, (api) => api.finishInstall("codex", "error sending request: connection reset"));
      await expect(run.getByRole("alert")).toContainText("The download stopped");
      await shot("2b-install-failed", "Try again");
      await run.getByRole("button", { name: "Try again" }).click();
      await expect(run.locator('[data-wait="installing"]')).toBeVisible();
      await change(page, (api) => api.finishInstall("codex"));

      const signIn = run.getByRole("button", { name: "Open sign-in page ↗" });
      await expect(signIn).toHaveAttribute("data-ready", "true");
      await shot("3-signin", "Open sign-in page ↗");
      await signIn.click();
      await expect(run.getByTestId("device-code")).toHaveText("WDXJ-9K4P");
      await shot("4-device-code", "Copy the code");
      await run.getByRole("button", { name: "← Back" }).click();

      await run.getByRole("button", { name: /^Claude/ }).click();
      await signIn.click();
      await run.getByLabel("Code from Claude").fill("authcode-123#state");
      await shot("5-paste-code", "Finish signing in");
      await run.getByRole("button", { name: "← Back" }).click();
      await run.getByRole("button", { name: /^Claude/ }).click();
      await run.getByRole("button", { name: "Use an API key instead" }).click();
      await run.getByLabel(/API key/).fill("sk-ant-api03 wrapped");
      await expect(run.getByTestId("format-problem")).toHaveText("API key contains 1 space: likely a wrapped line");
      await expect(run.getByRole("button", { name: "Connect" })).toBeDisabled();
      await run.getByLabel(/API key/).fill("sk-ant-" + "k".repeat(48));
      await shot("6-api-key", "Connect");
      await change(page, (api) => void (api.notifyLater = true));
      await run.getByRole("button", { name: "Connect" }).click();
      await expect(run.getByRole("textbox", { name: "Name" })).toHaveValue("scout");
      await shot("7-first-bot", "Create bot");
      await run.getByRole("button", { name: "Create bot" }).click();

      // Full chat, the list folded, the cursor in the composer.
      const greeting = page.getByTestId("first-chat");
      await expect(greeting.getByRole("heading", { name: "Start with one thing on your list." })).toBeVisible();
      await expect(page.locator('[data-testid="hud"]')).toHaveAttribute("data-form", "full");
      await expect(page.locator('[data-pane="primary"] [data-composer="primary"]')).toBeFocused();
      await expect(greeting.locator("[data-starter]")).toHaveCount(4);
      // A window too small for all of it shows the top, not the end.
      await expect(greeting.getByRole("heading")).toBeInViewport({ ratio: 1 });
      await expect(page.locator('[data-control="chat-to-end"]')).toHaveCount(0);
      expect(await greeting.evaluate((e) => e.scrollWidth <= e.clientWidth)).toBe(true);
      await page.screenshot({ path: info.outputPath("8-first-chat.png") });

      // After the first answer the notifications offer lies in the chat, over no message and no control.
      await change(page, (api) => {
        api.notifyOffer = true;
        const chat = api.chats[0]!.id;
        api.say(chat, "owner", "hello");
        api.say(chat, "bot:scout", "Hello. What can I do for you?");
      });
      const offer = page.getByTestId("notify-offer");
      await expect(offer).toBeVisible();
      await page.screenshot({ path: info.outputPath("9-first-answer.png") });
      const o = (await offer.boundingBox())!;
      const title = (await page.getByTestId("chat-title-trigger").boundingBox())!;
      const first = (await page.getByText("hello", { exact: true }).boundingBox())!;
      expect(title.y + title.height).toBeLessThanOrEqual(o.y);
      expect(o.y + o.height).toBeLessThanOrEqual(first.y);
    });

test("first run: every account fits the window of a small laptop without a scrollbar", async ({ page }) => {
  await page.setViewportSize({ width: 1010, height: 675 });
  await page.goto("/?state=first");
  const run = page.getByTestId("first-run");
  await run.getByRole("button", { name: /^More/ }).click();
  await expect(run.locator("[data-account]")).toHaveCount(4);
  expect(await run.evaluate((el) => el.scrollHeight <= el.clientHeight)).toBe(true);
});

/** Axe that did not start, and one that was here already. */
for (const scheme of ["dark", "light"] as const)
  test(`first run: a failed start, and an Axe already on this Mac (${scheme})`, async ({ page }, info) => {
    await page.emulateMedia({ colorScheme: scheme });
    await page.goto("/?state=first");
    const run = page.getByTestId("first-run");
    await expect(run.getByRole("button", { name: /^Claude/ })).toBeEnabled();
    await change(page, (api) => api.setProfiles({ activation: { ...api.profiles.activation, phase: "failed", server: "failed", node: "off", error: "Server: Address already in use (os error 48)" } }));
    await expect(run.getByRole("alert")).toContainText("Another program uses the port Axe needs");
    await expect(run.getByRole("button", { name: /^Claude/ })).toBeDisabled();
    await page.screenshot({ path: info.outputPath("start-failed.png") });
    await run.getByRole("button", { name: "Try again" }).click();
    await expect(run.getByRole("button", { name: /^Claude/ })).toBeEnabled();
    await change(page, (api) => api.setProfiles({ activation: { ...api.profiles.activation, server: "external" } }));
    await expect(run.getByTestId("found-axe")).toContainText("Using the Axe already running on this Mac.");
    await page.screenshot({ path: info.outputPath("found-axe.png") });
  });

/** The same on a connected server without a bot, inside the chat card, which it never overflows. */
for (const scheme of ["dark", "light"] as const)
  test(`first run in the chat card: waits for a computer, signs in, starts the chat (${scheme})`, async ({ page }, info) => {
    await page.emulateMedia({ colorScheme: scheme });
    await page.goto("/?state=setup");
    const card = page.locator('[data-testid="hud-card"]');
    const run = card.getByTestId("first-run");
    const shot = async (name: string) => {
      const c = (await card.boundingBox())!;
      const o = (await run.boundingBox())!;
      expect(o.x).toBeGreaterThanOrEqual(c.x - 1);
      expect(o.x + o.width).toBeLessThanOrEqual(c.x + c.width + 1);
      await page.screenshot({ path: info.outputPath(`${name}.png`) });
    };
    await expect(run.locator('[data-wait="node"]')).toBeVisible();
    await shot("1-waiting");
    await change(page, (api) => void (api.nodes = [{ name: "mac", state: "active", connected: true }]));
    await expect(run.getByRole("button", { name: /^Claude/ })).toBeEnabled({ timeout: 8000 });
    await shot("2-connect");
    await run.getByRole("button", { name: /^Claude/ }).click();
    await run.getByRole("button", { name: "Open sign-in page ↗" }).click();
    await run.getByLabel("Code from Claude").fill("authcode-123#state");
    await shot("3-code");
    await run.getByRole("button", { name: "Finish signing in" }).click();
    await shot("4-first-bot");
    await run.getByRole("button", { name: "Create bot" }).click();
    await expect(run).toHaveCount(0);
    await expect(card.locator('[data-pane="primary"] [data-composer="primary"]')).toBeFocused();
    await expect(page.getByRole("button", { name: /^Switch chat/ })).toContainText("scout");
    const created = await page.evaluate(() => (window as unknown as { lab: { api: LabApi } }).lab.api.created);
    expect(created).toEqual([{ name: "scout", agent: "claude-1", identity: "", node: "mac" }]);
  });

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

test("title bar: the first run drags by the top strip too, its surface lies below it", async ({ page }) => {
  await page.goto("/?state=first");
  const surface = page.getByTestId("first-run");
  await surface.waitFor();
  expect(await regions(page, ['[data-testid="title-bar"]'])).toEqual(["drag"]);
  const bar = (await page.getByTestId("title-bar").boundingBox())!;
  expect(bar.y).toBe(0);
  expect((await surface.boundingBox())!.y).toBeGreaterThanOrEqual(bar.y + bar.height);
});

/**
 * The top band as Electron drags it (task 3820): every `drag`/`no-drag` box
 * in document order, a drag box adds, a later no-drag box cuts (a real
 * macOS drag on the same lab screens agreed point for point). Sampled every
 * 8 px at three heights in the strip. Returns the share that drags and
 * what cuts out a point without being (or holding there) a control (a
 * button, link, field or menu): a scrim, a banner's text, a card.
 */
const band = (page: Page) =>
  page.evaluate(() => {
    const bar = document.querySelector('[data-testid="title-bar"]')!.getBoundingClientRect();
    const boxes = [...document.querySelectorAll("*")].flatMap((el) => {
      const reg = getComputedStyle(el).getPropertyValue("-webkit-app-region");
      const r = el.getBoundingClientRect();
      return (reg === "drag" || reg === "no-drag") && r.width > 0 && r.height > 0 ? [{ el, r, drag: reg === "drag" }] : [];
    });
    const control = 'button, a, input, select, textarea, [role="button"], [role="menu"], [role="menuitem"], [role="listbox"]';
    const inside = (r: DOMRect, x: number, y: number) => x >= r.left && x < r.right && y >= r.top && y < r.bottom;
    let total = 0;
    let drags = 0;
    const blocked = new Set<string>();
    for (const y of [bar.top + 8, bar.top + bar.height / 2, bar.bottom - 8])
      for (let x = 4; x < innerWidth; x += 8) {
        total++;
        let drag = false;
        let cut: Element | null = null;
        for (const b of boxes)
          if (inside(b.r, x, y)) [drag, cut] = [b.drag, b.drag ? null : b.el];
        if (drag) drags++;
        else {
          const hit = document.elementFromPoint(x, y);
          const isStripControl = (c: Element | null) =>
            c !== null &&
            inside(c.getBoundingClientRect(), x, y) &&
            (c.closest('[data-testid="title-bar"]') !== null || (hit !== null && (c === hit || c.contains(hit) || hit.contains(c))));
          if (!(cut && [cut.closest(control), ...cut.querySelectorAll(control)].some(isStripControl)))
            blocked.add(cut ? `${cut.tagName.toLowerCase()}${cut.getAttribute("data-testid") ? `[${cut.getAttribute("data-testid")}]` : `.${cut.className}`}` : "not in a drag box");
        }
      }
    return { bar: { y: bar.top, height: bar.height, width: bar.width }, share: drags / total, blocked: [...blocked] };
  });

/** Every animation and transition in the page has finished. */
const settled = (page: Page) => page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished.catch(() => null))));
const companion = async (page: Page, keys: string[], form: string) => {
  await page.getByLabel("Message", { exact: true }).waitFor();
  await settled(page);
  for (const k of keys) await page.keyboard.press(k);
  await expect(page.getByTestId("hud")).toHaveAttribute("data-form", form);
  await settled(page);
};
const SCREENS: [string, (page: Page) => Promise<void>][] = [
  ["chat, docked", (page) => companion(page, [], "side")],
  ["chat, full area", (page) => companion(page, [`${mod}+Shift+KeyB`], "full")],
  ["chat, hidden", (page) => companion(page, [`${mod}+KeyB`], "hidden")],
  [
    "⌘K open",
    async (page) => {
      await companion(page, [`${mod}+k`], "side");
      await page.getByTestId("cmdk-panel").waitFor();
      await settled(page);
    },
  ],
  [
    "Settings",
    async (page) => {
      await page.getByRole("button", { name: /^Profile: / }).click();
      await page.getByRole("menuitem", { name: "Settings" }).click();
      await page.getByRole("dialog", { name: "Settings" }).waitFor();
      await settled(page);
    },
  ],
  [
    "update banner",
    async (page) => {
      await page.getByTestId("hud-card").waitFor();
      await page.evaluate(() =>
        (window as unknown as { lab: { api: { setUpdates(p: object): void } } }).lab.api.setUpdates({
          phase: "available",
          release: { version: "0.13.0-edge.170.95404e5", channel: "edge", page: "https://example.invalid", schema: null },
        }),
      );
      await page.getByTestId("update-banner").waitFor();
    },
  ],
  [
    "onboarding",
    async (page) => {
      await page.evaluate(() => (window as unknown as { lab: { api: { noProfiles(): void } } }).lab.api.noProfiles());
      await page.getByTestId("first-run").waitFor();
    },
  ],
];

for (const [w, h] of [
  [1440, 900],
  [630, 1100],
  [560, 480],
])
  test(`title bar: the top band drags the window on every screen, only controls cut it (${w}x${h})`, async ({ page }) => {
    await page.setViewportSize({ width: w, height: h });
    const found: Record<string, { blocked: string[]; mostlyDrags: boolean }> = {};
    for (const [name, open] of SCREENS) {
      await page.goto("/");
      await open(page);
      const b = await band(page);
      expect(b.bar, name).toEqual({ y: 0, height: 40, width: w });
      // Most of the band drags. At the 560 px minimum the strip's own
      // controls and the update pill's action already cover about 45% (task
      // 3822); a cut that is not a control shows up in `blocked`.
      found[name] = { blocked: b.blocked, mostlyDrags: b.share > 0.5 };
    }
    expect(found).toEqual(Object.fromEntries(SCREENS.map(([name]) => [name, { blocked: [], mostlyDrags: true }])));
  });

test("title bar: scrolled long chat and thread history never cuts the top drag strip", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");
  await page.getByLabel("Message", { exact: true }).waitFor();
  await settled(page);

  // Seed 32 messages (including markdown links and long lines) into the active primary chat.
  await page.evaluate(() => {
    const { api, hud } = (window as unknown as {
      lab: { api: { say(chat: number, sender: string, text: string): void }; hud: { getState(): { chatId: number | null } } };
    }).lab;
    const cid = hud.getState().chatId;
    if (!cid) throw new Error("expected active chatId");
    for (let i = 1; i <= 32; i++) {
      api.say(cid, i % 2 === 0 ? "owner" : "bot:cos", `Message ${i}: scrolling history check with [a link](https://example.invalid/${i}) and plain text.`);
    }
  });
  const primaryLog = page.locator('[data-pane="primary"] [role="log"]');
  await expect.poll(async () => primaryLog.evaluate((el) => el.scrollHeight > el.clientHeight + 200)).toBe(true);
  await primaryLog.evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
  await settled(page);

  // Open a thread on the latest message and seed 32 thread replies so both panes scroll past y=0..40.
  const latest = page.locator('[data-pane="primary"] article').last();
  await latest.hover();
  await latest.getByRole("button", { name: "Reply in thread" }).click();
  await expect(page.locator('[data-pane="thread"]')).toBeVisible();
  await firstReply(page, "Thread reply 1");
  await page.evaluate(() => {
    const { api, hud } = (window as unknown as {
      lab: { api: { say(chat: number, sender: string, text: string): void }; hud: { getState(): { threadId: number | null } } };
    }).lab;
    const tid = hud.getState().threadId;
    if (!tid) throw new Error("expected open threadId");
    for (let i = 2; i <= 32; i++) {
      api.say(tid, i % 2 === 0 ? "owner" : "bot:cos", `Thread reply ${i}: checking scrolled thread history with [link](https://example.invalid/t/${i}).`);
    }
  });
  const threadLog = page.locator('[data-pane="thread"] [role="log"]');
  await expect.poll(async () => threadLog.evaluate((el) => el.scrollHeight > el.clientHeight + 200)).toBe(true);
  await threadLog.evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
  await settled(page);

  for (const [label, keys, form] of [
    ["full+thread", [`${mod}+Shift+KeyB`], "full"],
    ["side", [`${mod}+Shift+KeyB`], "side"],
  ] as const) {
    if (keys.length) {
      for (const k of keys) await page.keyboard.press(k);
      await expect(page.getByTestId("hud")).toHaveAttribute("data-form", form);
      await settled(page);
    }
    const b = await band(page);
    expect({ label, blocked: b.blocked, mostlyDrags: b.share > 0.5 }).toEqual({ label, blocked: [], mostlyDrags: true });
  }

  // Controls remain clickable and message text remains selectable.
  await page.getByRole("button", { name: /^Profile: / }).click();
  await expect(page.getByRole("menu")).toBeVisible();
  await page.keyboard.press("Escape");
  const selectable = await page.locator('[data-pane="primary"] article p').last().evaluate((el) => getComputedStyle(el).userSelect !== "none");
  expect(selectable).toBe(true);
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
    expect(b.x).toBeGreaterThanOrEqual(c.x);
    expect(b.x + b.width).toBeLessThanOrEqual(c.x + c.width);
    expect(b.y).toBeGreaterThanOrEqual(c.y);
    await expect(card.locator('[data-pane="primary"] [data-composer-input]')).toBeVisible();
    await shot("1-runtime-banner");

    // 2. The node's 426: the update is required.
    await page.evaluate(() => (window as unknown as Lab).lab.api.setUpdates({ nodeSkew: { host: "changhao.axe-os.app", need: 6, have: 2, version: "axe 0.19.4" } }));
    await expect(page.getByTestId("update-banner")).toContainText("Update Axe required (426)");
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
    await settings.getByRole("navigation", { name: "Settings sections" }).getByRole("button", { name: "Local Node" }).click();
    const node = settings.getByTestId("local-node");
    await expect(node.getByRole("note")).toContainText("macbook-pro already existed on this server");
    await shot("3-enrolled-node");

    // 4. Turning it off asks first.
    await node.getByRole("switch", { name: "Also run a local node on this Mac" }).click();
    await settings.getByRole("button", { name: "Save & Reconnect" }).click();
    const ask = page.getByRole("alertdialog", { name: "Stop local node macbook-pro-2?" });
    await expect(ask.getByRole("button", { name: "Drain & stop" })).toBeVisible();
    await shot("4-toggle-off");
    await ask.getByRole("button", { name: "Cancel" }).click();
    // The switch is still edited: closing asks to discard it.
    await page.keyboard.press("Escape");
    await page.getByRole("alertdialog", { name: "Discard unsaved changes?" }).getByRole("button", { name: "Discard" }).click();
    await expect(settings).toHaveCount(0);

    // 5. A pairing link from Axe Cloud.
    await page.evaluate(() => (window as unknown as Lab).lab.api.pushPairing({ server: "https://changhao.axe-os.app", host: "changhao.axe-os.app", code: "PAIR-8X2M" }));
    const pair = page.getByRole("dialog", { name: "Connect to changhao.axe-os.app?" });
    await expect(pair.getByRole("checkbox", { name: "Let agents run on this Mac" })).not.toBeChecked();
    await shot("5-pairing");
  });
}

/**
 * Chat polish (task 3669) in a real browser, Dark and Light: the lane spans
 * the card, the action bar floats beside a bubble without covering another
 * message, the working glyph animates (and stands still under reduced
 * motion), the thread boundary drags exactly with the pointer, and an image
 * attachment shows its thumbnail. The screenshots are the visual check.
 */
type ChatLab = {
  lab: {
    api: { chats: { id: number; status: string; unread: number }[]; emit(e: unknown): void; say(chat: number, sender: string, text: string): unknown };
    hud: { getState(): { hide(): void; open(): void } };
  };
};
const setStatus = (page: Page, status: string) =>
  page.evaluate((status) => {
    const { api } = (window as unknown as ChatLab).lab;
    api.chats[0].status = status;
    api.emit({ type: "chat_changed", chat: structuredClone(api.chats[0]) });
  }, status);

for (const scheme of ["dark", "light"] as const) {
  test(`chat polish: lane, status, action bar, attachments, switcher (${scheme})`, async ({ page }, info) => {
    await page.emulateMedia({ colorScheme: scheme });
    await page.goto("/");
    if (scheme === "light") await page.evaluate(() => document.documentElement.setAttribute("data-theme", "light"));
    await expect(page.locator('[data-pane="primary"] [data-composer="primary"]')).toBeVisible();
    const shot = (name: string) => page.screenshot({ path: info.outputPath(`${scheme}-polish-${name}.png`) });
    await page.evaluate(() => {
      const { api } = (window as unknown as ChatLab).lab;
      for (const t of ["Can you check the deploy?", "Looking now. The rollout finished; all pods are ready and the smoke check passed."]) api.say(1, t.startsWith("Can") ? "owner" : "bot:cos", t);
    });
    await page.getByTestId("chrome-chat-layout").click();
    await expect(page.getByTestId("hud")).toHaveAttribute("data-form", "full");
    await page.waitForTimeout(400);

    // The lane spans the card: the column is as wide as the stream minus its padding.
    const stream = await box(page, '[data-pane="primary"] [role="log"]');
    const column = await box(page, '[data-pane="primary"] [role="log"] > div');
    expect(stream.width - column.width).toBeLessThanOrEqual(50);

    // Working: the status line above the composer animates the glyph.
    await setStatus(page, "working");
    const line = page.getByTestId("bot-status");
    await expect(line).toHaveAttribute("data-state", "working");
    const anim = await line.locator("[data-working-glyph]").evaluate((c) => getComputedStyle(c).animationName);
    expect(anim).not.toBe("none");
    await shot("1-working");

    // The action bar on the bubble's top edge at its right corner (task
    // 3716): it overlaps only the bubble's top padding, so the pointer never
    // crosses a gap to reach it, and it stays inside the lane.
    const msgs = page.locator('[data-pane="primary"] article');
    const target = msgs.filter({ hasText: "Looking now" });
    await target.hover();
    const bar = target.getByRole("toolbar", { name: "Message actions" });
    await expect(bar).toHaveCSS("opacity", "1");
    const b = (await bar.boundingBox())!;
    const t = (await target.boundingBox())!;
    expect(b.y + b.height).toBeGreaterThan(t.y);
    expect(b.y + b.height).toBeLessThanOrEqual(t.y + 8.5);
    expect(b.x + b.width).toBeLessThanOrEqual(t.x + t.width);
    expect(b.x).toBeGreaterThanOrEqual(stream.x);
    await shot("2-action-bar");
    // One's own message: Edit and Delete sit in the overflow menu.
    const own = msgs.filter({ hasText: "Can you check" });
    await own.hover();
    await own.getByRole("button", { name: "More actions" }).click();
    await expect(page.getByRole("menuitem", { name: "Edit" })).toBeVisible();
    await expect(page.getByRole("menuitem", { name: "Delete…" })).toBeVisible();
    await shot("2b-overflow");
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menuitem", { name: "Edit" })).toHaveCount(0);

    // An image attachment: thumbnail chip with room above the input.
    const input = page.locator('[data-pane="primary"] [data-composer="primary"]');
    await input.focus();
    await page.evaluate(async () => {
      const c = document.createElement("canvas");
      c.width = 64;
      c.height = 48;
      const g = c.getContext("2d")!;
      g.fillStyle = "#3a7bd5";
      g.fillRect(0, 0, 64, 48);
      g.fillStyle = "#f5c542";
      g.fillRect(8, 8, 24, 16);
      const blob = await new Promise<Blob>((r) => c.toBlob((b) => r(b!), "image/png"));
      const dt = new DataTransfer();
      dt.items.add(new File([blob], "screenshot.png", { type: "image/png" }));
      dt.items.add(new File(["notes"], "notes.txt", { type: "text/plain" }));
      document.querySelector('[data-pane="primary"] [data-composer-input]')!.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
    });
    const thumb = page.getByTestId("attachment-thumb");
    await expect(thumb).toBeVisible();
    await expect.poll(() => thumb.evaluate((i: HTMLImageElement) => i.naturalWidth)).toBe(64);
    // Option A floating capsule: independent 24px single-line pill with
    // balanced side/bottom insets and no focus ring.
    const shape = (sel: string) =>
      page.locator(sel).evaluate((el) => {
        const cs = getComputedStyle(el);
        const parentCs = getComputedStyle(el.parentElement!);
        return {
          radius: parseFloat(cs.borderBottomLeftRadius),
          bg: cs.backgroundColor,
          border: cs.borderTopWidth,
          outline: cs.outlineStyle,
          padLeft: parseFloat(parentCs.paddingLeft),
          padRight: parseFloat(parentCs.paddingRight),
          padBottom: parseFloat(parentCs.paddingBottom),
        };
      });
    const rowShape = await shape('[data-pane="primary"] [data-composer-host="primary"] >> xpath=..');
    const panelShape = await page.locator('[data-pane="primary"]').evaluate((el) => {
      const cs = getComputedStyle(el);
      return { radius: parseFloat(cs.borderBottomLeftRadius), bg: cs.backgroundColor, border: cs.borderTopWidth };
    });
    expect(rowShape.padLeft).toBe(rowShape.padBottom);
    expect(rowShape.padRight).toBe(rowShape.padBottom);
    expect(rowShape.radius).toBe(24);
    expect(rowShape.bg).toBe(panelShape.bg);
    expect(rowShape.border).toBe(panelShape.border);
    expect(rowShape.outline).toBe("none");
    const chips = await box(page, '[aria-label="Attachments"]');
    const row = (await input.locator("..").boundingBox())!;
    expect(row.y - (chips.y + chips.height)).toBeGreaterThanOrEqual(8);
    await shot("3-attachments");

    // Scrolled up: the return button.
    await page.locator('[data-pane="primary"] [role="log"]').evaluate((el) => {
      for (let i = 0; i < 12; i++) el.querySelector("div")!.append(Object.assign(document.createElement("p"), { textContent: "·", style: "height:60px" }));
      el.scrollTop = 0;
      el.dispatchEvent(new Event("scroll"));
    });
    await page.evaluate(() => (window as unknown as ChatLab).lab.api.say(1, "bot:cos", "Deploy verified."));
    await expect(page.getByRole("button", { name: /^1 new message/ })).toBeVisible();
    await shot("4-scroll-to-latest");

    // The switcher shows activity.
    await page.evaluate(() => {
      const { api } = (window as unknown as ChatLab).lab;
      api.chats[1].unread = 2;
      api.emit({ type: "chat_changed", chat: structuredClone(api.chats[1]) });
    });
    await page.keyboard.press(`${mod}+k`);
    await expect(page.getByTestId("cmdk").locator("[data-working-glyph]")).toHaveCount(1);
    await shot("5-switcher");
    await page.keyboard.press("Escape");

    // Hidden: no HUD pill exists and chat card is hidden/inert; reopening restores live status.
    await page.evaluate(() => (window as unknown as ChatLab).lab.hud.getState().hide());
    await expect(page.getByTestId("hud")).toHaveAttribute("data-form", "hidden");
    await expect(page.getByTestId("hud-pill")).toHaveCount(0);
    await page.waitForTimeout(400);
    await shot("6-hidden-empty-canvas");
    await page.getByTestId("chrome-chat-show").click();
    await expect(page.getByTestId("hud")).toHaveAttribute("data-form", "full");
    await setStatus(page, "idle");
    await expect(page.getByTestId("bot-status")).toContainText("Idle");
    await shot("7-reopened-full-idle");
  });
}

test("the thread boundary follows the pointer, within its limits, and is kept", async ({ page }, info) => {
  await openThread(page);
  await page.getByTestId("chrome-chat-layout").click();
  await expect.poll(async () => (await box(page, '[data-testid="chat-surface"]')).width).toBeGreaterThanOrEqual(820);
  await page.waitForTimeout(400);
  const sep = page.getByTestId("thread-resizer");
  const s = (await sep.boundingBox())!;
  const before = (await box(page, '[data-pane="thread"]')).width;
  await page.mouse.move(s.x + s.width / 2, s.y + 200);
  await page.mouse.down();
  await page.mouse.move(s.x + s.width / 2 - 120, s.y + 200, { steps: 4 });
  expect(Math.round((await box(page, '[data-pane="thread"]')).width)).toBe(Math.round(before + 120));
  await page.mouse.move(s.x - 2000, s.y + 200, { steps: 2 });
  await page.mouse.up();
  const wide = (await box(page, '[data-pane="thread"]')).width;
  const surface = (await box(page, '[data-testid="chat-surface"]')).width;
  // The primary chat keeps its minimum.
  expect(surface - wide).toBeGreaterThanOrEqual(359);
  await page.screenshot({ path: info.outputPath("polish-8-thread-resized.png") });
  await page.reload();
  await openThread(page);
  await expect(page.getByTestId("thread-resizer")).toHaveAttribute("aria-valuenow", await sep.getAttribute("aria-valuenow").then((v) => v!));
});

test("the status line's mark stays put and rests after the swing it is in", async ({ page }) => {
  await page.goto("/");
  const line = page.getByTestId("bot-status");
  const glyph = line.locator("[data-working-glyph]");
  const moving = () => glyph.evaluate((g) => g.getAnimations().length);
  await expect(line).toHaveAttribute("data-state", "idle");
  expect(await moving()).toBe(0);
  const at = await glyph.boundingBox();
  await setStatus(page, "working");
  await expect.poll(moving).toBe(1);
  // The angle at which the swing goes away: a whole half turn, not the middle of one.
  const rest = glyph.evaluate(
    (g) =>
      new Promise<number>((ok) => {
        let last = 0;
        const frame = () => {
          const a = g.getAnimations()[0];
          if (!a) return ok(last);
          last = Number(a.effect!.getComputedTiming().progress);
          requestAnimationFrame(frame);
        };
        frame();
      }),
  );
  await page.waitForTimeout(500);
  await setStatus(page, "queued");
  await expect(line).toHaveAttribute("data-state", "waiting");
  // At rest from 80% on; the first frames of the next swing have barely moved.
  const progress = await rest;
  expect(progress > 0.8 || progress < 0.05, `stopped at ${progress}`).toBe(true);
  const box = await line.boundingBox();
  const after = await glyph.boundingBox();
  expect(after).toEqual(at);
  expect(after!.x).toBeLessThan(box!.x + 8);
});

test.describe("reduced motion: the working glyph", () => {
  test.use({ reducedMotion: "reduce" });
  test("stands still", async ({ page }) => {
    await page.goto("/");
    await setStatus(page, "working");
    const glyph = page.getByTestId("bot-status").locator("[data-working-glyph]");
    await expect(glyph).toBeVisible();
    expect(await glyph.evaluate((c) => getComputedStyle(c).animationName)).toBe("none");
  });
});

test("thread: the root scrolls away with the replies; one N-replies row sits between", async ({ page }) => {
  await openThread(page);
  await firstReply(page, `Reply 1: ${"a longer line of text to fill the pane. ".repeat(3)}`);
  await page.evaluate(() => {
    type Api = { chats: { id: number; kind: string }[]; say(chat: number, sender: string, text: string): void };
    const api = (window as unknown as { lab: { api: Api } }).lab.api;
    const t = api.chats.find((c) => c.kind === "thread")!;
    for (let i = 2; i <= 14; i++) api.say(t.id, "bot:cos", `Reply ${i}: ${"a longer line of text to fill the pane. ".repeat(3)}`);
  });
  const log = page.getByRole("log", { name: "Thread messages" });
  const sep = log.getByRole("separator", { name: "14 replies" });
  await expect(sep).toBeVisible();
  const root = log.locator("article").first();
  await expect(root).toContainText("Hello, I am");
  // A normal message: styled like a reply (no accent border, tint or sticky).
  const look = (el: Element) => {
    const s = getComputedStyle(el);
    return [s.borderLeftWidth, s.backgroundColor, s.position, s.paddingLeft];
  };
  // Against a reply from the same sender (the first reply is the owner's).
  expect(await root.evaluate(look)).toEqual(await log.locator("article").nth(2).evaluate(look));
  expect(await root.evaluate((el) => getComputedStyle(el).position)).not.toBe("sticky");
  // The separator's rule is a hairline right of the label.
  const rule = await sep.evaluate((el) => {
    const s = getComputedStyle(el, "::after");
    return { top: s.borderTopWidth, grow: s.flexGrow };
  });
  expect(rule).toEqual({ top: "1px", grow: "1" });
  // At the end (where a thread opens) the root has scrolled out of view.
  const area = (await log.boundingBox())!;
  await expect.poll(async () => (await root.boundingBox())!.y + (await root.boundingBox())!.height).toBeLessThan(area.y);
  // Scrolled to the top it is back, first, with the separator below it.
  await log.evaluate((el) => (el.scrollTop = 0));
  await expect.poll(async () => (await root.boundingBox())!.y).toBeGreaterThanOrEqual(area.y - 1);
  expect((await sep.boundingBox())!.y).toBeGreaterThan((await root.boundingBox())!.y);
});

/**
 * Sealed form cards in chat, in Dark and Light (`?state=forms`): open with
 * a secret, a file and a multi-line text field; more than 5 fields behind
 * Fill form; delivered and expired as one row; a forged link refused; the
 * send in flight (submitting); and the read-only card in two bots' chat.
 * Each card fits its bubble; the screenshots are the visual check.
 */
for (const scheme of ["dark", "light"] as const) {
  test(`sealed form cards in chat, every state (${scheme})`, async ({ page }, info) => {
    await page.emulateMedia({ colorScheme: scheme });
    await page.goto("/?state=forms");
    const card = (purpose: string) => page.locator(`[aria-label="Sealed form: ${purpose}"]`);
    const shot = async (name: string, purpose: string) => {
      const c = card(purpose);
      await c.scrollIntoViewIfNeeded();
      const b = (await c.boundingBox())!;
      const bubble = (await c.locator("xpath=ancestor::article").boundingBox())!;
      expect(b.x + b.width).toBeLessThanOrEqual(bubble.x + bubble.width + 1);
      await page.mouse.move(0, 0);
      await c.screenshot({ path: info.outputPath(`${scheme}-${name}.png`) });
    };
    await expect(card("Apple signing certificate")).toHaveAttribute("data-state", "open");
    await expect(card("App Store Connect API")).toHaveAttribute("data-state", "open");
    await expect(card("Staging DB password")).toHaveAttribute("data-state", "delivered");
    await expect(card("Deploy token")).toHaveAttribute("data-state", "expired");
    await expect(card("Forged form")).toHaveAttribute("data-state", "invalid");
    await expect(card("App Store Connect API").getByRole("button", { name: "Fill form" })).toBeVisible();
    await shot("1-open", "Apple signing certificate");
    await shot("2-collapsed", "App Store Connect API");
    await shot("3-delivered", "Staging DB password");
    await shot("4-expired", "Deploy token");
    await shot("5-invalid", "Forged form");
    // Filled in, then sent: held while the send is in flight.
    const open = card("Apple signing certificate");
    await open.getByLabel("API token").fill("dummy-token-1234");
    await open.locator('input[type="file"]').setInputFiles({ name: "signing.p12", mimeType: "application/x-pkcs12", buffer: Buffer.alloc(1500, 1) });
    await open.getByLabel("Note").fill("Team: Example Inc.\nExpires 2027-12");
    await shot("6-filled", "Apple signing certificate");
    await page.evaluate(() => (window as unknown as { lab: { api: { holding: Set<string> } } }).lab.api.holding.add("submitForm"));
    await open.getByRole("button", { name: "Seal and send" }).click();
    await expect(open).toHaveAttribute("data-state", "submitting");
    await shot("7-submitting", "Apple signing certificate");
    await page.evaluate(() => (window as unknown as { lab: { api: { release(): void } } }).lab.api.release());
    await expect(open).toHaveAttribute("data-state", "delivered");
    await shot("8-delivered-after-send", "Apple signing certificate");
    // Two bots' chat: the owner reads it; the card has no inputs.
    await page.getByTestId("chrome-chat-layout").click();
    await page.getByTestId("chat-rail").getByRole("button", { name: /cos ↔ ops/ }).click();
    await expect(card("Token for ops")).toHaveAttribute("data-state", "open");
    await expect(card("Token for ops").locator("input, textarea, select")).toHaveCount(0);
    await shot("9-read-only", "Token for ops");
  });
}

/**
 * The Settings sheet (option A, store doc
 * harvis/docs/decisions/axe-desktop-settings-design.md) in a real browser,
 * Dark and Light, wide and at the window's minimum size: every section of
 * both scopes, an idle profile and the Save bar. The sheet fits the window
 * (no page overflow), its header and footer stay in view while the pane
 * scrolls. Screenshots in test-results/.
 */
for (const scheme of ["dark", "light"] as const) {
  for (const [size, viewport] of [
    ["wide", { width: 1440, height: 900 }],
    ["narrow", { width: 560, height: 480 }],
  ] as const) {
    test(`settings sheet: sections, idle profile and Save bar (${scheme}, ${size})`, async ({ page }, info) => {
      await page.setViewportSize(viewport);
      await page.emulateMedia({ colorScheme: scheme });
      await page.goto("/?state=multinode");
      await page.evaluate(async () => {
        const api = (window as unknown as { lab: { api: { switchProfile(id: string): Promise<unknown>; setProfiles(p: unknown): void; profiles: { activation: object } } } }).lab.api;
        await api.switchProfile("axe-cloud");
        api.setProfiles({ activation: { ...api.profiles.activation, node: "running", runs: 2 } });
      });
      await page.getByRole("button", { name: /^Profile: / }).click();
      await page.getByRole("menuitem", { name: "Settings" }).click();
      const settings = page.getByRole("dialog", { name: "Settings" });
      const rail = settings.getByRole("navigation", { name: "Settings sections" });
      const shot = async (name: string, file = name) => {
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        const box = (await settings.boundingBox())!;
        expect(box.x).toBeGreaterThanOrEqual(0);
        expect(box.y).toBeGreaterThanOrEqual(0);
        expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
        expect(box.y + box.height).toBeLessThanOrEqual(viewport.height);
        // The pane's title and footer never scroll away.
        for (const part of [settings.getByRole("heading", { level: 2, name }), settings.locator("footer").last()]) {
          const b = (await part.boundingBox())!;
          expect(b.y).toBeGreaterThanOrEqual(box.y);
          expect(b.y + b.height).toBeLessThanOrEqual(box.y + box.height + 1);
        }
        await page.waitForFunction(() => document.getAnimations().every((x) => x.playState !== "running"));
        await page.screenshot({ path: info.outputPath(`${scheme}-${size}-settings-${file.toLowerCase().replace(/ /g, "-")}.png`) });
      };
      for (const name of ["Connection", "Local Node", "General", "CLI", "Updates"]) {
        await rail.getByRole("button", { name }).click();
        await expect(rail.getByRole("button", { name })).toHaveAttribute("aria-current", "page");
        await shot(name);
      }
      // An idle profile, inspected without switching.
      await rail.getByRole("button", { name: "Connection" }).click();
      await rail.getByRole("combobox", { name: "Profile" }).click();
      await page.getByRole("option", { name: "This Mac" }).click();
      await expect(settings.getByTestId("settings-scope")).toHaveText("Profile · This Mac (idle)");
      await expect(settings.getByRole("button", { name: "Open Portal ↗" })).toBeDisabled();
      await page.mouse.move(0, 0);
      await shot("Connection", "idle profile");
      // An edit: the Save bar.
      await settings.getByLabel("Profile name").fill("Studio Mac");
      await expect(settings.getByRole("button", { name: "Save" })).toBeVisible();
      await shot("Connection", "save bar");
      await settings.getByRole("button", { name: "Discard" }).click();
      await page.keyboard.press("Escape");
      await expect(settings).toHaveCount(0);
    });
  }
}

/**
 * Typed refs (task 3704, Direction A) in a real browser, Dark and Light: a
 * ref the text names is an inline chip, one docked ref is a compact card,
 * five dock as chips, seven as four and "+3 more"; a 400ms hover opens the
 * preview card. Nothing scrolls sideways. The screenshots are the gallery.
 */
type RefLab = {
  lab: {
    api: {
      refs: Map<string, unknown>;
      say(chat: number, sender: string, text: string, opts?: { refs?: string[] }): unknown;
    };
  };
};
const LAB_SHA = "914d6d909879d783c64a9530837ab8555fd1baf576115308c84ed116b17db907";
const LAB_REFS = [
  { ref: "task:3674", kind: "task", id: "3674", found: true, title: "Remove focus ring everywhere", state: "in_progress", owner: "bot:cos", labels: ["ui", "desktop"] },
  { ref: "task:3675", kind: "task", id: "3675", found: true, title: "Chat primitive components: visual design proposal", state: "escalated", owner: "bot:cos", labels: ["desktop", "writing"] },
  { ref: "routine:14", kind: "routine", id: "14", found: true, name: "oss-pr-intake", title: "OSS PR hourly intake", schedule: "0 * * * *", enabled: true, archived: false, owner: "bot:cos", labels: ["oss"], next_at: null },
  { ref: `blob:${LAB_SHA}`, kind: "blob", id: LAB_SHA, found: true, name: "62-image.png", size: 18_841, content_type: "image/png" },
  { ref: "doc:team/decisions/chat-primitive-components.md", kind: "doc", id: "team/decisions/chat-primitive-components.md", found: true, title: "Chat Primitive Components", description: "Visual component design for every axe primitive in chat", version: "4c1e0a9", size: 14_300 },
  { ref: "bot:ops", kind: "bot", id: "ops", found: true, state: "active", archived: false, live_runs: 2, contexts: 4, active_contexts: ["a", "b"] },
  { ref: "goal:desktop-v1", kind: "goal", id: "desktop-v1", found: true, goal_id: 3, name: "desktop-v1", state: "active", objective: "Ship Quiet chat and settings UX", deadline: "2026-12-20T00:00:00Z" },
];

for (const scheme of ["dark", "light"] as const) {
  test(`chat refs: inline chips, cards, dock overflow, hover preview (${scheme})`, async ({ page }, info) => {
    await page.emulateMedia({ colorScheme: scheme });
    await page.goto("/");
    if (scheme === "light") await page.evaluate(() => document.documentElement.setAttribute("data-theme", "light"));
    await expect(page.locator('[data-pane="primary"] [data-composer="primary"]')).toBeVisible();
    await page.getByTestId("chrome-chat-layout").click();
    await expect(page.getByTestId("hud")).toHaveAttribute("data-form", "full");
    const shot = (name: string) => page.screenshot({ path: info.outputPath(`${scheme}-refs-${name}.png`) });
    const say = (text: string, refs: string[]) =>
      page.evaluate(
        ({ text, refs, all }) => {
          const { api } = (window as unknown as RefLab).lab;
          for (const r of all) api.refs.set(r.ref, r);
          api.say(1, "bot:cos", text, { refs });
        },
        { text, refs, all: LAB_REFS },
      );
    const msg = (text: string) => page.locator("article").filter({ hasText: text });

    // 1 ref: named inline as a chip, a second ref (the doc) docked as a card.
    await say("Queued task:3674 across Desktop and portal, and drafted the component proposal for visual review:", ["task:3674", LAB_REFS[4]!.ref]);
    const one = msg("Queued");
    await expect(one.getByRole("button", { name: "task:3674 Remove focus ring everywhere" })).toBeVisible();
    await expect(one.getByRole("group", { name: "References" }).getByRole("button", { name: /^doc:team\/decisions/ })).toBeVisible();
    await page.mouse.move(5, 5);
    await page.waitForTimeout(300);
    await shot("1-one-ref");

    // 5 refs: five chips, no overflow toggle.
    const five = LAB_REFS.slice(1, 6).map((r) => r.ref);
    await say("Status: five open items.", five);
    const dock5 = msg("Status: five").getByRole("group", { name: "References" });
    await expect(dock5.locator("button[data-kind]")).toHaveCount(5);
    await expect(dock5.locator("button[data-status=found]")).toHaveCount(5);
    await page.mouse.move(5, 5);
    await page.waitForTimeout(300);
    await shot("2-five-refs");

    // Hover preview on a chip after 400ms.
    await dock5.getByRole("button", { name: /^task:3675 / }).hover();
    const preview = page.getByRole("dialog", { name: "Preview of task:3675" });
    await expect(preview).toBeVisible();
    await expect(preview).toContainText("Chat primitive components: visual design proposal");
    await expect(preview).toContainText("Click to preview");
    await page.waitForTimeout(300);
    await shot("3-hover-preview");
    await page.keyboard.press("Escape");
    await expect(preview).toBeHidden();

    // 7 refs: four chips and "+3 more", which expands in place.
    await page.mouse.move(5, 5);
    await say("Weekly digest: every ref this week.", LAB_REFS.map((r) => r.ref));
    const dock7 = msg("Weekly digest").getByRole("group", { name: "References" });
    await expect(dock7.locator("button[data-kind]")).toHaveCount(4);
    const log = page.locator('[data-pane="primary"] [role="log"]');
    const toEnd = () => log.evaluate((el) => el.scrollTo({ top: el.scrollHeight }));
    await page.waitForTimeout(300);
    await toEnd();
    await page.waitForTimeout(300);
    await shot("4-overflow");
    await dock7.getByRole("button", { name: "+3 more" }).click();
    await expect(dock7.locator("button[data-kind]")).toHaveCount(7);
    await page.mouse.move(5, 5);
    await toEnd();
    await page.waitForTimeout(300);
    await shot("5-overflow-expanded");

    // Nothing scrolls sideways.
    expect(await log.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
  });
}

/**
 * Voice input in Dark and Light (task 3671): idle (microphone and its
 * options), the options menu, recording (the field's red edge, a moving
 * meter, Cancel, Stop and Send beside the field), transcribing, and the
 * transcript in the field, unsent until Enter; then the same with Parakeet,
 * whose words show while the user speaks. The screenshots are the visual
 * check (`test-results/`).
 */
type VoiceApi = { calls: { method: string }[]; transcript: string; holding: Set<string>; disk: Map<string, string>; release(): void; parakeetMac(): void; sttFinish(m: string): void; hears(fixed: string, text?: string): void };
type VoiceLab = { lab: { api: VoiceApi } };
for (const scheme of ["dark", "light"] as const) {
  test(`voice input: recording state, review before send (${scheme})`, async ({ page }, info) => {
    await page.emulateMedia({ colorScheme: scheme });
    await page.goto("/");
    const card = page.locator('[data-testid="hud-card"]');
    const shot = (name: string) => card.screenshot({ path: info.outputPath(`${scheme}-voice-${name}.png`) });
    const calls = (m: string) => page.evaluate((m) => (window as unknown as VoiceLab).lab.api.calls.filter((c) => c.method === m).length, m);
    const composer = page.getByLabel("Message", { exact: true });
    await composer.fill("Quick note:");
    await expect(page.getByRole("button", { name: "Start voice input" })).toBeVisible();
    await shot("1-idle");

    await page.getByRole("button", { name: "Voice input options" }).click();
    const menu = page.getByRole("menu");
    await expect(menu.getByRole("menuitemradio", { name: "System default" })).toHaveAttribute("aria-checked", "true");
    const m = (await menu.boundingBox())!;
    expect(m.y).toBeGreaterThanOrEqual(0);
    expect(m.x + m.width).toBeLessThanOrEqual((page.viewportSize()?.width ?? 0) + 1);
    await shot("2-options");
    await menu.getByRole("menuitemradio", { name: "English" }).click();
    await expect(menu).toHaveCount(0);

    await page.evaluate(() => {
      const api = (window as unknown as VoiceLab).lab.api;
      api.transcript = "please ship the voice input fix today";
      api.holding.add("transcribe");
    });
    await page.getByRole("button", { name: "Start voice input" }).click();
    const strip = page.getByTestId("voice-strip");
    await expect(strip).toHaveAttribute("data-voice", "recording");
    // The typed text stays. Unmistakable: the field's red edge, a meter that moves.
    await expect(composer).toHaveText("Quick note:");
    const danger = await page.evaluate(() => {
      const probe = document.createElement("span");
      probe.style.color = "var(--status-danger)";
      document.body.append(probe);
      const c = getComputedStyle(probe).color;
      probe.remove();
      return c;
    });
    await expect.poll(() => strip.evaluate((e) => getComputedStyle(e.parentElement!).borderTopColor)).toBe(danger);
    const bars = () => page.getByTestId("voice-meter").evaluate((e) => [...e.children].map((b) => getComputedStyle(b).transform).join("|"));
    const first = await bars();
    await expect.poll(bars).not.toBe(first);
    await expect(strip.getByRole("status")).toHaveText("Listening…");
    await page.waitForTimeout(1000);
    await shot("3-recording");

    await strip.getByRole("button", { name: "Stop and edit" }).click();
    await expect(strip).toHaveAttribute("data-voice", "transcribing");
    await shot("4-transcribing");
    await page.evaluate(() => (window as unknown as VoiceLab).lab.api.release());
    await expect(composer).toHaveText("Quick note: please ship the voice input fix today");
    await expect(composer).toBeFocused();
    expect(await calls("sendMessage")).toBe(0);
    await shot("5-transcribed");
    await page.keyboard.press("Enter");
    await expect.poll(() => calls("sendMessage")).toBe(1);
  });

  test(`live text: words while speaking, nothing jumps, Send (${scheme})`, async ({ page }, info) => {
    await page.emulateMedia({ colorScheme: scheme });
    await page.goto("/");
    const card = page.locator('[data-testid="hud-card"]');
    const shot = (name: string) => card.screenshot({ path: info.outputPath(`${scheme}-live-${name}.png`) });
    const composer = page.getByLabel("Message", { exact: true });
    const row = page.locator('[data-composer-row]').first();
    const strip = page.getByTestId("voice-strip");
    const start = page.getByRole("button", { name: "Start voice input" });
    const hears = (fixed: string, text = "") => page.evaluate(([f, t]) => (window as unknown as VoiceLab).lab.api.hears(f, t), [fixed, text]);
    await expect(start).toBeVisible();
    await page.evaluate(() => {
      const { api } = (window as unknown as VoiceLab).lab;
      api.parakeetMac();
      api.sttFinish("parakeet-tdt-0.6b-v2");
      api.transcript = "Could you ask the team to move the release to Thursday, because the last test run found two problems, and send me a short summary this evening?";
      api.holding.add("endLive");
    });

    const idle = (await row.boundingBox())!;
    await start.click();
    await expect(strip).toHaveAttribute("data-voice", "recording");
    await expect(composer).toBeFocused();
    await shot("1-listening");
    // Starting moves nothing: the box is as high as it was.
    expect((await row.boundingBox())!.height).toBe(idle.height);
    await strip.getByRole("button", { name: "Cancel voice input" }).click();
    await expect(strip).toHaveCount(0);

    await composer.fill("For Monday:");
    await start.click();
    await expect(strip).toHaveAttribute("data-voice", "recording");
    const send = strip.getByRole("button", { name: "Send" });
    const words = "Could you ask the team to move the release to Thursday because the last test run found two problems and".split(" ");
    const live = composer.locator("[data-live-text]");
    let [height, right] = [0, (await send.boundingBox())!.x];
    for (let n = 1; n <= words.length; n++) {
      await hears("", words.slice(0, n).join(" "));
      await expect(live).toContainText(words[n - 1]);
      const box = (await row.boundingBox())!;
      // It only grows, upward and by whole lines, and the buttons stay under the pointer.
      expect(box.height).toBeGreaterThanOrEqual(height);
      expect(Math.abs(box.y + box.height - (idle.y + idle.height))).toBeLessThan(1);
      expect((await send.boundingBox())!.x).toBe(right);
      [height, right] = [box.height, (await send.boundingBox())!.x];
      if (n === 4) await shot("2-words");
    }
    // Shorter again: the box keeps its height.
    await hears("", words.slice(0, 5).join(" "));
    expect((await row.boundingBox())!.height).toBe(height);
    await hears("Could you ask the team to move the release to Thursday, because the last test run found two problems,", "and send me a short");
    const style = await live.evaluate((e) => [getComputedStyle(e).fontStyle, getComputedStyle(e).color, getComputedStyle(e.parentElement!).color]);
    expect(style[0]).toBe("italic");
    expect(style[1]).not.toBe(style[2]);
    await shot("3-long");
    expect(await page.evaluate(() => [...(window as unknown as VoiceLab).lab.api.disk.values()].join())).not.toContain("release to Thursday");

    await page.waitForTimeout(600);
    await strip.getByRole("button", { name: "Stop and edit" }).click();
    await expect(strip).toHaveAttribute("data-voice", "transcribing");
    await expect(live).toContainText("send me a short");
    await shot("4-finishing");
    await page.evaluate(() => (window as unknown as VoiceLab).lab.api.release());
    await expect(composer).toHaveText(/^For Monday: Could you .* this evening\?$/);
    await expect(live).toHaveCount(0);
    await expect(composer).toBeFocused();
    await shot("5-text");
    const sent = () => page.evaluate(() => (window as unknown as VoiceLab).lab.api.calls.filter((c) => c.method === "sendMessage").length);
    expect(await sent()).toBe(0);

    // The same with Send, by its key.
    await composer.fill("");
    await start.click();
    await expect(strip).toHaveAttribute("data-voice", "recording");
    await hears("", "Thanks a lot");
    await page.evaluate(() => {
      const { api } = (window as unknown as VoiceLab).lab;
      api.transcript = "Thanks a lot!";
      api.holding.clear();
    });
    await page.waitForTimeout(1100);
    await page.keyboard.press("Enter");
    await expect.poll(sent).toBe(1);
    await expect(composer).toHaveText("");
    await expect(strip).toHaveCount(0);
    await shot("6-sent");
  });
}

for (const scheme of ["dark", "light"] as const) {
  test(`draft thread: Reply in thread focuses its composer and creates only on first send (${scheme})`, async ({ page }, info) => {
    await page.emulateMedia({ colorScheme: scheme });
    await page.goto("/");
    if (scheme === "light") await page.evaluate(() => document.documentElement.setAttribute("data-theme", "light"));
    await expect(page.locator('[data-pane="primary"] [data-composer="primary"]')).toBeVisible();
    await page.getByTestId("chrome-chat-layout").click();
    await expect(page.getByTestId("hud")).toHaveAttribute("data-form", "full");
    const msg = page.locator('[data-pane="primary"] article').filter({ hasText: "Hello, I am" });
    await msg.hover();
    await msg.getByRole("button", { name: "Reply in thread" }).click();
    await expect(page.locator('[data-pane="thread"]')).toBeVisible();
    const input = page.getByRole("textbox", { name: "Reply in thread" });
    await expect(input).toBeFocused();
    // No thread created yet: no reply pill on the root message.
    await expect(msg.getByRole("button", { name: /^↳/ })).toHaveCount(0);
    await expect.poll(async () => Math.round((await box(page, '[data-pane="thread"]')).width)).toBe(400);
    await page.mouse.move(5, 5);
    await page.getByTestId("chat-surface").screenshot({ path: info.outputPath(`thread-draft-focused-${scheme}.png`) });
    // First send creates the thread and posts the reply.
    await page.keyboard.type("First reply in this thread");
    await page.keyboard.press("Enter");
    await expect(page.getByRole("log", { name: "Thread messages" })).toContainText("First reply in this thread");
    await expect(msg.getByRole("button", { name: /^↳ 1 reply/ })).toBeVisible();
    await expect(input).toBeFocused();
    await page.getByTestId("chat-surface").screenshot({ path: info.outputPath(`thread-first-send-${scheme}.png`) });
  });
}

test("draft attachments: attach -> switch chat -> return retains text, image preview, and file -> send once", async ({ page }, info) => {
  // Minimal valid 2x2 PNG (synthetic fixture).
  const pngBytes = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFElEQVR42mP8z8BQz0AEYBxVSF8FAI4bAwf9M1xJAAAAAElFTkSuQmCC",
    "base64",
  );
  await page.goto("/");
  const composer = page.locator('[data-pane="primary"] [data-composer="primary"]');
  await expect(composer).toBeVisible();
  await composer.click();
  await page.keyboard.type("Draft with attachments");
  const fileInput = page.locator('[data-pane="primary"] input[type="file"]');
  await fileInput.setInputFiles([
    { name: "preview.png", mimeType: "image/png", buffer: pngBytes },
    { name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("synthetic note") },
  ]);
  const chips = page.locator('[data-pane="primary"] [aria-label="Attachments"] li');
  await expect(chips).toHaveCount(2);
  await expect(chips.nth(0)).toHaveAttribute("data-status", "ready");
  await expect(chips.nth(1)).toHaveAttribute("data-status", "ready");
  const thumb = chips.nth(0).getByTestId("attachment-thumb");
  await expect(thumb).toBeVisible();
  await expect.poll(() => thumb.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0)).toBe(true);
  await page.getByTestId("chat-surface").screenshot({ path: info.outputPath("draft-att-1-attached.png") });

  // Switch to another chat via the full-area left chat rail.
  await page.getByTestId("chrome-chat-layout").click();
  const rail = page.getByTestId("chat-rail");
  await rail.locator('button[title="ops"]').click();
  await expect(composer).toHaveText("");
  await expect(chips).toHaveCount(0);
  await page.getByTestId("chat-surface").screenshot({ path: info.outputPath("draft-att-2-other-chat.png") });

  // Return to cos chat: text, both attachments, loaded image preview, and focus are preserved.
  await rail.locator('button[title="cos"]').click();
  await expect(composer).toHaveText("Draft with attachments");
  await expect(composer).toBeFocused();
  await expect(chips).toHaveCount(2);
  await expect(chips.nth(0)).toContainText("preview.png");
  await expect(chips.nth(1)).toContainText("notes.txt");
  await expect.poll(() => thumb.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0)).toBe(true);

  // Full -> Side -> Hidden -> Side -> Full also preserves draft text and both attachments.
  await page.keyboard.press(`${mod}+Shift+KeyB`);
  await expect(page.getByTestId("hud")).toHaveAttribute("data-form", "side");
  await expect(composer).toHaveText("Draft with attachments");
  await expect(chips).toHaveCount(2);
  await page.getByTestId("chrome-chat-hide").click();
  await expect(page.getByTestId("hud")).toHaveAttribute("data-form", "hidden");
  await page.getByTestId("chrome-chat-show").click();
  await expect(page.getByTestId("hud")).toHaveAttribute("data-form", "side");
  await expect(composer).toHaveText("Draft with attachments");
  await expect(chips).toHaveCount(2);
  await page.keyboard.press(`${mod}+Shift+KeyB`);
  await expect(page.getByTestId("hud")).toHaveAttribute("data-form", "full");
  await expect(composer).toHaveText("Draft with attachments");
  await expect(chips).toHaveCount(2);
  await composer.focus();
  await page.getByTestId("chat-surface").screenshot({ path: info.outputPath("draft-att-3-returned.png") });

  // Send once: message appears with attachments and draft clears.
  await page.keyboard.press("Enter");
  await expect(chips).toHaveCount(0);
  await expect(composer).toHaveText("");
  await expect(page.getByRole("log", { name: "Messages" })).toContainText("Draft with attachments");
  await page.getByTestId("chat-surface").screenshot({ path: info.outputPath("draft-att-4-sent.png") });
});
