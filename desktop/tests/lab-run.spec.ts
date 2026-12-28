/**
 * The run view (`axe.run`, renderer/canvas/presets/run-view.tsx) in real
 * Chromium on synthetic runs (lab/runs.ts): it follows a live run and holds
 * still for a reader who scrolled up, a long log stays smooth and bounded,
 * and the layout fits a wide and a narrow pane.
 */
import { expect, test, type Page } from "@playwright/test";

type Log = { say(text: string, at: number): Log; step(name: string, input: unknown, at: number, output?: string, ms?: number): Log; result(id: string, content: string, at: number): Log; run: Record<string, unknown>; lines: unknown[] };
type Lab = {
  runs: Record<"live" | "long" | "done", Log>;
  hud: { getState(): { form: string; setForm(f: string): void; setPreview(p: unknown): void } };
  workspace: { getState(): { panes: Record<string, { widgetId: string; bindings: Record<string, unknown> }>; tabs: unknown[]; openAutoSplitPane(i: { widgetId: string; bindings: Record<string, unknown> }): { ok: boolean } } };
};
const inLab = <T, A>(page: Page, fn: (lab: Lab, arg: A) => T, arg?: A) =>
  page.evaluate(([f, a]) => (new Function(`return (${f as string})`)() as (l: unknown, a: unknown) => unknown)((window as unknown as { lab: unknown }).lab, a), [fn.toString(), arg] as const) as Promise<T>;

async function open(page: Page) {
  await page.goto("/?state=canvas&runs=1");
  await expect(page.getByTestId("workspace")).toBeVisible();
}
const pane = (page: Page, runId: number) =>
  inLab(page, (lab, id) => void lab.workspace.getState().openAutoSplitPane({ widgetId: "axe.run", bindings: { source: "bot", runId: id } }), runId);
const preview = (page: Page, runId: number) =>
  inLab(page, (lab, id) => lab.hud.getState().setPreview({ kind: "run", source: "bot", runId: id, target: `run:bot/${id}` }), runId);
const view = (page: Page, runId: number) => page.getByTestId(`run-view-bot-${runId}`);
/** Pixels from the end of the steps. */
const fromEnd = (page: Page, runId: number) =>
  view(page, runId).getByTestId("run-scroll").evaluate((el) => Math.round(el.scrollHeight - el.scrollTop - el.clientHeight));

test("a row of the Runs list previews its run; Open in pane and New tab move it to the canvas", async ({ page }) => {
  await open(page);
  await inLab(page, (lab) => void lab.workspace.getState().openAutoSplitPane({ widgetId: "axe.runs", bindings: {} }));
  await page.getByTestId("runs-row-bot-9601").click();
  const modal = page.getByTestId("preview-modal");
  await expect(modal.getByTestId("run-start")).toHaveText("Started by your messageShow me what the agent is doing while it works.");
  await expect(modal.getByTestId("run-status")).toContainText(/Running\s*2m/);
  await expect(modal.getByText("Runs list")).toBeVisible();
  await modal.getByTestId("preview-open-pane").click();
  await expect(modal).toHaveCount(0);
  await expect(view(page, 9601)).toBeVisible();
  await page.getByTestId("runs-row-bot-9601").click({ modifiers: ["Meta", "Shift"] });
  await expect.poll(() => inLab(page, (lab) => lab.workspace.getState().tabs.length)).toBe(2);
  await expect(view(page, 9601).last()).toBeVisible();
});

