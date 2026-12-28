/**
 * Browser verification for approved Desktop chat navigation, bot monograms,
 * bounded K=4 inline thread sublayer, mode-aware local title popovers,
 * consolidated outer TitleBar layout controls, animated sidebar motion,
 * reduced-motion/transparency fallbacks, and real WCAG contrast measurements.
 */
import { expect, test, type Locator, type Page } from "@playwright/test";

const EVIDENCE_DIR = process.env.EVIDENCE_DIR || "";

function luminance(r: number, g: number, b: number): number {
  const c = [r, g, b].map((v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
}

function contrastRatio(fg: [number, number, number], bg: [number, number, number]): number {
  const l1 = luminance(...fg);
  const l2 = luminance(...bg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

async function seedCrowdedWorkspace(page: Page) {
  await page.evaluate(() => {
    const w = window as unknown as {
      lab: {
        api: {
          chats: Array<Record<string, unknown>>;
          messages: Map<number, Array<Record<string, unknown>>>;
          emit(e: unknown): void;
        };
      };
    };
    const api = w.lab.api;
    const mkMembers = (bot: string) => [
      { principal: "owner", role: "owner", joined_at: "2026-12-01T00:00:00Z", left_at: null, read_seq: 0 },
      { principal: `bot:${bot}`, role: "member", joined_at: "2026-12-01T00:00:00Z", left_at: null, read_seq: 0 },
    ];
    const roMembers = (a: string, b: string) => [
      { principal: `bot:${a}`, role: "owner", joined_at: "2026-12-01T00:00:00Z", left_at: null, read_seq: 0 },
      { principal: `bot:${b}`, role: "member", joined_at: "2026-12-01T00:00:00Z", left_at: null, read_seq: 0 },
    ];
    const bots = [
      { id: 1, name: "ops-bot", status: "working", unread: 0, total: 64, tUnread: 2, tWorking: 1, at: "2026-12-18T09:27:00Z" },
      { id: 2, name: "eng-lead", status: "idle", unread: 1, total: 12, tUnread: 1, tWorking: 0, at: "2026-12-18T09:00:00Z" },
      { id: 3, name: "infra-ops", status: "idle", unread: 0, total: 9, tUnread: 0, tWorking: 0, at: "2026-12-18T06:00:00Z" },
      { id: 4, name: "billing-ops", status: "idle", unread: 0, total: 6, tUnread: 0, tWorking: 0, at: "2026-12-18T02:00:00Z" },
      { id: 5, name: "quant-desk-long-bot-name-overflow-check", status: "idle", unread: 0, total: 0, tUnread: 0, tWorking: 0, at: "2026-12-17T10:00:00Z" },
    ];
    const chats: Array<Record<string, unknown>> = bots.map((b) => ({
      id: b.id,
      title: "",
      kind: "direct",
      created_by: "owner",
      policy: { bot_wake: "always" },
      archived_at: null,
      created_at: "2026-12-01T00:00:00Z",
      updated_at: b.at,
      members: mkMembers(b.name),
      last_message: b.id * 100,
      unread: b.unread,
      status: b.status,
      parent_chat_id: null,
      root_message_id: null,
      thread_summary: { total: b.total, unread: b.tUnread, working: b.tWorking },
    }));
    chats.push({
      id: 90,
      title: "",
      kind: "direct",
      created_by: "bot:ops-bot",
      policy: { bot_wake: "always" },
      archived_at: null,
      created_at: "2026-12-01T00:00:00Z",
      updated_at: "2026-12-18T07:00:00Z",
      members: roMembers("ops-bot", "billing-ops"),
      last_message: 9000,
      unread: 0,
      status: "idle",
      parent_chat_id: null,
      root_message_id: null,
      thread_summary: { total: 0, unread: 0, working: 0 },
    });

    // 64 threads under ops-bot (id=1), with an old target thread beyond page 1 (index 55)
    const threadTitles = [
      "Staging webhook retry spike after proxy header change",
      "Q4 onboarding copy review with very long title ellipsis verification",
      "TLS cert rotation runbook",
      "Billing alert thresholds",
    ];
    for (let i = 0; i < 64; i++) {
      const tid = 1000 + i;
      const day = Math.max(1, 18 - Math.floor(i / 4));
      const hour = 23 - (i % 24);
      const ts = `2026-12-${String(day).padStart(2, "0")}T${String(hour).padStart(2, "0")}:00:00Z`;
      const title = i === 55 ? "Cloud billing Polar webhook retry" : threadTitles[i] ?? `Incident review #${i + 1}`;
      chats.push({
        id: tid,
        title,
        kind: "thread",
        created_by: "owner",
        policy: { bot_wake: "always" },
        archived_at: null,
        created_at: ts,
        updated_at: ts,
        members: mkMembers("ops-bot"),
        last_message: tid * 10,
        unread: i === 1 ? 2 : 0,
        status: i === 0 ? "working" : "idle",
        parent_chat_id: 1,
        root_message_id: 100,
        thread_summary: null,
      });
      api.messages.set(tid, [
        {
          id: tid * 10,
          chat_id: tid,
          sender: "bot:ops-bot",
          kind: "text",
          text: `Trace notes for ${title}.`,
          refs: [],
          attachments: [],
          reply_to: null,
          flags: {},
          at: ts,
        },
      ]);
    }
    api.chats = chats;
    api.messages.set(1, [
      {
        id: 100,
        chat_id: 1,
        sender: "bot:ops-bot",
        kind: "text",
        text: "Checking staging logs and the Polar webhook queue now. I opened a thread for the trace breakdown.",
        refs: [],
        attachments: [],
        reply_to: null,
        flags: {},
        thread: { chat_id: 1000, reply_count: 6, last_at: "2026-12-18T09:25:00Z", unread: 0 },
        at: "2026-12-18T09:12:00Z",
      },
    ]);
    api.emit({ type: "resync" });
    (window as unknown as { lab: { hud: { getState(): { setForm(f: string): void } } } }).lab.hud.getState().setForm("full");
  });
}

test("thread rows line up with the bot's name at every sidebar width, and hover actions never cover a name", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/");
  await expect(page.getByTestId("chat-surface")).toBeVisible();
  await seedCrowdedWorkspace(page);
  const rail = page.getByTestId("chat-rail");
  const sublayer = page.getByTestId("chat-threads-1");
  await expect(sublayer.locator("button[data-thread-id]")).toHaveCount(4);
  const long = sublayer.locator('button[data-thread-id="1001"]');
  const rectOf = async (loc: Locator) => {
    const b = await loc.boundingBox();
    if (!b) throw new Error("expected a visible box");
    return b;
  };
  const x = async (loc: Locator) => Math.round((await rectOf(loc)).x);
  for (const [key, width] of [["Home", 200], ["End", 420]] as const) {
    await page.getByRole("separator", { name: /sidebar/i }).press(key);
    await expect.poll(async () => Math.round((await rectOf(rail)).width)).toBe(width);
    const name = await x(rail.locator('button[data-chat-id="1"]').getByText("ops-bot", { exact: true }));
    for (const t of await sublayer.locator("button[data-thread-id]").all()) expect(await x(t.locator("span").nth(1))).toBe(name);
    expect(await x(page.getByTestId("all-threads-1").locator("span"))).toBe(name);
    // The unread dot stands left of the names.
    const dot = await rectOf(long.locator("span").first());
    expect(dot.x + dot.width).toBeLessThan(name);
    await long.hover();
    const action = page.getByTestId("thread-rename-1001");
    await expect(action).toBeVisible();
    const label = await rectOf(long.locator("span").nth(1));
    expect(label.x + label.width).toBeLessThanOrEqual((await rectOf(action)).x);
    // The hidden time and count leave their room to the name.
    expect((await rectOf(action)).x - (label.x + label.width)).toBeLessThan(12);
    await page.mouse.move(900, 400);
  }
});

test("crowded sidebar, bounded K=4 threads, old thread beyond page 1, title popovers, and contrast in dark & light", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "dark" });
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/");
  await expect(page.getByTestId("chat-surface")).toBeVisible();
  await seedCrowdedWorkspace(page);

  // Starts in Full Area by default
  await expect(page.getByTestId("hud")).toHaveAttribute("data-form", "full");
  const sublayer = page.getByTestId("chat-threads-1");
  await expect(sublayer).toBeVisible();
  await expect(sublayer.locator("button[data-thread-id]")).toHaveCount(4);

  // Open first thread (unread id=1001, "Q4 onboarding copy review...") -> child thread wears raised pill, parent wears active-ancestor
  const firstThreadBtn = sublayer.locator("button[data-thread-id]").first();
  await expect(firstThreadBtn).toHaveAttribute("data-unread", "true");
  await firstThreadBtn.click();
  await expect(page.locator('[data-pane="thread"]')).toBeVisible();
  await expect(page.locator('[data-pane="thread"] h2')).toContainText("Q4 onboarding copy review");
  await expect(page.getByTestId("chat-rail").locator('button[data-active-ancestor="true"]')).toHaveCount(1);

  // Verify contrast ratios in Dark theme (actual computed colors on surface)
  const measureContrast = async () =>
    page.evaluate(() => {
      const parseRgb = (s: string): [number, number, number] => {
        const m = s.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
        return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : [0, 0, 0];
      };
      const shell = document.querySelector("[data-form]") as HTMLElement;
      const navBg = parseRgb(getComputedStyle(shell).backgroundColor);
      const selectedRow =
        (document.querySelector('[data-testid="chat-rail"] button[data-selected="true"]') as HTMLElement | null) ??
        (document.querySelector('[data-testid="chat-rail"] button[data-active-ancestor="true"]') as HTMLElement);
      const selectedFg = parseRgb(getComputedStyle(selectedRow).color);
      const primaryLabel = document.querySelector('[data-testid="chat-rail"] [data-active-ancestor="true"]') as HTMLElement;
      const primaryFg = parseRgb(getComputedStyle(primaryLabel).color);
      const subtitleEl = document.querySelector('[data-testid="chat-rail"] [data-active-ancestor="true"] span:last-child') as HTMLElement | null;
      const subtitleFg = subtitleEl ? parseRgb(getComputedStyle(subtitleEl).color) : primaryFg;
      return { navBg, selectedFg, primaryFg, subtitleFg };
    });

  const darkC = await measureContrast();
  expect(contrastRatio(darkC.selectedFg, darkC.navBg)).toBeGreaterThan(7);
  expect(contrastRatio(darkC.primaryFg, darkC.navBg)).toBeGreaterThan(7);

  if (EVIDENCE_DIR) {
    await page.waitForTimeout(320);
    await page.screenshot({ path: `${EVIDENCE_DIR}/01-full-area-dark.png` });
  }

  // Retrieve 3-week-old thread beyond page 1 via Full Area Option T1 title dropdown
  await page.getByTestId("chat-title-trigger").click();
  const popover = page.getByTestId("scoped-thread-popover");
  await expect(popover).toBeVisible();
  if (EVIDENCE_DIR) await page.screenshot({ path: `${EVIDENCE_DIR}/03-title-popover-full-t1-dark.png` });
  await popover.getByRole("textbox").fill("polar");
  await expect(popover.getByRole("button", { name: /Cloud billing Polar webhook retry/ })).toBeVisible();
  await popover.getByRole("button", { name: /Cloud billing Polar webhook retry/ }).click();
  await expect(popover).toHaveCount(0);

  // Old thread is selected in the thread pane, and is NOT promoted to slot 1 of ops-bot's K=4 inline sublayer!
  // Because "Q4 onboarding copy review" was read above, newest active thread ("Staging webhook retry spike") is now slot 1.
  await expect(page.locator('[data-pane="thread"] h2')).toContainText("Cloud billing Polar webhook retry");
  const firstSlotTitle = await sublayer.locator("button[data-thread-id]").first().getAttribute("title");
  expect(firstSlotTitle).not.toBe("Cloud billing Polar webhook retry");
  expect(firstSlotTitle).toContain("Staging webhook retry spike");

  // Switch to Light theme and verify contrast + screenshot
  await page.getByTestId("chrome-theme").click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await page.waitForTimeout(250);
  const lightC = await measureContrast();
  expect(contrastRatio(lightC.selectedFg, lightC.navBg)).toBeGreaterThan(7);
  expect(contrastRatio(lightC.primaryFg, lightC.navBg)).toBeGreaterThan(7);
  if (EVIDENCE_DIR) {
    await page.screenshot({ path: `${EVIDENCE_DIR}/02-full-area-light.png` });
  }
  console.log(
    JSON.stringify({
      contrast_dark_selected: Number(contrastRatio(darkC.selectedFg, darkC.navBg).toFixed(2)),
      contrast_dark_primary: Number(contrastRatio(darkC.primaryFg, darkC.navBg).toFixed(2)),
      contrast_light_selected: Number(contrastRatio(lightC.selectedFg, lightC.navBg).toFixed(2)),
      contrast_light_primary: Number(contrastRatio(lightC.primaryFg, lightC.navBg).toFixed(2)),
    }),
  );

  // Close thread, switch to Side mode -> local chat & thread switcher with Global search… ⌘K footer
  await page.locator('[data-pane="thread"]').getByRole("button", { name: "Close thread" }).click();
  await page.getByTestId("chrome-chat-layout").click();
  await expect(page.getByTestId("hud")).toHaveAttribute("data-form", "side");
  await page.getByTestId("chat-title-trigger").click();
  await expect(page.getByTestId("local-chat-switcher")).toBeVisible();
  if (EVIDENCE_DIR) await page.screenshot({ path: `${EVIDENCE_DIR}/04-side-local-switcher-light.png` });
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("local-chat-switcher")).toHaveCount(0);
  await expect(page.getByTestId("chat-title-trigger")).toBeFocused();
  await expect(page.getByTestId("hud")).toHaveAttribute("data-form", "side");

  // Global ⌘K search: verify Option I1 monogram tiles & zero robot-face SVGs
  await page.getByTestId("chrome-search").click();
  await expect(page.getByTestId("cmdk")).toBeVisible();
  const botMonograms = await page.locator('[data-testid="cmdk"] [data-kind="bot"] [data-testid="bot-monogram"]').count();
  const leadingBotSvgs = await page.locator('[data-testid="cmdk"] [data-kind="bot"] > span:first-child svg').count();
  expect(botMonograms).toBeGreaterThan(0);
  expect(leadingBotSvgs).toBe(0);
  if (EVIDENCE_DIR) {
    await page.getByRole("combobox").fill("ops");
    await page.waitForTimeout(350);
    await page.screenshot({ path: `${EVIDENCE_DIR}/05-cmdk-monograms-light.png` });
  }
  await page.keyboard.press("Escape");
});

