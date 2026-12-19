/**
 * Remote-control top indicators in real Chromium: `RcDrivePill` in the chrome
 * strip and `RcAttributionBar` below it track the entire Desktop app window
 * rather than the remaining workspace width across companion modes, left/right
 * dock sides, docked widths, dark/light themes, and narrow windows, while
 * preserving native dragging and button interaction.
 */
import { expect, test, type Locator, type Page } from "@playwright/test";
import { EMPTY_RC_DRIVE, type RcDriveView } from "../src/shared/rc";

type LabWindow = {
  lab: {
    api: {
      setRcDrive: (v: RcDriveView) => void;
      calls: { method: string; args: unknown[] }[];
    };
    hud: {
      setState: (s: Partial<{ form: "hidden" | "full" | "side"; side: "left" | "right"; width: number }>) => void;
    };
  };
};

const rect = async (l: Locator) => (await l.boundingBox())!;
const mid = (r: { x: number; width: number }) => r.x + r.width / 2;
const settled = (page: Page) => page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished.catch(() => null))));

const DRIVING_STATE: RcDriveView = {
  ...EMPTY_RC_DRIVE,
  driver: { run: 7, bot: "cos", state: "driving", reason: "", since: "2026-12-18T00:00:00Z", changes: 1 },
  lastChange: {
    id: 11,
    actor: "cos",
    isOwner: false,
    summary: "docked the companion at 480 px",
    paths: ["companion.form", "companion.width"],
    at: "2026-12-18T00:00:01Z",
    canUndo: true,
    target: "companion",
  },
};

async function setDrive(page: Page, drive: RcDriveView) {
  await page.evaluate((v) => (window as unknown as LabWindow).lab.api.setRcDrive(v), drive);
  await settled(page);
}

async function setCompanion(page: Page, next: { form: "hidden" | "full" | "side"; side?: "left" | "right"; width?: number }) {
  await page.evaluate((s) => (window as unknown as LabWindow).lab.hud.setState(s), next);
  await settled(page);
}

/** Pill sits inside the title bar, between start and end groups, without wrapping or clipping. */
async function assertPillInTitleBar(page: Page, pill: Locator) {
  const b = await rect(pill);
  const strip = await rect(page.getByTestId("title-bar"));
  const search = await rect(page.getByTestId("chrome-search"));
  const profile = await rect(page.getByRole("button", { name: /^Profile:/ }));
  expect(b.y).toBeGreaterThanOrEqual(strip.y);
  expect(b.y + b.height).toBeLessThanOrEqual(strip.y + strip.height);
  expect(Math.abs(b.y + b.height / 2 - (strip.y + strip.height / 2))).toBeLessThanOrEqual(1);
  expect(b.x).toBeGreaterThanOrEqual(search.x + search.width + 1);
  expect(b.x + b.width).toBeLessThanOrEqual(profile.x - 1);
  const wrapped = await pill.evaluate((el) => [...el.querySelectorAll("span, button, kbd")].filter((e) => e.getClientRects().length > 1).length);
  expect(wrapped).toBe(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  return b;
}

test("RC pill and attribution bar stay centered on the app window across left/right dock sides and widths", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");
  await page.getByTestId("hud-card").waitFor();
  await setDrive(page, DRIVING_STATE);

  const pill = page.getByTestId("rc-drive-pill");
  const attr = page.getByTestId("rc-attribution");
  await expect(pill).toBeVisible();
  await expect(attr).toBeVisible();

  for (const side of ["right", "left"] as const) {
    for (const width of [320, 480, 560]) {
      await setCompanion(page, { form: "side", side, width });
      const ws = await rect(page.getByTestId("workspace"));
      const pillBox = await assertPillInTitleBar(page, pill);
      const attrBox = await rect(attr);

      // Both indicators track the full window center (720 px), not the shifted workspace center.
      expect(Math.abs(mid(pillBox) - 720)).toBeLessThanOrEqual(1);
      expect(Math.abs(mid(attrBox) - 720)).toBeLessThanOrEqual(1);
      expect(Math.abs(mid(pillBox) - mid(ws))).toBeGreaterThan(150);
      expect(Math.abs(mid(attrBox) - mid(ws))).toBeGreaterThan(150);

      // Both remain topmost at their center points (not obscured by the companion).
      const pillTop = await page.evaluate(
        ([x, y]) => document.elementFromPoint(x, y)?.closest('[data-testid="rc-drive-pill"]') !== null,
        [mid(pillBox), pillBox.y + pillBox.height / 2],
      );
      const attrTop = await page.evaluate(
        ([x, y]) => document.elementFromPoint(x, y)?.closest('[data-testid="rc-attribution"]') !== null,
        [mid(attrBox), attrBox.y + attrBox.height / 2],
      );
      expect(pillTop).toBe(true);
      expect(attrTop).toBe(true);
    }
  }
});

