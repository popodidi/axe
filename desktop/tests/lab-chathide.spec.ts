/**
 * Hiding the chat from Full (⌘B) glides the whole Full surface out, the
 * mirror of showing it (task 4259): the chat list and the conversation stay
 * laid out as Full while the surface moves off the edge, the face stays
 * opaque through the first part of the glide and fades over the last part.
 * Rapid ⌘B and ⌘⇧B mid-glide reverse from where it is; drafts and selection
 * survive; reduced motion hides at once.
 */
import { expect, test, type Page } from "@playwright/test";

type Lab = { lab: { hud: { getState(): { setForm(f: "hidden" | "side" | "full"): void; chatId: number | null; form: string } } } };
type Frame = { t: number; x: number; op: number; rail: boolean };

const settled = (page: Page) => page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished.catch(() => null))));

/** The chat face's visual left edge and opacity, and whether the chat list is laid out, each frame while `act` runs. */
async function frames(page: Page, act: () => Promise<void>, ms = 420): Promise<Frame[]> {
  await page.evaluate((dur) => {
    const w = window as unknown as { __frames: Frame[] };
    w.__frames = [];
    const t0 = performance.now();
    const tick = () => {
      const card = document.querySelector<HTMLElement>('[data-testid="hud-card"]')!;
      w.__frames.push({
        t: performance.now() - t0,
        x: card.getBoundingClientRect().left,
        op: Number(getComputedStyle(card).opacity),
        rail: !!document.querySelector('[data-testid="chat-rail"]'),
      });
      if (performance.now() - t0 < dur) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }, ms);
  await act();
  await page.waitForTimeout(ms + 80);
  return page.evaluate(() => (window as unknown as { __frames: Frame[] }).__frames);
}

/** Frames where the face is clearly visible while away from its resting place. */
const visibleInMotion = (fs: Frame[], rest: number) => fs.filter((f) => f.op > 0.5 && Math.abs(f.x - rest) > 16 && f.x < 1440 - 16);

const GLIDE = 275;
/**
 * Toggles chat and samples the face (left edge, opacity) at fixed points of
 * the glide: every animation and transition is paused and seeked, so the
 * samples do not depend on how many frames headless Chromium paints.
 */
async function seekGlide(page: Page, at: number[]) {
  await page.keyboard.press("ControlOrMeta+b");
  const out = await page.evaluate((times) => {
    const anims = document.getAnimations();
    anims.forEach((a) => a.pause());
    const card = document.querySelector<HTMLElement>('[data-testid="hud-card"]')!;
    return times.map((t) => {
      anims.forEach((a) => (a.currentTime = t));
      return { x: card.getBoundingClientRect().left, op: Number(getComputedStyle(card).opacity) };
    });
  }, at);
  await page.evaluate(() => document.getAnimations().forEach((a) => a.finish()));
  await settled(page);
  return out;
}
const cardX = async (page: Page) => {
  await settled(page);
  return Math.round((await page.getByTestId("hud-card").boundingBox())!.x);
};

const composer = (page: Page) => page.locator('[data-testid="hud-card"] [data-pane="primary"] [data-composer-input]');

async function openFull(page: Page) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");
  await expect(composer(page)).toBeVisible();
  await page.evaluate(() => (window as unknown as Lab).lab.hud.getState().setForm("full"));
  await expect(page.getByTestId("hud")).toHaveAttribute("data-form", "full");
  await expect(page.getByTestId("chat-rail")).toBeVisible();
  await settled(page);
  await composer(page).fill("Keep this draft through the glide");
  return page.evaluate(() => (window as unknown as Lab).lab.hud.getState().chatId);
}

const toggle = (page: Page) => page.keyboard.press("ControlOrMeta+b");