test("animated sidebar motion: interruptibility, focus handoff, scroll preservation, narrow overlay, and reduced motion", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "dark" });
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/");
  await seedCrowdedWorkspace(page);
  const toggle = page.getByTestId("chat-list-toggle");
  const slot = page.getByTestId("chat-rail-slot");
  await expect(slot).toHaveAttribute("data-open", "true");

  // Focus an item inside sidebar, then close via keyboard/click -> focus returns to toggle before inert
  const firstRailBtn = page.getByTestId("chat-rail").locator("button[data-chat-rail-item]").first();
  await firstRailBtn.focus();
  await expect(firstRailBtn).toBeFocused();
  await toggle.click();
  await expect(slot).not.toHaveAttribute("data-open");
  // Interrupt mid-flight (~80ms into 275ms transition) and reverse back open
  await page.waitForTimeout(80);
  const midWidth = await slot.evaluate((el) => el.getBoundingClientRect().width);
  expect(midWidth).toBeGreaterThan(0);
  expect(midWidth).toBeLessThan(248);
  await toggle.click();
  await expect(slot).toHaveAttribute("data-open", "true");
  await page.waitForTimeout(320);
  const finalWidth = await slot.evaluate((el) => Math.round(el.getBoundingClientRect().width));
  expect(finalWidth).toBe(248);

  // Narrow viewport (<760px): overlay drawer + scrim
  await page.setViewportSize({ width: 640, height: 760 });
  await toggle.click();
  await expect(slot).toHaveAttribute("data-open", "true");
  await expect(page.getByTestId("chat-rail-scrim")).toBeVisible();
  if (EVIDENCE_DIR) {
    await page.waitForTimeout(320);
    await page.screenshot({ path: `${EVIDENCE_DIR}/06-narrow-overlay-dark.png` });
  }
  await page.keyboard.press("Escape");
  await expect(slot).not.toHaveAttribute("data-open");
  await expect(toggle).toBeFocused();

  // Reduced motion: every transition duration drops to 0s
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.setViewportSize({ width: 1280, height: 800 });
  const dur = await slot.evaluate((el) => getComputedStyle(el).transitionDuration);
  expect(dur.split(",").every((s) => s.trim() === "0s")).toBe(true);
});