for (const scheme of ["dark", "light"] as const) {
  test(`RC indicators stay centered and topmost in full, side and pill modes (${scheme})`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: scheme });
    await page.setViewportSize({ width: 1280, height: 860 });
    await page.goto("/");
    await page.getByTestId("hud-card").waitFor();
    await setDrive(page, DRIVING_STATE);

    const pill = page.getByTestId("rc-drive-pill");
    const attr = page.getByTestId("rc-attribution");

    for (const form of ["full", "side", "hidden"] as const) {
      await setCompanion(page, { form, side: "right", width: 420 });
      const pillBox = await assertPillInTitleBar(page, pill);
      const attrBox = await rect(attr);
      expect(Math.abs(mid(pillBox) - 640)).toBeLessThanOrEqual(1);
      expect(Math.abs(mid(attrBox) - 640)).toBeLessThanOrEqual(1);

      const attrTop = await page.evaluate(
        ([x, y]) => document.elementFromPoint(x, y)?.closest('[data-testid="rc-attribution"]') !== null,
        [mid(attrBox), attrBox.y + attrBox.height / 2],
      );
      expect(attrTop).toBe(true);
    }
  });
}

for (const width of [560, 640]) {
  test(`narrow window (${width} px): RC pill avoids window controls and keeps actions unclipped`, async ({ page }) => {
    await page.setViewportSize({ width, height: 820 });
    await page.goto("/");
    await page.getByTestId("hud-card").waitFor();

    const states: { name: string; drive: RcDriveView; buttons: string[] }[] = [
      { name: "driving", drive: DRIVING_STATE, buttons: ["rc-take-over"] },
      {
        name: "paused",
        drive: {
          ...DRIVING_STATE,
          driver: { ...DRIVING_STATE.driver!, state: "paused" },
        },
        buttons: ["rc-resume", "rc-take-over"],
      },
      {
        name: "watching",
        drive: {
          ...EMPTY_RC_DRIVE,
          watcher: { run: 7, bot: "cos", state: "watching", reason: "", since: "2026-12-18T00:00:00Z", changes: 0 },
        },
        buttons: ["rc-stop"],
      },
      {
        name: "taken_over",
        drive: {
          ...EMPTY_RC_DRIVE,
          takenOver: { bot: "cos", run: 7, changes: 2, canUndoAll: true, until: Date.now() + 10_000 },
        },
        buttons: ["rc-undo-all"],
      },
    ];

    for (const s of states) {
      await setDrive(page, s.drive);
      const pill = page.getByTestId("rc-drive-pill");
      await expect(pill).toBeVisible();
      const pillBox = await assertPillInTitleBar(page, pill);
      for (const btnId of s.buttons) {
        const btn = await rect(page.getByTestId(btnId));
        expect(btn.x, `${s.name} ${btnId} left`).toBeGreaterThanOrEqual(pillBox.x);
        expect(btn.x + btn.width, `${s.name} ${btnId} right`).toBeLessThanOrEqual(pillBox.x + pillBox.width + 1);
      }
    }
  });
}

test("RC pill preserves title-bar drag region and Take over / Undo interactions", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 860 });
  await page.goto("/");
  await page.getByTestId("hud-card").waitFor();
  await setDrive(page, DRIVING_STATE);

  const regions = await page.evaluate(() => ({
    bar: getComputedStyle(document.querySelector('[data-testid="title-bar"]')!).getPropertyValue("-webkit-app-region"),
    pill: getComputedStyle(document.querySelector('[data-testid="rc-drive-pill"]')!).getPropertyValue("-webkit-app-region"),
  }));
  expect(regions).toEqual({ bar: "drag", pill: "no-drag" });

  await page.getByTestId("rc-take-over").click();
  await page.getByTestId("rc-undo-one").click();
  const methods = await page.evaluate(() => (window as unknown as LabWindow).lab.api.calls.map((c) => c.method));
  expect(methods).toContain("rcTakeOver");
  expect(methods).toContain("rcUndo");
});

const WATCHING_STATE: RcDriveView = {
  ...EMPTY_RC_DRIVE,
  watcher: { run: 9, bot: "cos", state: "watching", reason: "", since: "2026-12-19T00:00:00Z", changes: 0 },
};

const PAUSED_STATE: RcDriveView = {
  ...DRIVING_STATE,
  driver: { ...DRIVING_STATE.driver!, state: "paused" },
};

