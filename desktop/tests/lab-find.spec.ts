/**
 * Find (⌘F, renderer/find) in real Chromium: the count, next and previous,
 * what Esc leaves behind, folds, two panes at once, content that changes, and
 * a very large doc.
 */
import { expect, test, type Locator, type Page } from "@playwright/test";

type Open = { widgetId: string; bindings: Record<string, unknown>; config?: Record<string, unknown> };
type Lab = {
  api: { docs: Map<string, { path: string; version: string; kind: string; content: string }>; calls: { method: string; args: unknown[] }[]; foundCbs: Set<(e: unknown) => void> };
  runs: { live: { step(name: string, input: unknown, at: number, output?: string): unknown } };
  hud: { getState(): { form: string; setForm(f: string): void; setPreview(p: unknown): void } };
  workspace: { getState(): { focusedPaneId: string | null; openAutoSplitPane(i: Open): { ok: boolean } } };
};
const inLab = <T, A>(page: Page, fn: (lab: Lab, arg: A) => T, arg?: A) =>
  page.evaluate(([f, a]) => (new Function(`return (${f as string})`)() as (l: unknown, a: unknown) => unknown)((window as unknown as { lab: unknown }).lab, a), [fn.toString(), arg] as const) as Promise<T>;

const DOC = "guides/release-checklist.md";

async function start(page: Page, width = 1440) {
  await page.setViewportSize({ width, height: 900 });
  await page.goto("/?state=canvas&runs=1");
  await expect(page.getByTestId("workspace")).toBeVisible();
}
/** Opens a pane and clicks into it. */
async function pane(page: Page, open: Open): Promise<Locator> {
  await inLab(page, (lab, o) => void lab.workspace.getState().openAutoSplitPane(o), open);
  const id = await inLab(page, (lab) => lab.workspace.getState().focusedPaneId);
  const box = page.getByTestId(`canvas-pane-${id}`);
  await box.locator("header").first().click({ position: { x: 40, y: 17 } });
  return box;
}
const doc = async (page: Page, path = DOC) => {
  const box = await pane(page, { widgetId: "axe.doc", bindings: { path } });
  await expect(box.locator("article")).toBeVisible();
  return box;
};
const field = (box: Locator) => box.getByRole("search").getByRole("textbox");
const count = (box: Locator) => box.locator("[data-find-count]");
/** The text of every mark of one kind, in the order of the page. */
const marked = (page: Page, name: "find-match" | "find-current" | "doc-comment") =>
  page.evaluate((n) => {
    const text = (r: AbstractRange) => {
      const live = document.createRange();
      live.setStart(r.startContainer, r.startOffset);
      live.setEnd(r.endContainer, r.endOffset);
      return live;
    };
    return [...(CSS.highlights.get(n) ?? [])].map(text).sort((a, b) => a.compareBoundaryPoints(Range.START_TO_START, b)).map(String);
  }, name);
/** Whether the current match is on screen inside `box`. */
const inSight = (box: Locator) =>
  box.locator("[data-pane-body]").evaluate((el) => {
    const [r] = [...(CSS.highlights.get("find-current") ?? [])].filter((x) => el.contains(x.startContainer));
    if (!r) return false;
    const live = document.createRange();
    live.setStart(r.startContainer, r.startOffset);
    live.setEnd(r.endContainer, r.endOffset);
    const at = live.getBoundingClientRect();
    const b = el.getBoundingClientRect();
    return at.height > 0 && at.top >= b.top && at.bottom <= b.bottom && at.left >= b.left && at.right <= b.right;
  });