test("sidebar full-panel thread page push/back, resize persistence, and animated bot section switch", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "dark" });
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/");
  await expect(page.getByTestId("chat-surface")).toBeVisible();
  await seedCrowdedWorkspace(page);
  await expect(page.getByTestId("hud")).toHaveAttribute("data-form", "full");
  await page.waitForTimeout(320);

  // Type a draft in ops-bot primary chat so we verify draft preservation across sidebar navigation & resize
  const composer = page.locator('[data-pane="primary"] [data-composer-input]');
  await composer.fill("Keep this draft intact");

  // 1. Sidebar resize via pointer drag & keyboard, shared by both pages
  const resizer = page.getByTestId("chat-rail-resizer");
  await expect(resizer).toBeVisible();
  const box = await resizer.boundingBox();
  expect(box).not.toBeNull();
  await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2);
  await page.mouse.down();
  await page.mouse.move(box!.x + box!.width / 2 + 72, box!.y + box!.height / 2);
  await page.mouse.up();
  await expect(resizer).toHaveAttribute("aria-valuenow", "320");
  const railBoxWide = await page.getByTestId("chat-rail").boundingBox();
  expect(Math.round(railBoxWide!.width)).toBe(320);

  // 2. Push full-sidebar thread page from "All 64 threads · Filter…" (occupies 100% of resized sidebar width, zero clipping)
  // Use a shorter viewport height so the root sidebar genuinely overflows and scrolls.
  await page.setViewportSize({ width: 1280, height: 360 });
  const rootScroll = page.getByTestId("chat-rail-scroll");
  await expect
    .poll(() => rootScroll.evaluate((el) => el.scrollHeight - el.clientHeight))
    .toBeGreaterThan(36);
  await rootScroll.evaluate((el) => {
    el.scrollTop = 36;
  });
  expect(await rootScroll.evaluate((el) => el.scrollTop)).toBe(36);
  await page.getByTestId("all-threads-1").click();
  const threadsPage = page.getByTestId("sidebar-threads-page");
  await expect(threadsPage).toBeVisible();
  await page.waitForTimeout(320);
  const pageBox = await threadsPage.boundingBox();
  expect(Math.round(pageBox!.width)).toBe(320);
  // Zero horizontal overflow / clipping on search input and footer
  const noClip = await threadsPage.evaluate((el) => el.scrollWidth <= el.clientWidth + 1);
  expect(noClip).toBe(true);

  // Bounded paging: first page has 50 items and shows Load more threads…
  await expect(page.getByTestId("sidebar-threads-load-more")).toBeVisible();
  await page.getByTestId("sidebar-threads-load-more").click();
  await expect(threadsPage.locator("button[data-sidebar-thread-item]")).toHaveCount(64);

  // Search filter works without clipping and finds old thread
  await page.getByTestId("sidebar-threads-search").fill("Polar");
  await expect(threadsPage.getByRole("button", { name: /Cloud billing Polar webhook retry/ })).toBeVisible();

  // Back slides right out, restores root scroll and focus to trigger, preserves draft
  await page.getByTestId("sidebar-threads-back").click();
  await expect(threadsPage).toHaveCount(0);
  const restoredScroll = await rootScroll.evaluate((el) => el.scrollTop);
  expect(restoredScroll).toBe(36);
  await expect(page.getByTestId("all-threads-1")).toBeFocused();
  await expect(composer).toContainText("Keep this draft intact");

  // 3. Responsive narrow resize clamping (shrink viewport to 780px -> max rail width clamps to <= 360px)
  await page.setViewportSize({ width: 780, height: 800 });
  await resizer.focus();
  await page.keyboard.press("End");
  const clampedMax = Number(await resizer.getAttribute("aria-valuenow"));
  expect(clampedMax).toBeLessThanOrEqual(360);
  expect(clampedMax).toBeGreaterThanOrEqual(200);

  // 4. Animated bot section expansion/collapse on bot switch + rapid interruptible toggles
  await page.setViewportSize({ width: 1280, height: 800 });
  const engBtn = page.getByTestId("chat-rail").locator('button[data-chat-id="2"]');
  const opsBtn = page.getByTestId("chat-rail").locator('button[data-chat-id="1"]');
  await engBtn.click();
  // ops-bot collapse wrapper is immediately inert while collapsing
  const opsCollapse = page.getByTestId("chat-threads-collapse-1");
  await expect(opsCollapse).toHaveAttribute("inert", "");
  // Interrupt mid-collapse by clicking back to ops-bot
  await page.waitForTimeout(60);
  await opsBtn.click();
  await expect(opsCollapse).toHaveAttribute("data-expanded", "true");
  await expect(opsCollapse).not.toHaveAttribute("inert");
  await expect(composer).toContainText("Keep this draft intact");
});