test("a live run keeps the newest step at the bottom, and holds still for a reader who scrolled up", async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 520 });
  await open(page);
  await preview(page, 9601);
  const run = view(page, 9601);
  await expect(run.locator("[data-live]")).toContainText("Run the list's tests");
  expect(await fromEnd(page, 9601)).toBeLessThan(2);

  const add = (n: number, tag: string) =>
    inLab(page, (lab, a) => {
      for (let i = 0; i < a.n; i++) lab.runs.live.step("Bash", { command: "true", description: `${a.tag} ${i}` }, Date.now(), "ok");
    }, { n, tag });
  await add(12, "More work");
  await expect(run.getByText("More work 11")).toBeInViewport();
  expect(await fromEnd(page, 9601)).toBeLessThan(2);

  // Scroll up: new steps no longer move the page.
  await run.getByTestId("run-scroll").hover();
  await page.mouse.wheel(0, -260);
  await expect(run.getByRole("button", { name: "Jump to latest" })).toBeVisible();
  const row = run.getByText("More work 2", { exact: true });
  const y = (await row.boundingBox())!.y;
  await add(8, "Later work");
  await expect(run.getByText("Later work 7")).toBeAttached();
  expect(Math.abs((await row.boundingBox())!.y - y)).toBeLessThan(2);

  await run.getByRole("button", { name: "Jump to latest" }).click();
  await expect(run.getByText("Later work 7")).toBeInViewport();
  await add(3, "Last work");
  await expect(run.getByText("Last work 2")).toBeInViewport();

  // The run ends: its status and what it cost change by themselves.
  await inLab(page, (lab) => {
    Object.assign(lab.runs.live.run, { ended_at: new Date().toISOString(), exit_code: 0, stop_reason: "exit", live: false });
    lab.runs.live.say("All done.", Date.now());
  });
  await expect(run.getByText("All done.")).toBeInViewport();
  await expect(page.getByTestId("run-status")).toContainText("Done");
});

test("opening a step keeps it in place; earlier steps load above the one being read", async ({ page }) => {
  await open(page);
  await preview(page, 9700);
  const run = view(page, 9700);
  await expect(run.getByRole("button", { name: /Look for value/ }).first()).toBeAttached();
  const last = run.locator("li[data-kind=tool] button").last();
  await last.scrollIntoViewIfNeeded();
  const y = (await last.boundingBox())!.y;
  await last.click();
  await expect(last).toHaveAttribute("aria-expanded", "true");
  expect(Math.abs((await last.boundingBox())!.y - y)).toBeLessThan(2);

  await run.getByTestId("run-scroll").evaluate((el) => (el.scrollTop = 0));
  const first = run.locator("li[data-kind=tool], li[data-kind=message]").first();
  const before = { text: await first.textContent(), y: (await first.boundingBox())!.y };
  const rows = await run.locator("li").count();
  await run.getByRole("button", { name: "Load earlier steps" }).click();
  await expect.poll(() => run.locator("li").count()).toBeGreaterThan(rows);
  const same = run.locator("li").filter({ hasText: before.text! }).first();
  await expect.poll(async () => Math.abs((await same.boundingBox())!.y - before.y)).toBeLessThan(3);
});