test("counts the matches of a doc's text, goes round both ways and ignores case", async ({ page }) => {
  await start(page);
  const box = await doc(page);
  await page.keyboard.press("Control+f");
  await expect(field(box)).toBeFocused();
  await expect(field(box)).toHaveAttribute("placeholder", `Find in ${DOC}`);
  await expect(count(box)).toHaveText("");
  await expect(box.getByRole("button", { name: "Next match" })).toBeDisabled();
  await page.keyboard.type("canary");
  // Not the Contents, the details or the comments beside the text.
  await expect(count(box)).toHaveText("1 of 5");
  expect(await marked(page, "find-match")).toEqual(["Canary", "Canary", "Canary", "canary", "Canary"]);
  expect(await marked(page, "find-current")).toEqual(["Canary"]);
  for (const [key, want] of [["Enter", "2 of 5"], ["Control+g", "3 of 5"], ["Shift+Enter", "2 of 5"], ["Control+Shift+g", "1 of 5"], ["Shift+Enter", "5 of 5"], ["Enter", "1 of 5"]]) {
    await page.keyboard.press(key);
    await expect(count(box)).toHaveText(want);
    expect(await inSight(box)).toBe(true);
  }
  await box.getByRole("button", { name: "Previous match" }).click();
  await expect(count(box)).toHaveText("5 of 5");
  await field(box).fill("canarx");
  await expect(count(box)).toHaveText("No matches");
  await expect(box.getByRole("button", { name: "Next match" })).toBeDisabled();
  expect(await marked(page, "find-match")).toEqual([]);
  // Across a link, and across what only looks like one line.
  await field(box).fill("inspect architecture and task #4102.");
  await expect(count(box)).toHaveText("1 of 1");
  await field(box).fill("VerificationInspect");
  await expect(count(box)).toHaveText("No matches");
});

test("Esc leaves you at the match without a mark, and ⌘F brings the words back selected", async ({ page }) => {
  await start(page);
  const box = await doc(page);
  await page.keyboard.press("Control+f");
  await page.keyboard.type("last known-good");
  await expect(count(box)).toHaveText("1 of 1");
  const body = box.locator("[data-pane-body]");
  const at = await body.evaluate((el) => el.scrollTop);
  expect(at).toBeGreaterThan(100);
  await page.keyboard.press("Escape");
  await expect(box.getByRole("search")).toHaveCount(0);
  await expect(box.locator("header").first()).toContainText(DOC);
  expect(await body.evaluate((el) => el.scrollTop)).toBe(at);
  expect([...(await marked(page, "find-match")), ...(await marked(page, "find-current"))]).toEqual([]);
  expect(await inLab(page, (lab) => lab.hud.getState().form)).not.toBe("hidden");

  await page.keyboard.press("Control+f");
  await expect(field(box)).toHaveValue("last known-good");
  expect(await field(box).evaluate((el: HTMLInputElement) => el.value.slice(el.selectionStart ?? 0, el.selectionEnd ?? 0))).toBe("last known-good");
  await expect(count(box)).toHaveText("1 of 1");
  await page.keyboard.type("rollback");
  await expect(count(box)).toHaveText(/ of 2$/);
  await box.getByRole("button", { name: "Done" }).click();
  await expect(box.getByRole("search")).toHaveCount(0);
});

test("a wide header keeps the pane's buttons beside a short field, a narrow one is all find's", async ({ page }) => {
  await start(page);
  await inLab(page, (lab) => lab.hud.getState().setForm("hidden"));
  const box = await doc(page);
  await page.keyboard.press("Control+f");
  const bar = box.getByRole("search");
  const close = box.locator('[data-control="pane-close"]');
  await expect(close).toBeVisible();
  expect((await bar.boundingBox())!.width).toBeLessThanOrEqual(470);
  const next = box.getByRole("button", { name: "Next match" });
  const before = await next.boundingBox();
  await page.keyboard.type("move synthetic staging traffic gradually from 10% to 100%. Hold each weight");
  await expect(count(box)).toHaveText("1 of 1");
  expect(await next.boundingBox()).toEqual(before);
  await page.setViewportSize({ width: 700, height: 900 });
  await expect(close).toBeHidden();
  const [b, h] = [await bar.boundingBox(), await box.locator("header").first().boundingBox()];
  expect(h!.width - b!.width).toBeLessThan(24);
  await page.keyboard.press("Escape");
  await expect(close).toBeVisible();
});