test("bot row trailing controls never overlap metadata, and shared selection pill slides smoothly across rows", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "dark" });
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/");
  await expect(page.getByTestId("chat-surface")).toBeVisible();
  await seedCrowdedWorkspace(page);
  await expect(page.getByTestId("hud")).toHaveAttribute("data-form", "full");
  await page.waitForTimeout(340);

  const rail = page.getByTestId("chat-rail");
  const stage = page.getByTestId("chat-rail-stage");
  const pill = page.getByTestId("sidebar-selection-pill");

  // 1. Trailing controls geometry: expand chevron and trailing metadata (working glyph + timestamp) never overlap,
  //    both at default width (248px) and narrow min width (200px), in dark & light themes.
  const assertNoTrailingOverlap = async (chatId: number) => {
    const expandBtn = page.getByTestId(`chat-expand-${chatId}`);
    const rowBtn = rail.locator(`button[data-chat-id="${chatId}"]`);
    const expandBox = await expandBtn.boundingBox();
    const rowBox = await rowBtn.boundingBox();
    expect(expandBox).not.toBeNull();
    expect(rowBox).not.toBeNull();
    // Expand button sits strictly to the right of the primary row button (zero overlap with timestamp/working glyph)
    expect(rowBox!.x + rowBox!.width).toBeLessThanOrEqual(expandBox!.x + 0.5);
    expect(Math.round(expandBox!.width)).toBe(24);
    expect(Math.round(expandBox!.height)).toBe(24);
  };
  await assertNoTrailingOverlap(1);
  await assertNoTrailingOverlap(2);

  // Shrink sidebar to narrow minimum (200px) and re-verify zero overlap
  const resizer = page.getByTestId("chat-rail-resizer");
  await resizer.focus();
  await page.keyboard.press("Home");
  await expect(resizer).toHaveAttribute("aria-valuenow", "200");
  await assertNoTrailingOverlap(1);
  await assertNoTrailingOverlap(2);

  // Reset sidebar width to default (248px) via double-click
  await resizer.dblclick();
  await expect(resizer).toHaveAttribute("aria-valuenow", "248");

  // 2. Shared sliding selection surface: managed pill with zero double-selected background
  await expect(stage).toHaveAttribute("data-pill-managed", "true");
  await expect(pill).toHaveCSS("opacity", "1");

  const rectOf = async (loc: ReturnType<typeof page.locator>) => {
    const b = await loc.boundingBox();
    expect(b).not.toBeNull();
    return b!;
  };
  const wrapOf = (chatId: number) => rail.locator(`[data-selection-target="c:${chatId}"]`);
  const btnOf = (chatId: number) => rail.locator(`button[data-chat-id="${chatId}"]`);

  // Click non-adjacent bot (from ops-bot id=1 to billing-ops id=4) -> pill visibly slides mid-flight and settles on target
  const startPill = await rectOf(pill);
  await btnOf(4).dispatchEvent("click");
  await page.waitForTimeout(45);
  const midPill = await rectOf(pill);
  expect(midPill.y).toBeGreaterThan(startPill.y + 4);
  await page.waitForTimeout(360);
  const settled4 = await rectOf(pill);
  const target4 = await rectOf(wrapOf(4));
  expect(Math.abs(settled4.y - target4.y)).toBeLessThanOrEqual(1.5);
  expect(Math.abs(settled4.height - target4.height)).toBeLessThanOrEqual(1.5);

  // Rapid reversal mid-flight: click ops-bot (id=1), then 50ms later reverse to infra-ops (id=3)
  await btnOf(1).dispatchEvent("click");
  await page.waitForTimeout(50);
  await btnOf(3).dispatchEvent("click");
  await page.waitForTimeout(420);
  const settled3 = await rectOf(pill);
  const target3 = await rectOf(wrapOf(3));
  expect(Math.abs(settled3.y - target3.y)).toBeLessThanOrEqual(1.5);

  // Adjacent keyboard selection: focus bot 2 and press Enter -> pill slides to bot 2
  await btnOf(2).focus();
  await page.keyboard.press("Enter");
  await page.waitForTimeout(420);
  const settled2 = await rectOf(pill);
  const target2 = await rectOf(wrapOf(2));
  expect(Math.abs(settled2.y - target2.y)).toBeLessThanOrEqual(1.5);

  // Verify Light theme too
  await page.getByTestId("chrome-theme").click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await assertNoTrailingOverlap(1);

  // Reduced motion: selection snaps immediately with no mid-flight lag
  await page.emulateMedia({ reducedMotion: "reduce" });
  await btnOf(4).click();
  await page.waitForTimeout(20);
  const reducedPill = await rectOf(pill);
  const reducedTarget = await rectOf(wrapOf(4));
  expect(Math.abs(reducedPill.y - reducedTarget.y)).toBeLessThanOrEqual(1.5);
  await expect(pill).not.toHaveAttribute("data-moving");
});