test("hide from Full glides the Full surface out like show glides it in; show restores draft and selection", async ({ page }) => {
  const chatId = await openFull(page);
  const rest = (await page.getByTestId("hud-card").boundingBox())!.x;

  const hide = await frames(page, () => toggle(page));
  await expect(page.getByTestId("hud")).toHaveAttribute("data-form", "hidden");
  // The surface keeps its Full layout (chat list included) through the exit.
  expect(hide.every((f) => f.rail)).toBe(true);
  await expect(page.getByTestId("hud")).toHaveAttribute("data-shown", "full");
  // It moves while still visible, then ends faded and off the edge.
  expect(visibleInMotion(hide, rest).length).toBeGreaterThanOrEqual(1);
  await settled(page);
  expect(await page.getByTestId("hud-card").evaluate((el) => getComputedStyle(el).opacity)).toBe("0");
  expect(await cardX(page)).toBeGreaterThan(rest + 400);
  await expect(page.getByTestId("hud-card")).toHaveAttribute("inert", "");
  expect(await page.evaluate(() => !!document.activeElement?.closest('[data-testid="hud-card"]'))).toBe(false);

  const show = await frames(page, () => toggle(page));
  await expect(page.getByTestId("hud")).toHaveAttribute("data-form", "full");
  expect(await cardX(page)).toBe(Math.round(rest));
  expect(show.at(-1)!.op).toBe(1);
  expect(visibleInMotion(show, rest).length).toBeGreaterThanOrEqual(1);

  // Symmetric: the exit at t is where the enter is at GLIDE - t (same
  // duration, time-reversed curves, mirrored fade window).
  const at = [25, 70, 110, 140, 180, 220, 250];
  const out = await seekGlide(page, at);
  await expect(page.getByTestId("hud")).toHaveAttribute("data-form", "hidden");
  const back = await seekGlide(page, at.map((t) => GLIDE - t));
  await expect(page.getByTestId("hud")).toHaveAttribute("data-form", "full");
  at.forEach((t, i) => {
    expect(Math.abs(out[i].x - back[i].x), `left edge at ${t} ms`).toBeLessThan(3);
    expect(Math.abs(out[i].op - back[i].op), `opacity at ${t} ms`).toBeLessThan(0.03);
  });
  // ...and the face is seen in motion: opaque while it starts out, gone before it leaves.
  expect(out[0].op).toBe(1);
  expect(out[2].x - rest).toBeGreaterThan(16);
  expect(out[2].op).toBeGreaterThan(0.9);
  expect(out.at(-1)!.op).toBeLessThan(0.05);

  await expect(composer(page)).toContainText("Keep this draft through the glide");
  expect(await page.evaluate(() => (window as unknown as Lab).lab.hud.getState().chatId)).toBe(chatId);
});

test("⌘B or ⌘⇧B mid-exit reverses into Full from where the surface is", async ({ page }) => {
  await openFull(page);
  const rest = (await page.getByTestId("hud-card").boundingBox())!.x;

  for (const second of ["ControlOrMeta+b", "ControlOrMeta+Shift+b"]) {
    const fs = await frames(page, async () => {
      await toggle(page);
      await page.waitForTimeout(90);
      await page.keyboard.press(second);
    });
    await expect(page.getByTestId("hud")).toHaveAttribute("data-form", "full");
    // It turned back before leaving: never got near the off-edge end.
    expect(Math.max(...fs.map((f) => f.x))).toBeLessThan(rest + 900);
    expect(fs.every((f) => f.rail)).toBe(true);
    expect(await cardX(page)).toBe(Math.round(rest));
    expect(await page.getByTestId("hud-card").evaluate((el) => getComputedStyle(el).opacity)).toBe("1");
  }
  await expect(composer(page)).toContainText("Keep this draft through the glide");
});

test("reduced motion hides and shows Full at once", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  const rest = await openFull(page).then(async () => (await page.getByTestId("hud-card").boundingBox())!.x);
  const hide = await frames(page, () => toggle(page), 200);
  await expect(page.getByTestId("hud")).toHaveAttribute("data-form", "hidden");
  expect(hide.filter((f) => f.op > 0 && f.op < 1)).toEqual([]);
  expect(visibleInMotion(hide, rest)).toEqual([]);
  const show = await frames(page, () => toggle(page), 200);
  await expect(page.getByTestId("hud")).toHaveAttribute("data-form", "full");
  expect(show.filter((f) => f.op > 0 && f.op < 1)).toEqual([]);
  expect(visibleInMotion(show, rest)).toEqual([]);
  await expect(composer(page)).toContainText("Keep this draft through the glide");
});