test("each of two panes keeps its own search; the keys follow the focus", async ({ page }) => {
  await start(page);
  const a = await doc(page);
  await page.keyboard.press("Control+f");
  await page.keyboard.type("canary");
  await expect(count(a)).toHaveText("1 of 5");
  const b = await doc(page, "guides/architecture.md");
  await page.keyboard.press("Control+f");
  await expect(field(b)).toBeFocused();
  await expect(field(b)).toHaveValue("");
  await page.keyboard.type("a");
  await expect(count(b)).toHaveText(/^1 of \d+$/);
  await expect(count(a)).toHaveText("1 of 5");
  const both = (await marked(page, "find-match")).length;
  await field(a).click();
  await page.keyboard.press("Control+g");
  await expect(count(a)).toHaveText("2 of 5");
  await expect(count(b)).toHaveText(/^1 of \d+$/);
  await page.keyboard.press("Escape");
  await expect(a.getByRole("search")).toHaveCount(0);
  await expect(b.getByRole("search")).toBeVisible();
  expect((await marked(page, "find-match")).length).toBe(both - 5);
  expect((await marked(page, "find-current")).length).toBe(1);
});

test("a match in a closed step of a run opens it, once the words are finished", async ({ page }) => {
  await start(page);
  await inLab(page, (lab) => void lab.runs.live.step("Bash", { command: "cat notes.txt", description: "Read the notes" }, Date.now(), "first line\nthe zebra crossing\nanother zebra"));
  const box = await pane(page, { widgetId: "axe.run", bindings: { source: "bot", runId: 9601 } });
  const step = box.getByRole("button", { name: /Read the notes/ });
  await expect(step).toHaveAttribute("aria-expanded", "false");
  await page.keyboard.press("Control+f");
  await page.keyboard.type("zebra");
  await expect(count(box)).toHaveText("1 of 2");
  await expect(step).toHaveAttribute("aria-expanded", "true");
  await expect.poll(() => marked(page, "find-match")).toEqual(["zebra", "zebra"]);
  await page.keyboard.press("Enter");
  await expect(count(box)).toHaveText("2 of 2");
  expect(await marked(page, "find-current")).toEqual(["zebra"]);
  // The run goes on writing: the same match stays the current one.
  await inLab(page, (lab) => void lab.runs.live.step("Bash", { command: "true", description: "A zebra after" }, Date.now(), "ok"));
  await expect(count(box)).toHaveText("2 of 3");
});

test("content that changes keeps the place and the count right", async ({ page }) => {
  await start(page);
  const box = await doc(page);
  await page.keyboard.press("Control+f");
  await page.keyboard.type("canary");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  await expect(count(box)).toHaveText("3 of 5");
  const article = box.locator("article");
  await article.evaluate((el) => el.querySelector("h1")!.append(" canary"));
  await expect(count(box)).toHaveText("4 of 6");
  expect(await marked(page, "find-current")).toEqual(["Canary"]);
  await article.evaluate((el) => el.querySelectorAll("tr").forEach((tr) => /canary/i.test(tr.textContent ?? "") && tr.remove()));
  await expect(count(box)).toHaveText("2 of 4");
});

test("doc comments keep their marks, and the preview above the canvas is what is searched", async ({ page }) => {
  await start(page);
  const below = await doc(page);
  await inLab(page, (lab, path) => lab.hud.getState().setPreview({ kind: "doc", path, target: `doc:${path}` }), DOC);
  const modal = page.getByTestId("preview-modal");
  await expect(modal.locator("article")).toBeVisible();
  await page.evaluate(() => {
    const r = document.createRange();
    r.selectNodeContents(document.querySelector("article h1")!);
    CSS.highlights.set("doc-comment", new Highlight(r));
  });
  await page.keyboard.press("Control+f");
  await page.keyboard.type("release");
  await expect(count(modal)).toHaveText(/^1 of \d+$/);
  await expect(below.getByRole("search")).toHaveCount(0);
  await expect(modal.getByTestId("preview-open-pane")).toBeVisible();
  // Esc closes find first, then the preview.
  await page.keyboard.press("Escape");
  await expect(modal.getByRole("search")).toHaveCount(0);
  await expect(modal).toBeVisible();
  expect(await marked(page, "doc-comment")).toEqual(["Release Checklist"]);
  expect(await marked(page, "find-match")).toEqual([]);
  await page.keyboard.press("Escape");
  await expect(modal).toHaveCount(0);
});