test("sidebar rows animate smoothly on reorder with coherent selection pill, bursts, focus preservation, overlay, and reduced motion", async ({
  page,
}) => {
  await page.emulateMedia({ colorScheme: "dark" });
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/");
  await expect(page.getByTestId("chat-surface")).toBeVisible();
  await seedCrowdedWorkspace(page);
  await expect(page.getByTestId("hud")).toHaveAttribute("data-form", "full");
  await page.waitForTimeout(340);

  const rail = page.getByTestId("chat-rail");
  const pill = page.getByTestId("sidebar-selection-pill");
  const sublayer = page.getByTestId("chat-threads-1");

  const rectOf = async (loc: ReturnType<typeof page.locator>) => {
    const b = await loc.boundingBox();
    expect(b).not.toBeNull();
    return b!;
  };
  const primaryWrap = (chatId: number) => rail.locator(`[data-selection-target="c:${chatId}"]`);
  const botBtn = (chatId: number) => rail.locator(`button[data-chat-id="${chatId}"]`);
  const chatOrder = () =>
    rail.locator("button[data-chat-id]").evaluateAll((els) => els.map((e) => Number((e as HTMLElement).dataset.chatId)));
  const threadOrder = () =>
    sublayer.locator("button[data-thread-id]").evaluateAll((els) => els.map((e) => Number((e as HTMLElement).dataset.threadId)));

  // 1. Selected expanded bot (ops-bot id=1) moves down coherently with its raised selection pill when billing-ops (id=4) gets unread
  const startB1 = await rectOf(botBtn(1));
  const startB4 = await rectOf(botBtn(4));
  expect(startB4.y).toBeGreaterThan(startB1.y + 100);

  await page.evaluate(() => {
    const w = window as unknown as { lab: { api: { chats: Array<Record<string, unknown>>; emit(e: unknown): void } } };
    w.lab.api.chats = w.lab.api.chats.map((c) =>
      c.id === 4 ? { ...c, unread: 2, updated_at: "2026-12-18T11:00:00Z" } : c,
    );
    w.lab.api.emit({ type: "resync" });
  });

  await page.waitForTimeout(60);
  const midSnap = await page.evaluate(() => {
    const b1 = document.querySelector('[data-testid="chat-rail"] button[data-chat-id="1"]')?.getBoundingClientRect();
    const b4 = document.querySelector('[data-testid="chat-rail"] button[data-chat-id="4"]')?.getBoundingClientRect();
    const pillEl = document.querySelector('[data-testid="sidebar-selection-pill"]')?.getBoundingClientRect();
    const wrap1 = document.querySelector('[data-testid="chat-rail"] [data-selection-target="c:1"]')?.getBoundingClientRect();
    return { b1Y: b1?.top ?? 0, b4Y: b4?.top ?? 0, pillY: pillEl?.top ?? 0, wrap1Y: wrap1?.top ?? 0 };
  });
  // Mid-flight: billing-ops has not instantaneously snapped to the top yet, and pill stays locked to moving ops-bot
  expect(midSnap.b4Y).toBeGreaterThan(startB1.y + 4);
  expect(midSnap.b4Y).toBeLessThan(startB4.y - 4);
  expect(midSnap.b1Y).toBeGreaterThanOrEqual(startB1.y);
  expect(Math.abs(midSnap.pillY - midSnap.wrap1Y)).toBeLessThanOrEqual(2.5);

  await page.waitForTimeout(320);
  const settledB1 = await rectOf(botBtn(1));
  const settledB4 = await rectOf(botBtn(4));
  const settledPill = await rectOf(pill);
  const settledWrap1 = await rectOf(primaryWrap(1));
  expect(settledB1.y).toBeGreaterThan(startB1.y + 30);
  expect(Math.abs(settledB4.y - startB1.y)).toBeLessThanOrEqual(1.5);
  expect(Math.abs(settledPill.y - settledWrap1.y)).toBeLessThanOrEqual(1.5);
  expect((await chatOrder()).slice(0, 2)).toEqual([4, 1]);

  // 2. Visible inline thread reorder inside expanded ops-bot + selected thread pill lock
  const initialThreads = await threadOrder();
  const bottomThreadId = initialThreads[initialThreads.length - 1];
  const secondThreadId = initialThreads[1];
  // Select the 2nd visible thread so it wears the raised pill
  await sublayer.locator(`button[data-thread-id="${secondThreadId}"]`).click();
  await page.waitForTimeout(320);

  const startBottomThread = await rectOf(sublayer.locator(`button[data-thread-id="${bottomThreadId}"]`));
  await page.evaluate((tid: number) => {
    const w = window as unknown as { lab: { api: { chats: Array<Record<string, unknown>>; emit(e: unknown): void } } };
    w.lab.api.chats = w.lab.api.chats.map((c) =>
      c.id === tid ? { ...c, unread: 1, updated_at: "2026-12-18T23:30:00Z" } : c,
    );
    w.lab.api.emit({ type: "resync" });
  }, bottomThreadId);

  await page.waitForTimeout(60);
  const midThreadSnap = await page.evaluate(
    ({ movingId, selectedId }) => {
      const moving = document
        .querySelector(`[data-testid="chat-threads-1"] button[data-thread-id="${movingId}"]`)
        ?.getBoundingClientRect();
      const sel = document
        .querySelector(`[data-testid="chat-threads-1"] button[data-thread-id="${selectedId}"]`)
        ?.getBoundingClientRect();
      const pillEl = document.querySelector('[data-testid="sidebar-selection-pill"]')?.getBoundingClientRect();
      return { movingY: moving?.top ?? 0, selY: sel?.top ?? 0, pillY: pillEl?.top ?? 0 };
    },
    { movingId: bottomThreadId, selectedId: secondThreadId },
  );
  expect(midThreadSnap.movingY).toBeLessThan(startBottomThread.y - 2);
  expect(Math.abs(midThreadSnap.pillY - midThreadSnap.selY)).toBeLessThanOrEqual(2.5);

  await page.waitForTimeout(320);
  const afterThreads = await threadOrder();
  expect(afterThreads[0]).toBe(bottomThreadId);
  const settledThreadPill = await rectOf(pill);
  const settledSelectedThread = await rectOf(sublayer.locator(`button[data-thread-id="${secondThreadId}"]`));
  expect(Math.abs(settledThreadPill.y - settledSelectedThread.y)).toBeLessThanOrEqual(1.5);

  // 3. Rapid burst reorder + keyboard focus preservation without scroll jump
  await botBtn(1).focus();
  await expect(botBtn(1)).toBeFocused();
  await page.evaluate(() => {
    const w = window as unknown as { lab: { api: { chats: Array<Record<string, unknown>>; emit(e: unknown): void } } };
    w.lab.api.chats = w.lab.api.chats.map((c) =>
      c.id === 3 ? { ...c, unread: 1, updated_at: "2026-12-18T11:10:00Z" } : c,
    );
    w.lab.api.emit({ type: "resync" });
  });
  await page.waitForTimeout(55);
  await page.evaluate(() => {
    const w = window as unknown as { lab: { api: { chats: Array<Record<string, unknown>>; emit(e: unknown): void } } };
    w.lab.api.chats = w.lab.api.chats.map((c) =>
      c.id === 5 ? { ...c, unread: 1, updated_at: "2026-12-18T11:15:00Z" } : c,
    );
    w.lab.api.emit({ type: "resync" });
  });
  await page.waitForTimeout(360);
  expect((await chatOrder()).slice(0, 3)).toEqual([5, 3, 4]);
  await expect(botBtn(1)).toBeFocused();
  // Zero lingering running reorder animations after settle
  const lingeringAnims = await rail.locator("li[data-reorder-key]").evaluateAll((els) =>
    els.reduce((sum, el) => sum + el.getAnimations().length, 0),
  );
  expect(lingeringAnims).toBe(0);

  // 4. Arrival and removal settle cleanly
  await page.evaluate(() => {
    const w = window as unknown as { lab: { api: { chats: Array<Record<string, unknown>>; emit(e: unknown): void } } };
    w.lab.api.chats = [
      ...w.lab.api.chats,
      {
        id: 6,
        title: "",
        kind: "direct",
        created_by: "owner",
        policy: { bot_wake: "always" },
        archived_at: null,
        created_at: "2026-12-18T11:20:00Z",
        updated_at: "2026-12-18T11:20:00Z",
        members: [
          { principal: "owner", role: "owner", joined_at: "2026-12-18T11:20:00Z", left_at: null, read_seq: 0 },
          { principal: "bot:fresh-alert", role: "member", joined_at: "2026-12-18T11:20:00Z", left_at: null, read_seq: 0 },
        ],
        last_message: 600,
        unread: 1,
        status: "idle",
        parent_chat_id: null,
        root_message_id: null,
        thread_summary: { total: 0, unread: 0, working: 0 },
      },
    ];
    w.lab.api.emit({ type: "resync" });
  });
  await page.waitForTimeout(340);
  expect((await chatOrder())[0]).toBe(6);

  await page.evaluate(() => {
    const w = window as unknown as { lab: { api: { chats: Array<Record<string, unknown>>; emit(e: unknown): void } } };
    w.lab.api.chats = w.lab.api.chats.filter((c) => c.id !== 6);
    w.lab.api.emit({ type: "resync" });
  });
  await page.waitForTimeout(340);
  expect((await chatOrder())[0]).toBe(5);

  // 5. Narrow overlay drawer reorder works cleanly without clipping
  await page.setViewportSize({ width: 640, height: 760 });
  await page.getByTestId("chat-list-toggle").click();
  await expect(page.getByTestId("chat-rail-scrim")).toBeVisible();
  await page.waitForTimeout(300);
  await page.evaluate(() => {
    const w = window as unknown as { lab: { api: { chats: Array<Record<string, unknown>>; emit(e: unknown): void } } };
    w.lab.api.chats = w.lab.api.chats.map((c) =>
      c.id === 2 ? { ...c, unread: 4, updated_at: "2026-12-18T11:30:00Z" } : c,
    );
    w.lab.api.emit({ type: "resync" });
  });
  await page.waitForTimeout(340);
  expect((await chatOrder())[0]).toBe(2);
  await page.keyboard.press("Escape");

  // 6. Reduced motion: reorder snaps immediately with zero running animations
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.evaluate(() => {
    const w = window as unknown as { lab: { api: { chats: Array<Record<string, unknown>>; emit(e: unknown): void } } };
    w.lab.api.chats = w.lab.api.chats.map((c) =>
      c.id === 3 ? { ...c, unread: 5, updated_at: "2026-12-18T11:40:00Z" } : c,
    );
    w.lab.api.emit({ type: "resync" });
  });
  await page.waitForTimeout(20);
  const reducedAnims = await rail.locator("li[data-reorder-key]").evaluateAll((els) =>
    els.reduce((sum, el) => sum + el.getAnimations().length, 0),
  );
  expect(reducedAnims).toBe(0);
  expect((await chatOrder())[0]).toBe(3);
});

