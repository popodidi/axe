/**
 * Remote control's status line in real Chromium: `RcDrivePill` in the chrome
 * strip, with the last change and its Undo, is centred on the whole window
 * (not the remaining canvas) in every chat form, side, width and theme, covers
 * no title or control down to 560 x 480, and leaves the strip draggable.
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
    summary: "opened the chat at the side; made the chat 480 px wide",
    paths: ["companion.form", "companion.width"],
    at: "2026-12-18T00:00:01Z",
    canUndo: true,
    target: "companion",
  },
};

const WATCHING_STATE: RcDriveView = {
  ...EMPTY_RC_DRIVE,
  watcher: { run: 9, bot: "cos", state: "watching", reason: "", since: "2026-12-19T00:00:00Z", changes: 0 },
  looking: true,
};

const PAUSED_STATE: RcDriveView = {
  ...DRIVING_STATE,
  driver: { ...DRIVING_STATE.driver!, state: "paused" },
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

/** The change's own words for a line nobody drives for. */
const TOLD: Record<string, RcDriveView> = {
  "the owner's CLI": { ...EMPTY_RC_DRIVE, lastChange: { ...DRIVING_STATE.lastChange!, actor: "owner", isOwner: true } },
  "allowed once": { ...EMPTY_RC_DRIVE, lastChange: { ...DRIVING_STATE.lastChange!, oneShot: true } },
};

for (const scheme of ["dark", "light"] as const) {
  test(`the status line covers no title or control in any layout (${scheme})`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: scheme });
    await page.goto("/");
    await page.getByTestId("hud-card").waitFor();
    const line = page.locator("[data-rc-chrome]");
    for (const [width, height] of [[1440, 900], [1280, 860], [760, 600], [560, 480]] as const) {
      await page.setViewportSize({ width, height });
      for (const [form, side] of [["side", "right"], ["side", "left"], ["full", "right"], ["hidden", "right"]] as const) {
        await setCompanion(page, { form, side, width: 420 });
        for (const [name, drive] of Object.entries({ driving: DRIVING_STATE, paused: PAUSED_STATE, ...TOLD })) {
          const at = `${form} ${side} ${width} ${name}`;
          await setDrive(page, drive);
          await expect(line, at).toHaveCount(1);
          const box = await assertPillInTitleBar(page, line);
          // On the window's centre when it fits there; a narrow strip gives the words the room instead.
          if (width >= 1280) expect(Math.abs(mid(box) - width / 2), at).toBeLessThanOrEqual(2);
          // Nothing of it is outside the strip, and it is the topmost thing where it is drawn.
          // The narrowest strip has no room for the words beside "Paused": the tooltip keeps them.
          const change = page.getByTestId("rc-attribution");
          const words = width > 680 || name !== "paused";
          await expect(change, at).toBeVisible({ visible: words });
          if (words) expect((await rect(change)).width, at).toBeGreaterThan(50);
          await expect(line, at).toHaveAttribute("title", /opened the chat at the side; made the chat 480 px wide/);
          for (const l of [...(words ? [change] : []), page.getByTestId("rc-undo-one")]) {
            const r = await rect(l);
            expect(await page.evaluate(([x, y]) => !!document.elementFromPoint(x, y)?.closest("[data-rc-chrome]"), [mid(r), r.y + r.height / 2]), at).toBe(true);
          }
        }
      }
    }
  });
}

test("the buttons stay in place while a bot goes from step to step", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 860 });
  await page.goto("/");
  await page.getByTestId("hud-card").waitFor();
  const at: number[] = [];
  for (const [n, summary] of ["moved the chat to the left", "opened Pulse", "opened the chat at the side; made the chat 420 px wide"].entries()) {
    await setDrive(page, { ...DRIVING_STATE, lastChange: { ...DRIVING_STATE.lastChange!, id: 20 + n, summary, step: { n: n + 1, of: 3 } } });
    at.push((await rect(page.getByTestId("rc-undo-one"))).x, (await rect(page.getByTestId("rc-take-over"))).x);
  }
  expect(at.slice(2)).toEqual([...at.slice(0, 2), ...at.slice(0, 2)]);
});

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
        // Resume leaves the narrowest strip: control resumes by itself.
        buttons: ["rc-take-over"],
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