for (const scheme of ["dark", "light"] as const) {
  test(`RC whole-window frame distinguishes Watching, Driving, Paused, and Idle without intercepting input (${scheme})`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: scheme });
    await page.setViewportSize({ width: 1280, height: 860 });
    await page.goto("/");
    await page.getByTestId("hud-card").waitFor();

    const frame = page.getByTestId("rc-drive-frame");
    const inspectFrame = () =>
      frame.evaluate((el) => {
        const cs = getComputedStyle(el);
        const r = el.getBoundingClientRect();
        return {
          state: el.getAttribute("data-state"),
          opacity: parseFloat(cs.opacity),
          boxShadow: cs.boxShadow,
          borderRadius: cs.borderRadius,
          pointerEvents: cs.pointerEvents,
          animationName: cs.animationName,
          rect: { x: r.x, y: r.y, width: r.width, height: r.height },
          scrollOverflow: document.documentElement.scrollWidth > window.innerWidth,
        };
      });

    // Idle: hidden, full-window, click-through.
    await setDrive(page, EMPTY_RC_DRIVE);
    await expect(frame).toHaveAttribute("data-state", "idle");
    await settled(page);
    const idle = await inspectFrame();
    expect(idle.state).toBe("idle");
    expect(idle.opacity).toBe(0);
    expect(idle.pointerEvents).toBe("none");
    expect(idle.rect).toEqual({ x: 0, y: 0, width: 1280, height: 860 });
    expect(idle.borderRadius).toBe("12px");
    expect(idle.scrollOverflow).toBe(false);

    // Watching: visible steady whole-window border + subtle glow, click-through, Stop button works.
    await setDrive(page, WATCHING_STATE);
    await expect(frame).toHaveAttribute("data-state", "watching");
    await settled(page);
    const watching = await inspectFrame();
    expect(watching.state).toBe("watching");
    expect(watching.opacity).toBe(1);
    expect(watching.pointerEvents).toBe("none");
    expect(watching.animationName).toBe("none");
    expect(watching.rect).toEqual({ x: 0, y: 0, width: 1280, height: 860 });
    expect(watching.borderRadius).toBe("12px");
    expect(watching.scrollOverflow).toBe(false);
    // Stop button and title-bar drag region remain unobstructed.
    const watchRegions = await page.evaluate(() => ({
      bar: getComputedStyle(document.querySelector('[data-testid="title-bar"]')!).getPropertyValue("-webkit-app-region"),
      pill: getComputedStyle(document.querySelector('[data-testid="rc-drive-pill"]')!).getPropertyValue("-webkit-app-region"),
      hitCenter: document.elementFromPoint(640, 430)?.getAttribute("data-testid") !== "rc-drive-frame",
    }));
    expect(watchRegions).toEqual({ bar: "drag", pill: "no-drag", hitCenter: true });
    await page.getByTestId("rc-stop").click();
    const methods = await page.evaluate(() => (window as unknown as LabWindow).lab.api.calls.map((c) => c.method));
    expect(methods).toContain("rcTakeOver");

    // Driving: crisp inset ring, distinct box-shadow from Watching.
    await setDrive(page, DRIVING_STATE);
    await expect(frame).toHaveAttribute("data-state", "driving");
    await settled(page);
    const driving = await inspectFrame();
    expect(driving.state).toBe("driving");
    expect(driving.opacity).toBe(1);
    expect(driving.boxShadow).not.toBe(watching.boxShadow);
    expect(driving.scrollOverflow).toBe(false);

    // Paused: dimmed driving ring.
    await setDrive(page, PAUSED_STATE);
    await expect(frame).toHaveAttribute("data-state", "paused");
    await settled(page);
    const paused = await inspectFrame();
    expect(paused.state).toBe("paused");
    expect(paused.opacity).toBeCloseTo(0.35, 2);
    expect(paused.boxShadow).toBe(driving.boxShadow);

    // Cleanup back to Idle leaves no stale frame.
    await setDrive(page, EMPTY_RC_DRIVE);
    await expect(frame).toHaveAttribute("data-state", "idle");
    await settled(page);
    const afterEnd = await inspectFrame();
    expect(afterEnd.state).toBe("idle");
    expect(afterEnd.opacity).toBe(0);
  });
}

test("RC frame respects prefers-reduced-motion: reduce with immediate steady state", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.setViewportSize({ width: 560, height: 820 });
  await page.goto("/");
  await page.getByTestId("hud-card").waitFor();

  await setDrive(page, WATCHING_STATE);
  const frameStyle = await page.getByTestId("rc-drive-frame").evaluate((el) => {
    const cs = getComputedStyle(el);
    return {
      state: el.getAttribute("data-state"),
      opacity: parseFloat(cs.opacity),
      transitionProperty: cs.transitionProperty,
      transitionDuration: cs.transitionDuration,
      animationName: cs.animationName,
    };
  });
  expect(frameStyle).toEqual({
    state: "watching",
    opacity: 1,
    transitionProperty: "none",
    transitionDuration: "0s",
    animationName: "none",
  });
});