test("deferred read-induced thread reorder stays stable while active and animates smoothly on release in inline and full lists", async ({
  page,
}) => {
  await page.emulateMedia({ colorScheme: "dark" });
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/");
  await expect(page.getByTestId("chat-surface")).toBeVisible();
  await seedCrowdedWorkspace(page);
  await expect(page.getByTestId("hud")).toHaveAttribute("data-form", "full");

  // Configure two unread threads on ops-bot (id=1):
  // - 1002 (unread=2, older than read 1000 & 1001, newer than 1003) -> slot 0
  // - 1003 (unread=3, older than read 1000, 1001, 1004) -> slot 1
  // Read threads: 1000 (newest), 1001 (2nd), 1004 (3rd), ...
  await page.evaluate(() => {
    const w = window as unknown as {
      lab: {
        api: {
          chats: Array<Record<string, unknown>>;
          markRead(chatId: number, seq: number): Promise<unknown>;
          emit(e: unknown): void;
        };
      };
    };
    const origMarkRead = w.lab.api.markRead.bind(w.lab.api);
    w.lab.api.markRead = (chatId: number, seq: number) => {
      const target = w.lab.api.chats.find((c) => c.id === chatId);
      if (target && Number(target.unread) > 0) {
        const delta = Number(target.unread);
        target.unread = 0;
        const parent = w.lab.api.chats.find((c) => c.id === target.parent_chat_id);
        const summary = parent?.thread_summary as { total: number; unread: number; working: number } | null | undefined;
        if (parent && summary) {
          parent.thread_summary = { ...summary, unread: Math.max(0, summary.unread - delta) };
        }
      }
      return origMarkRead(chatId, seq);
    };
    w.lab.api.chats = w.lab.api.chats.map((c) => {
      if (c.id === 1) return { ...c, thread_summary: { total: 65, unread: 5, working: 0 } };
      if (c.id === 1000) return { ...c, unread: 0, status: "idle", updated_at: "2026-12-18T09:50:00Z" };
      if (c.id === 1001) return { ...c, unread: 0, updated_at: "2026-12-18T09:40:00Z" };
      if (c.id === 1002) return { ...c, unread: 2, updated_at: "2026-12-18T09:20:00Z" };
      if (c.id === 1003) return { ...c, unread: 3, updated_at: "2026-12-18T09:10:00Z" };
      if (c.id === 1004) return { ...c, unread: 0, updated_at: "2026-12-18T09:30:00Z" };
      return c;
    });
    w.lab.api.emit({ type: "resync" });
  });
  await page.waitForTimeout(340);

  const rail = page.getByTestId("chat-rail");
  const sublayer = page.getByTestId("chat-threads-1");
  const pill = page.getByTestId("sidebar-selection-pill");
  const threadOrder = () =>
    sublayer.locator("button[data-thread-id]").evaluateAll((els) => els.map((e) => Number((e as HTMLElement).dataset.threadId)));
  const rectOf = async (loc: ReturnType<typeof page.locator>) => {
    const b = await loc.boundingBox();
    expect(b).not.toBeNull();
    return b!;
  };

  expect(await threadOrder()).toEqual([1002, 1003, 1000, 1001]);

  // 1. Click unread thread 1003 at slot 1 (below unread 1002):
  //    markRead fires immediately, unread dot disappears immediately, row stays at slot 1 (NOT pinned to top and NOT dropped out of K=4!).
  const t1003Btn = sublayer.locator('button[data-thread-id="1003"]');
  const before1003 = await rectOf(t1003Btn);
  await t1003Btn.click();
  await expect(t1003Btn).not.toHaveAttribute("data-unread");
  await expect(t1003Btn).toHaveAttribute("data-selected", "true");
  await page.waitForTimeout(340);
  expect(await threadOrder()).toEqual([1002, 1003, 1000, 1001]);
  const afterClick1003 = await rectOf(t1003Btn);
  expect(Math.abs(afterClick1003.y - before1003.y)).toBeLessThanOrEqual(1.5);
  const pillOn1003 = await rectOf(pill);
  expect(Math.abs(pillOn1003.y - afterClick1003.y)).toBeLessThanOrEqual(1.5);

  // 2. Keyboard-activate unread thread 1002 (at slot 0) while 1003 is active:
  //    1003 releases (drops below read 1000, 1001, 1004 -> out of K=4), 1002 marks read immediately and stays stable at slot 0!
  const t1002Btn = sublayer.locator('button[data-thread-id="1002"]');
  const before1002 = await rectOf(t1002Btn);
  await t1002Btn.focus();
  await page.keyboard.press("Enter");
  await expect(t1002Btn).not.toHaveAttribute("data-unread");
  await expect(t1002Btn).toHaveAttribute("data-selected", "true");
  await page.waitForTimeout(340);
  expect(await threadOrder()).toEqual([1002, 1000, 1001, 1004]);
  const afterKey1002 = await rectOf(t1002Btn);
  expect(Math.abs(afterKey1002.y - before1002.y)).toBeLessThanOrEqual(1.5);

  // 3. Navigate away to read thread 1000 -> 1002 releases and smoothly animates DOWN from slot 0 to slot 3
  //    (relative to its thread sublayer, 1000 glides UP from slot 1 to slot 0 while ops-bot itself also
  //    releases below unread eng-lead!).
  const sublayerRelY = (tid: number) =>
    page.evaluate((id: number) => {
      const sub = document.querySelector('[data-testid="chat-threads-1"]')?.getBoundingClientRect();
      const row = document.querySelector(`[data-testid="chat-threads-1"] button[data-thread-id="${id}"]`)?.getBoundingClientRect();
      return (row?.top ?? 0) - (sub?.top ?? 0);
    }, tid);
  const start1002RelY = await sublayerRelY(1002);
  const start1000RelY = await sublayerRelY(1000);
  await sublayer.locator('button[data-thread-id="1000"]').click();
  await page.waitForTimeout(60);
  const mid1002RelY = await sublayerRelY(1002);
  const mid1000RelY = await sublayerRelY(1000);
  // Mid-flight: inside the thread list, 1002 is gliding downward from slot 0 and 1000 is gliding upward from slot 1.
  expect(mid1002RelY).toBeGreaterThan(start1002RelY + 2);
  expect(mid1000RelY).toBeLessThan(start1000RelY - 1);

  await page.waitForTimeout(340);
  expect(await threadOrder()).toEqual([1000, 1001, 1004, 1002]);
  const settledPill = await rectOf(pill);
  const settled1000 = await rectOf(sublayer.locator('button[data-thread-id="1000"]'));
  expect(Math.abs(settledPill.y - settled1000.y)).toBeLessThanOrEqual(1.5);

  // 4. Full thread-list side-panel page: unread thread stays stable while active, then animates smoothly on release.
  await page.evaluate(() => {
    const w = window as unknown as {
      lab: { api: { chats: Array<Record<string, unknown>>; emit(e: unknown): void } };
    };
    w.lab.api.chats = w.lab.api.chats.map((c) =>
      c.id === 1003 ? { ...c, unread: 2, updated_at: "2026-12-18T09:10:00Z" } : c,
    );
    w.lab.api.emit({ type: "resync" });
  });
  await page.waitForTimeout(340);
  await page.getByTestId("all-threads-1").click();
  const threadsPage = page.getByTestId("sidebar-threads-page");
  await expect(threadsPage).toBeVisible();
  await page.waitForTimeout(320);

  const pageOrder = () =>
    threadsPage
      .locator("button[data-sidebar-thread-item]")
      .evaluateAll((els) => els.slice(0, 5).map((e) => Number((e as HTMLElement).dataset.threadId)));
  expect(await pageOrder()).toEqual([1003, 1000, 1001, 1004, 1002]);

  // Select unread 1003 in full list -> unread dot clears immediately, stays at slot 0 while active
  const page1003 = threadsPage.locator('button[data-thread-id="1003"]');
  const page1003Before = await rectOf(page1003);
  await page1003.click();
  await expect(page1003).not.toHaveAttribute("data-unread");
  await page.waitForTimeout(320);
  expect(await pageOrder()).toEqual([1003, 1000, 1001, 1004, 1002]);
  expect(Math.abs((await rectOf(page1003)).y - page1003Before.y)).toBeLessThanOrEqual(1.5);

  // Click read 1000 in full list -> 1003 releases and smoothly glides down to index 4!
  await threadsPage.locator('button[data-thread-id="1000"]').click();
  await page.waitForTimeout(60);
  const midPage1003Y = (await rectOf(page1003)).y;
  expect(midPage1003Y).toBeGreaterThan(page1003Before.y + 2);
  await page.waitForTimeout(340);
  expect(await pageOrder()).toEqual([1000, 1001, 1004, 1002, 1003]);

  // Zero lingering running reorder animations after settle
  const lingering = await rail.locator("li[data-reorder-key]").evaluateAll((els) =>
    els.reduce((sum, el) => sum + el.getAnimations().length, 0),
  );
  expect(lingering).toBe(0);

  // 5. Reduced motion: release snaps immediately with zero WAAPI animations
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.evaluate(() => {
    const w = window as unknown as {
      lab: { api: { chats: Array<Record<string, unknown>>; emit(e: unknown): void } };
    };
    w.lab.api.chats = w.lab.api.chats.map((c) =>
      c.id === 1003 ? { ...c, unread: 1, updated_at: "2026-12-18T09:10:00Z" } : c,
    );
    w.lab.api.emit({ type: "resync" });
  });
  await page.waitForTimeout(30);
  expect(await pageOrder()).toEqual([1003, 1000, 1001, 1004, 1002]);
  await page1003.click();
  await expect(page1003).not.toHaveAttribute("data-unread");
  expect(await pageOrder()).toEqual([1003, 1000, 1001, 1004, 1002]);
  await threadsPage.locator('button[data-thread-id="1001"]').click();
  await page.waitForTimeout(30);
  expect(await pageOrder()).toEqual([1000, 1001, 1004, 1002, 1003]);
  const reducedAnims2 = await threadsPage.locator("li[data-reorder-key]").evaluateAll((els) =>
    els.reduce((sum, el) => sum + el.getAnimations().length, 0),
  );
  expect(reducedAnims2).toBe(0);
});