/** The ring as drawn, and whether anything else in the window has a blue line like it. */
const readRing = (page: Page) =>
  page.evaluate(() => {
    const el = document.querySelector<HTMLElement>('[data-testid="rc-drive-frame"]')!;
    const cs = getComputedStyle(el);
    const r = el.getBoundingClientRect();
    const accent = getComputedStyle(document.documentElement).getPropertyValue("--rc-accent").trim();
    const probe = document.body.appendChild(document.createElement("i"));
    probe.style.color = accent;
    const color = getComputedStyle(probe).color;
    probe.remove();
    const others = [...document.querySelectorAll<HTMLElement>("body *")].filter(
      (e) => e !== el && !e.closest("[data-rc-chrome]") && getComputedStyle(e).boxShadow.includes(`${color} 0px 0px 0px`),
    );
    return {
      state: el.dataset.state,
      opacity: Number(cs.opacity),
      blue: cs.boxShadow.startsWith(color),
      width: Number(/0px 0px 0px (\d+(?:\.\d+)?)px inset/.exec(cs.boxShadow)?.[1]),
      gap: [r.left, r.top, innerWidth - r.right, innerHeight - r.bottom],
      pointerEvents: cs.pointerEvents,
      others: others.map((e) => e.dataset.testid ?? e.className),
      overflow: document.documentElement.scrollWidth > innerWidth,
    };
  });

for (const scheme of ["dark", "light"] as const) {
  test(`one ring on the window's edge in every layout, and none at rest (${scheme})`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: scheme });
    await page.setViewportSize({ width: 1280, height: 860 });
    await page.goto("/");
    await page.getByTestId("hud-card").waitFor();

    const EDGE = { blue: true, gap: [2, 2, 2, 2], pointerEvents: "none", others: [], overflow: false };
    for (const [width, height] of [[1280, 860], [560, 480]] as const) {
      await page.setViewportSize({ width, height });
      for (const form of ["side", "full", "hidden"] as const) {
        await setCompanion(page, { form, side: "right", width: 420 });
        await setDrive(page, WATCHING_STATE);
        expect(await readRing(page), `${form} ${width}`).toEqual({ ...EDGE, state: "watching", opacity: 0.75, width: 2 });
        await setDrive(page, DRIVING_STATE);
        await expect(page.locator("[data-rc-flash], [data-rc-touched], [data-flash]")).toHaveCount(0);
        await settled(page);
        expect(await readRing(page), `${form} ${width}`).toEqual({ ...EDGE, state: "driving", opacity: 1, width: 3 });
        if (width < 1280) continue;
        await setDrive(page, PAUSED_STATE);
        expect(await readRing(page), `${form} ${width}`).toEqual({ ...EDGE, state: "paused", opacity: 0.45, width: 2 });
        await setDrive(page, { ...WATCHING_STATE, looking: false });
        await expect(page.getByTestId("rc-drive-pill")).toBeVisible();
        expect(await readRing(page), `${form} ${width}`).toMatchObject({ state: "resting", opacity: 0 });
        await setDrive(page, EMPTY_RC_DRIVE);
        expect(await readRing(page), `${form} ${width}`).toMatchObject({ state: "idle", opacity: 0 });
      }
    }
  });
}

test("the ring lies in the frame outside the panels, and over an open dialog", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 860 });
  await page.goto("/");
  await page.getByTestId("hud-card").waitFor();
  await setDrive(page, DRIVING_STATE);
  await setCompanion(page, { form: "side", side: "right", width: 420 });
  // 2 px off the edge, at most 5 px wide: inside the 8 px frame, so on no panel or web page.
  for (const id of ["workspace", "companion"]) {
    const r = await rect(page.getByTestId(id));
    expect(Math.min(r.x, r.y, 1280 - r.x - r.width, 860 - r.y - r.height), id).toBeGreaterThanOrEqual(7);
  }

  // Over ⌘K (in the shell) and a dialog (in the body, with a scrim).
  const search = async () => {
    await page.keyboard.press("ControlOrMeta+k");
    await page.getByTestId("cmdk-panel").waitFor();
  };
  const settings = async () => {
    await page.getByRole("button", { name: /^Profile: / }).click();
    await page.getByRole("menuitem", { name: "Settings" }).click();
    await page.getByRole("dialog", { name: "Settings" }).waitFor();
  };
  for (const open of [search, settings]) {
    await open();
    await settled(page);
    // The ring takes no clicks, so ask for the topmost of all with it made clickable.
    const top = await page.evaluate(() => {
      const ring = document.querySelector<HTMLElement>('[data-testid="rc-drive-frame"]')!;
      ring.style.pointerEvents = "auto";
      const hit = document.elementFromPoint(640, 856) === ring;
      ring.style.pointerEvents = "";
      return hit;
    });
    expect(top, open.name).toBe(true);
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
  }
});