test("a stored HTML page is searched inside its frame", async ({ page }) => {
  await start(page);
  await inLab(page, (lab) => void lab.api.docs.set("guides/page.html", { path: "guides/page.html", version: "1".repeat(40), kind: "file", content: "<h1>A stored page</h1><p>One page, two pages.</p>" }));
  const box = await pane(page, { widgetId: "axe.doc", bindings: { path: "guides/page.html" } });
  await expect(box.frameLocator("iframe").getByRole("heading")).toBeVisible();
  await page.keyboard.press("Control+f");
  await page.keyboard.type("page");
  await expect(count(box)).toHaveText("1 of 3");
  await page.keyboard.press("Shift+Enter");
  await expect(count(box)).toHaveText("3 of 3");
  expect(await marked(page, "find-match")).toEqual([]);
});

test("a web page is searched by its own view", async ({ page }) => {
  await start(page);
  const box = await pane(page, { widgetId: "axe.browser", bindings: { url: "https://example.com/" } });
  await page.keyboard.press("Control+f");
  await page.keyboard.type("dom");
  await expect(count(box)).toHaveText("Searching…");
  const asked = () => inLab(page, (lab) => lab.api.calls.filter((c) => c.method === "findInView").map((c) => c.args.slice(1)));
  expect((await asked()).at(-1)![0]).toEqual({ text: "dom", step: 0 });
  const id = await inLab(page, (lab) => lab.workspace.getState().focusedPaneId);
  await inLab(page, (lab, paneId) => lab.api.foundCbs.forEach((cb) => cb({ paneId, current: 2, total: 1204 })), id);
  await expect(count(box)).toHaveText("2 of 1,204");
  await page.keyboard.press("Shift+Enter");
  expect((await asked()).at(-1)![0]).toEqual({ text: "dom", step: -1 });
  await page.keyboard.press("Escape");
  expect((await asked()).at(-1)).toEqual([null, true]);
  await expect(box.getByRole("search")).toHaveCount(0);
});

test("a very large doc marks its first match quickly and typing stays smooth", async ({ page }) => {
  test.setTimeout(90_000);
  await start(page);
  await inLab(page, (lab) => {
    const part = (i: number) => `## Section ${i}\n\nThe **quick** brown fox [jumps](https://example.com/${i}) over the \`lazy\` dog number ${i}, and then it rests for a while beside the river.\n\n- one item\n- another *item* here\n`;
    const content = Array.from({ length: 1000 }, (_, i) => part(i)).join("\n");
    lab.api.docs.set("guides/large.md", { path: "guides/large.md", version: "2".repeat(40), kind: "file", content });
  });
  const box = await doc(page, "guides/large.md");
  await expect(box.getByRole("heading", { name: "Section 999" })).toBeAttached({ timeout: 30_000 });
  await page.keyboard.press("Control+f");
  await expect(field(box)).toBeFocused();
  const took = await field(box).evaluate(async (el: HTMLInputElement) => {
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    const frame = () => new Promise((r) => requestAnimationFrame(r));
    const type = async (words: string) => {
      const at = performance.now();
      set.call(el, words);
      el.dispatchEvent(new InputEvent("input", { bubbles: true }));
      const marked = () => [...(CSS.highlights.get("find-current") ?? [])].some((r) => r.endOffset - r.startOffset === words.length);
      while (!marked()) await frame();
      const sync = performance.now() - at;
      await frame();
      return Math.round(sync);
    };
    const out: number[] = [];
    for (const words of ["i", "it", "ite", "item"]) out.push(await type(words));
    return { nodes: document.querySelectorAll("article *").length, chars: document.querySelector("article")!.textContent!.length, first: out[0], next: out.slice(1) };
  });
  console.log("find in a very large doc:", JSON.stringify(took));
  await expect(count(box)).toHaveText(/ of 2,000$/, { timeout: 10_000 });
  // Far under what a loaded machine needs; the measured numbers are above.
  expect(took.first).toBeLessThan(5_000);
  for (const ms of took.next) expect(ms).toBeLessThan(1_000);
});