test("a long log opens fast, scrolls and grows without long frames, and stays bounded", async ({ page }) => {
  await open(page);
  await page.evaluate(() => {
    const w = window as unknown as { long: number[] };
    w.long = [];
    new PerformanceObserver((l) => l.getEntries().forEach((e) => w.long.push(e.duration))).observe({ type: "longtask" });
  });
  const longest = () => page.evaluate(() => Math.round(Math.max(0, ...(window as unknown as { long: number[] }).long.splice(0))));
  const frames = (ms: number, scroll: number) =>
    view(page, 9700).getByTestId("run-scroll").evaluate(
      (el, a) =>
        new Promise<number[]>((done) => {
          const out: number[] = [];
          let last = performance.now();
          const t0 = last;
          const tick = (now: number) => {
            out.push(now - last);
            last = now;
            el.scrollTop += a.scroll;
            if (now - t0 < a.ms) requestAnimationFrame(tick);
            else done(out.sort((x, y) => x - y));
          };
          requestAnimationFrame(tick);
        }),
      { ms, scroll },
    );
  const p95 = (f: number[]) => Math.round(f[Math.floor(f.length * 0.95)]!);

  const t0 = Date.now();
  await pane(page, 9700);
  await expect(view(page, 9700).getByRole("button", { name: /value 5999/ })).toBeInViewport();
  const opened = Date.now() - t0;
  const opening = await longest();
  // Read back to the largest window.
  for (let i = 0; i < 3; i++) {
    const n = await view(page, 9700).locator("li").count();
    await view(page, 9700).getByRole("button", { name: "Load earlier steps" }).evaluate((b: HTMLElement) => b.click());
    await expect.poll(() => view(page, 9700).locator("li").count()).not.toBe(n);
  }
  const loading = await longest();
  const rows = await view(page, 9700).locator("li").count();
  const up = await frames(2000, -90);
  const down = await frames(1000, 90);
  const scrolling = await longest();
  // Follow the end while ten steps a second arrive.
  await view(page, 9700).getByRole("button", { name: "Jump to latest" }).click();
  await inLab(page, (lab) => {
    let i = 0;
    const t = setInterval(() => {
      lab.runs.long.step("Bash", { command: "true", description: `Fresh step ${i}` }, Date.now(), "line\n".repeat(20));
      if (++i === 60) clearInterval(t);
    }, 100);
  });
  const live = await frames(6500, 0);
  const following = await longest();
  await expect(view(page, 9700).getByText("Fresh step 59")).toBeInViewport();
  const numbers = { opened, opening, loading, rows, scrollP95: Math.max(p95(up), p95(down)), scrolling, liveP95: p95(live), following };
  test.info().annotations.push({ type: "long-log", description: JSON.stringify(numbers) });
  console.log("long log", JSON.stringify(numbers));
  // In a pane: the preview blurs the canvas behind it, slow without a GPU.
  // Wide of what a quiet machine shows: a shared runner is slow, a regression is slower.
  expect(rows).toBeLessThan(4100);
  expect(numbers.opening).toBeLessThan(3000);
  expect(numbers.scrollP95).toBeLessThan(250);
  expect(numbers.liveP95).toBeLessThan(250);
});

test("the details stand beside the steps in a wide pane and take their place in a narrow one, without overflow", async ({ page }) => {
  await open(page);
  await inLab(page, (lab) => lab.hud.getState().setForm("hidden"));
  await pane(page, 9602);
  const run = view(page, 9602);
  await expect(run.getByLabel("Run details")).toContainText("$0.62");
  await expect(run.getByTestId("run-scroll")).toBeVisible();
  await run.getByRole("button", { name: "Details" }).click();
  await expect(run.getByLabel("Run details")).toHaveCount(0);

  await page.setViewportSize({ width: 480, height: 800 });
  await run.getByRole("button", { name: "Details" }).click();
  await expect(run.getByLabel("Run details")).toBeVisible();
  await expect(run.getByTestId("run-scroll")).toBeHidden();
  await run.getByRole("button", { name: /System prompt/ }).click();
  await expect(run.getByText("Read the notes first.")).toBeVisible();
  await run.getByRole("button", { name: "Back to the run" }).click();
  expect(await run.evaluate((el) => [el, ...el.querySelectorAll("*")].filter((e) => e.scrollWidth > e.clientWidth + 1 && getComputedStyle(e).overflowX === "visible" && getComputedStyle(e).display !== "inline").length)).toBe(0);
});

for (const [id, state, title] of [
  [9611, "pruned", "Log deleted"],
  [9612, "offline", "Machine offline"],
  [9613, "starting", "Still starting"],
  [9614, "denied", "No access to this run"],
  [9999, "missing", "Run not found"],
] as const)
  test(`says why there is no log: ${state}`, async ({ page }) => {
    await open(page);
    await preview(page, id);
    const notice = view(page, id).getByTestId("run-notice");
    await expect(notice).toHaveAttribute("data-state", state);
    await expect(notice).toContainText(title);
  });