test("the pill's text is not cut off, below the line or at the end", async ({ page }) => {
  await page.goto("/");
  await page.getByTestId("hud-card").waitFor();
  // A long profile name gives way: the pill stays centred beside it.
  await page.evaluate(() => {
    const api = (window as unknown as { lab: { api: { profiles: { profiles: { name: string }[] }; setProfiles: (p: unknown) => void } } }).lab.api;
    api.setProfiles({ profiles: api.profiles.profiles.map((p) => ({ ...p, name: "Production environment" })) });
  });
  for (const width of [560, 640, 1280]) {
    await page.setViewportSize({ width, height: 820 });
    for (const drive of [WATCHING_STATE, DRIVING_STATE, PAUSED_STATE]) {
      await setDrive(page, drive);
      const pill = page.getByTestId("rc-drive-pill");
      const text = await pill.locator("span").nth(1).evaluate((el) => {
        const style = getComputedStyle(el);
        const ctx = document.createElement("canvas").getContext("2d")!;
        ctx.font = style.font;
        const m = ctx.measureText("g");
        return {
          wide: el.scrollWidth - el.clientWidth,
          // Font box: what the line must hold for "g" and "p" to show whole.
          room: el.clientHeight - (m.actualBoundingBoxDescent + ctx.measureText("W").actualBoundingBoxAscent),
          line: parseFloat(style.lineHeight) - parseFloat(style.fontSize),
        };
      });
      expect(text.wide, `${width} ${drive.driver?.state ?? "watching"}`).toBeLessThanOrEqual(0);
      expect(text.room).toBeGreaterThan(0);
      expect(text.line).toBeGreaterThan(0);
      if (!drive.lastChange || width >= 1280) expect(Math.abs(mid(await rect(pill)) - width / 2)).toBeLessThanOrEqual(2);
    }
  }
});

test("a pane a bot changed shows it while it is the focused one", async ({ page }) => {
  await page.goto("/");
  await page.getByTestId("hud-card").waitFor();
  const shadow = await page.evaluate(() => {
    const pane = [...document.styleSheets].flatMap((s) => [...s.cssRules]).find((r) => r instanceof CSSStyleRule && /\[data-rc-touched\]/.test(r.selectorText)) as CSSStyleRule;
    const el = document.body.appendChild(document.createElement("div"));
    el.className = /\.([\w-]+)\[data-rc-touched\]/.exec(pane.selectorText)![1];
    el.dataset.focused = "";
    const focused = getComputedStyle(el).boxShadow;
    el.dataset.rcTouched = "";
    el.style.transition = "none";
    const touched = getComputedStyle(el).boxShadow;
    el.remove();
    return { focused, touched };
  });
  expect(shadow.touched).not.toBe(shadow.focused);
});

test("the ring appears and goes without a fade under reduced motion", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.setViewportSize({ width: 560, height: 820 });
  await page.goto("/");
  await page.getByTestId("hud-card").waitFor();
  for (const [looking, opacity] of [[true, "0.75"], [false, "0"]] as const) {
    await page.evaluate((v) => (window as unknown as LabWindow).lab.api.setRcDrive(v), { ...WATCHING_STATE, looking });
    await expect(page.getByTestId("rc-drive-frame")).toHaveCSS("opacity", opacity);
    await expect(page.getByTestId("rc-drive-frame")).toHaveCSS("transition-property", "none");
  }
});