test("bot switch expand/collapse and selection pill run on the compositor: transform/opacity only, no layout bounce", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "dark" });
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/");
  await expect(page.getByTestId("chat-surface")).toBeVisible();
  await seedCrowdedWorkspace(page);
  // Give eng-lead (id 2) four read threads too, so a switch collapses one sublayer and expands another.
  await page.evaluate(() => {
    const w = window as unknown as { lab: { api: { chats: Array<Record<string, unknown>>; emit(e: unknown): void } } };
    const ops = w.lab.api.chats.find((c) => c.id === 1)!;
    const threads = [0, 1, 2, 3].map((i) => ({
      ...ops,
      id: 2000 + i,
      title: `Eng thread ${i + 1}`,
      kind: "thread",
      unread: 0,
      status: "idle",
      parent_chat_id: 2,
      root_message_id: 200,
      thread_summary: null,
      updated_at: `2026-12-18T0${8 - i}:00:00Z`,
      members: (ops.members as Array<Record<string, unknown>>).map((m) =>
        m.principal === "bot:ops-bot" ? { ...m, principal: "bot:eng-lead" } : m,
      ),
    }));
    w.lab.api.chats = [
      ...w.lab.api.chats.map((c) => (c.id === 2 ? { ...c, unread: 0, thread_summary: { total: 4, unread: 0, working: 0 } } : c)),
      ...threads,
    ];
    w.lab.api.emit({ type: "resync" });
  });
  await expect(page.getByTestId("hud")).toHaveAttribute("data-form", "full");
  const rail = page.getByTestId("chat-rail");
  await rail.locator('button[data-chat-id="1"]').click();
  await expect(page.getByTestId("chat-threads-collapse-1")).toHaveAttribute("data-expanded", "true");
  await page.waitForTimeout(450);

  for (const to of [2, 1, 2]) {
    const r = await page.evaluate(async (to: number) => {
      const railEl = document.querySelector('[data-testid="chat-rail"]')!;
      const btn = railEl.querySelector<HTMLButtonElement>(`li[data-reorder-key] button[data-chat-id="${to}"]`)!;
      const below = railEl.querySelector('li[data-reorder-key] button[data-chat-id="3"]')!;
      const pill = railEl.querySelector('[data-testid="sidebar-selection-pill"]')!;
      btn.click();
      await new Promise((done) => requestAnimationFrame(() => done(null)));
      // Every running rail animation: motion is WAAPI transform/opacity; CSS transitions are colour-only.
      const layoutProps = /^(height|width|top|left|bottom|right|grid-template-rows|margin|padding|inset|max-height|min-height)/;
      const bad: string[] = [];
      let motion = 0;
      for (const a of railEl.getAnimations({ subtree: true })) {
        if (a instanceof CSSTransition) {
          if (layoutProps.test(a.transitionProperty)) bad.push(`transition:${a.transitionProperty}`);
          continue;
        }
        const effect = a.effect as KeyframeEffect;
        for (const kf of effect.getKeyframes()) {
          for (const k of Object.keys(kf)) {
            if (["offset", "computedOffset", "easing", "composite"].includes(k)) continue;
            if (k !== "transform" && k !== "opacity") bad.push(`${(effect.target as Element)?.className}:${k}`);
          }
        }
        motion++;
      }
      const pillMoving = pill.getAnimations().some((a) => !(a instanceof CSSTransition) && a.playState === "running");
      // The row below both sublayers moves one way only (no lag bounce between collapse and expand).
      const tops: number[] = [];
      const t0 = performance.now();
      while (performance.now() - t0 < 420) {
        tops.push(below.getBoundingClientRect().top);
        await new Promise((done) => requestAnimationFrame(() => done(null)));
      }
      const steps = tops.slice(1).map((t, i) => t - tops[i]);
      const up = steps.some((d) => d < -0.5);
      const down = steps.some((d) => d > 0.5);
      return { bad, motion, pillMoving, bounce: up && down };
    }, to);
    expect(r.bad).toEqual([]);
    expect(r.motion).toBeGreaterThan(3);
    expect(r.pillMoving).toBe(true);
    expect(r.bounce).toBe(false);
    await page.waitForTimeout(120);
    const pillBox = await page.getByTestId("sidebar-selection-pill").boundingBox();
    const target = await rail.locator(`[data-selection-target="c:${to}"]`).boundingBox();
    expect(Math.abs(pillBox!.y - target!.y)).toBeLessThanOrEqual(1.5);
    await expect(page.getByTestId(`chat-threads-collapse-${to}`)).toHaveAttribute("data-expanded", "true");
  }
});

