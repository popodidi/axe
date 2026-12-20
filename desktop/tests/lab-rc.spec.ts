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

/** Parses the first rgb/rgba color from a computed CSS box-shadow string. */
function parseFirstRgb(boxShadow: string): [number, number, number] | null {
  const m = boxShadow.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

for (const scheme of ["dark", "light"] as const) {
  test(`RC inner rounded surface frames distinguish Watching, Driving, Paused, and Idle across modes without intercepting input (${scheme})`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: scheme });
    await page.setViewportSize({ width: 1280, height: 860 });
    await page.goto("/");
    await page.getByTestId("hud-card").waitFor();

    const inspectSurfaceFrames = () =>
      page.evaluate(() => {
        const frames = [...document.querySelectorAll<HTMLElement>("[data-rc-frame]")].map((el) => {
          const cs = getComputedStyle(el);
          const r = el.getBoundingClientRect();
          const parent = el.parentElement;
          const pr = parent?.getBoundingClientRect();
          const pcs = parent ? getComputedStyle(parent) : null;
          return {
            surface: el.getAttribute("data-rc-frame"),
            primary: el.getAttribute("data-testid") === "rc-drive-frame",
            state: el.getAttribute("data-state"),
            opacity: parseFloat(cs.opacity),
            boxShadow: cs.boxShadow,
            borderRadius: cs.borderRadius,
            parentBorderRadius: pcs?.borderRadius ?? "",
            pointerEvents: cs.pointerEvents,
            animationName: cs.animationName,
            rect: { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) },
            parentRect: pr
              ? { x: Math.round(pr.x), y: Math.round(pr.y), width: Math.round(pr.width), height: Math.round(pr.height) }
              : null,
          };
        });
        return {
          frames,
          scrollOverflow: document.documentElement.scrollWidth > window.innerWidth,
        };
      });

    // Side chat + Canvas mode: frames both inner rounded workspace (12px) and side chat (16px), not the outer window/title bar.
    await setCompanion(page, { form: "side", side: "right", width: 420 });
    const frame = page.getByTestId("rc-drive-frame");

    // Idle: hidden, click-through, zero overflow.
    await setDrive(page, EMPTY_RC_DRIVE);
    await expect(frame).toHaveAttribute("data-state", "idle");
    await settled(page);
    const idle = await inspectSurfaceFrames();
    expect(idle.scrollOverflow).toBe(false);
    expect(idle.frames.map((f) => f.surface)).toEqual(["workspace", "companion"]);
    for (const f of idle.frames) {
      expect(f.state).toBe("idle");
      expect(f.opacity).toBe(0);
      expect(f.pointerEvents).toBe("none");
      expect(f.rect.y).toBeGreaterThanOrEqual(40);
    }

    // Watching: visible steady blue border + inner glow hugging workspace & side chat, click-through, Stop works.
    await setDrive(page, WATCHING_STATE);
    await expect(frame).toHaveAttribute("data-state", "watching");
    await settled(page);
    const watching = await inspectSurfaceFrames();
    expect(watching.scrollOverflow).toBe(false);
    const wsWatch = watching.frames.find((f) => f.surface === "workspace")!;
    const sideWatch = watching.frames.find((f) => f.surface === "companion")!;
    expect(wsWatch.primary).toBe(true);
    expect(wsWatch.opacity).toBe(1);
    expect(wsWatch.pointerEvents).toBe("none");
    expect(wsWatch.animationName).toBe("none");
    expect(wsWatch.borderRadius).toBe("12px");
    expect(wsWatch.rect).toEqual(wsWatch.parentRect);
    expect(wsWatch.rect.y).toBe(40);
    expect(sideWatch.opacity).toBe(1);
    expect(sideWatch.pointerEvents).toBe("none");
    expect(sideWatch.animationName).toBe("none");
    expect(sideWatch.borderRadius).toBe("16px");
    expect(Math.abs(sideWatch.rect.x - sideWatch.parentRect!.x)).toBeLessThanOrEqual(1);
    expect(Math.abs(sideWatch.rect.y - sideWatch.parentRect!.y)).toBeLessThanOrEqual(1);

    // Clearly visible blue hue (not muted gray) in both light and dark themes.
    const watchRgb = parseFirstRgb(wsWatch.boxShadow);
    expect(watchRgb).not.toBeNull();
    expect(watchRgb![2] - watchRgb![0]).toBeGreaterThan(100);

    // Stop button and title-bar drag region remain unobstructed.
    const watchRegions = await page.evaluate(() => ({
      bar: getComputedStyle(document.querySelector('[data-testid="title-bar"]')!).getPropertyValue("-webkit-app-region"),
      pill: getComputedStyle(document.querySelector('[data-testid="rc-drive-pill"]')!).getPropertyValue("-webkit-app-region"),
      hitCenter: document.elementFromPoint(400, 430)?.getAttribute("data-rc-frame") === null,
    }));
    expect(watchRegions).toEqual({ bar: "drag", pill: "no-drag", hitCenter: true });
    await page.getByTestId("rc-stop").click();
    const methods = await page.evaluate(() => (window as unknown as LabWindow).lab.api.calls.map((c) => c.method));
    expect(methods).toContain("rcTakeOver");

    // Driving: sharper solid blue ring, distinct box-shadow from Watching.
    await setDrive(page, DRIVING_STATE);
    await expect(frame).toHaveAttribute("data-state", "driving");
    await settled(page);
    const driving = await inspectSurfaceFrames();
    const wsDrive = driving.frames.find((f) => f.surface === "workspace")!;
    expect(wsDrive.state).toBe("driving");
    expect(wsDrive.opacity).toBe(1);
    expect(wsDrive.boxShadow).not.toBe(wsWatch.boxShadow);
    expect(driving.scrollOverflow).toBe(false);
    const driveRgb = parseFirstRgb(wsDrive.boxShadow);
    expect(driveRgb).not.toBeNull();
    expect(driveRgb![2] - driveRgb![0]).toBeGreaterThan(100);

    // Paused: dimmed driving ring.
    await setDrive(page, PAUSED_STATE);
    await expect(frame).toHaveAttribute("data-state", "paused");
    await settled(page);
    const paused = await inspectSurfaceFrames();
    const wsPaused = paused.frames.find((f) => f.surface === "workspace")!;
    expect(wsPaused.state).toBe("paused");
    expect(wsPaused.opacity).toBeCloseTo(0.35, 2);
    expect(wsPaused.boxShadow).toBe(wsDrive.boxShadow);

    // Full-area chat mode: frames inner rounded chat surface beside the left chat rail (not the rail or title bar).
    await setDrive(page, WATCHING_STATE);
    await setCompanion(page, { form: "full" });
    await expect(page.getByTestId("rc-drive-frame")).toHaveAttribute("data-rc-frame", "chat-primary");
    const full = await inspectSurfaceFrames();
    const chatPrimary = full.frames.find((f) => f.surface === "chat-primary")!;
    expect(chatPrimary.primary).toBe(true);
    expect(chatPrimary.opacity).toBe(1);
    expect(chatPrimary.borderRadius).toBe("16px");
    expect(chatPrimary.rect.x).toBeGreaterThan(200);
    expect(chatPrimary.rect.y).toBeGreaterThanOrEqual(40);
    expect(full.scrollOverflow).toBe(false);

    // Hidden chat (canvas-only) mode: frames only the rounded canvas workspace surface.
    await setCompanion(page, { form: "hidden" });
    await expect(page.getByTestId("rc-drive-frame")).toHaveAttribute("data-rc-frame", "workspace");
    const hidden = await inspectSurfaceFrames();
    expect(hidden.frames.map((f) => f.surface)).toEqual(["workspace"]);
    expect(hidden.frames[0].rect).toEqual({ x: 8, y: 40, width: 1264, height: 812 });
    expect(hidden.frames[0].borderRadius).toBe("12px");

    // Cleanup back to Idle leaves no stale frame.
    await setDrive(page, EMPTY_RC_DRIVE);
    await expect(page.getByTestId("rc-drive-frame")).toHaveAttribute("data-state", "idle");
    await settled(page);
    const afterEnd = await inspectSurfaceFrames();
    expect(afterEnd.frames[0].state).toBe("idle");
    expect(afterEnd.frames[0].opacity).toBe(0);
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