/** Per-frame visual left edge of the thread page and its viewport's scroll while `act` runs (task 4259). */
async function pageFrames(page: Page, act: () => Promise<void>, ms = 420) {
  await page.evaluate((dur) => {
    const w = window as unknown as { __frames: Array<{ t: number; x: number | null; scroll: number }> };
    w.__frames = [];
    const t0 = performance.now();
    const tick = () => {
      const el = document.querySelector('[data-testid="sidebar-threads-page"]');
      const nav = document.querySelector('[data-testid="chat-rail"]');
      const viewport = document.querySelector('[data-testid="sidebar-root-page"]')?.parentElement;
      w.__frames.push({
        t: performance.now() - t0,
        x: el && nav ? el.getBoundingClientRect().left - nav.getBoundingClientRect().left : null,
        scroll: viewport?.scrollLeft ?? 0,
      });
      if (performance.now() - t0 < dur) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }, ms);
  await act();
  await page.waitForTimeout(ms + 80);
  return page.evaluate(() => (window as unknown as { __frames: Array<{ t: number; x: number | null; scroll: number }> }).__frames);
}

test("thread page slides in and out from the right, reverses mid-flight, and is instant under reduced motion (task 4259)", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/");
  await expect(page.getByTestId("chat-surface")).toBeVisible();
  await seedCrowdedWorkspace(page);
  await expect(page.getByTestId("hud")).toHaveAttribute("data-form", "full");
  await page.waitForTimeout(320);
  const railW = (await page.getByTestId("chat-rail").boundingBox())!.width;
  const between = (x: number | null) => x !== null && x > 4 && x < railW - 4;
  const settledX = () =>
    page.evaluate(() => {
      const el = document.querySelector('[data-testid="sidebar-threads-page"]')!;
      return Math.round(el.getBoundingClientRect().left - document.querySelector('[data-testid="chat-rail"]')!.getBoundingClientRect().left);
    });

  // Open: the page starts off the right edge and glides in; focus lands on the
  // search box without scrolling the rail viewport (that skipped the slide).
  const open = await pageFrames(page, () => page.getByTestId("all-threads-1").click());
  expect(open.every((f) => f.scroll === 0)).toBe(true);
  const shown = open.filter((f) => f.x !== null);
  expect(shown[0].x).toBeGreaterThan(railW - 4);
  expect(shown.filter((f) => between(f.x)).length).toBeGreaterThanOrEqual(4);
  await expect.poll(settledX).toBe(0);
  await expect(page.getByTestId("sidebar-threads-search")).toBeFocused();

  // Back: glides out to the right, then unmounts.
  const close = await pageFrames(page, () => page.getByTestId("sidebar-threads-back").click());
  expect(close.filter((f) => between(f.x)).length).toBeGreaterThanOrEqual(4);
  await expect(page.getByTestId("sidebar-threads-page")).toHaveCount(0);
  await expect(page.getByTestId("all-threads-1")).toBeFocused();

  // Rapid toggle: Back mid-slide reverses from where the page is; reopening lands fully in.
  const rapid = await pageFrames(page, async () => {
    await page.getByTestId("all-threads-1").click();
    await page.waitForTimeout(90);
    // force: click while the page still moves (a plain click waits for it to settle).
    await page.getByTestId("sidebar-threads-back").click({ force: true });
  });
  // It turned back before arriving: never reached the left edge.
  expect(Math.min(...rapid.filter((f) => f.x !== null).map((f) => f.x!))).toBeGreaterThan(4);
  expect(rapid.every((f) => f.scroll === 0)).toBe(true);
  await expect(page.getByTestId("sidebar-threads-page")).toHaveCount(0);
  await page.getByTestId("all-threads-1").click();
  await expect.poll(settledX).toBe(0);
  await page.getByTestId("sidebar-threads-back").click();
  await expect(page.getByTestId("sidebar-threads-page")).toHaveCount(0);

  // Reduced motion: in and out at once, no frames in between.
  await page.emulateMedia({ reducedMotion: "reduce" });
  const instantOpen = await pageFrames(page, () => page.getByTestId("all-threads-1").click(), 200);
  expect(instantOpen.filter((f) => between(f.x))).toEqual([]);
  await expect(page.getByTestId("sidebar-threads-search")).toBeFocused();
  const instantClose = await pageFrames(page, () => page.getByTestId("sidebar-threads-back").click(), 200);
  expect(instantClose.filter((f) => between(f.x))).toEqual([]);
  await expect(page.getByTestId("sidebar-threads-page")).toHaveCount(0);
});
