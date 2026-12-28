import { test, expect, devices, type Page, type Route } from "@playwright/test";
import { expectSlide } from "./slide-pane";

// Doc comments on the doc page (components/dashboard/doc-comments.tsx; store
// doc harvis/docs/decisions/axe-doc-comments.md option A): a Markdown
// selection takes an inline comment, every doc takes bottom comments, the
// review drawer lists threads by state, and Ask a bot sends one wake to a
// bot the owner sees and may change. Posting never opens the drawer; a
// comment or a reply is deleted after a confirm; the Comments button sits in
// the page's sticky top bar. A small in-memory server stands in for
// /api/docs/comments and /api/bots/<bot>/wakes.

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, content-type",
};
const V = "c".repeat(40);
const MD = "# Rollout\n\n## Plan\n\nWe ship the first cut on Monday.\n\nThen we test it.\n\n## Risks\n\nThe database path may move.\n";

type Comment = Record<string, unknown> & { id: number; state: string; replies: Record<string, unknown>[] };

async function mock(page: Page, path: string, content: string, latestAuthor = "bot:writer") {
  const comments: Comment[] = [];
  // Who the server takes the caller for (the portal session is the owner);
  // removal is its author's or the owner's, as the real server's rule.
  const who = { principal: "owner" };
  const wakes: { bot: string; body: Record<string, unknown> }[] = [];
  let next = 1;
  await page.route("http://axe.test/**", async (route: Route) => {
    const req = route.request();
    const url = new URL(req.url());
    const p = url.pathname;
    if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
    const json = (body: unknown, status = 200) => route.fulfill({ status, json: body, headers: cors });
    const body = () => (req.postData() ? JSON.parse(req.postData()!) : {});
    if (p === "/api/session") return json({ read: true, expires_at: "2099-01-01T00:00:00Z" });
    if (p === "/api/docs/file") return json({ path, version: V, kind: "doc", content });
    if (p === "/api/docs/log")
      return json([{ version: V, at: "2026-12-14T09:00:00Z", author: latestAuthor, message: "" }]);
    if (p === "/api/docs" || p === "/api/docs/attachments") return json([]);
    if (p === "/api/bots")
      return json([{ name: "writer" }, { name: "ops" }, { name: "old", archived: true }]);
    if (p === "/api/docs/comments" && req.method() === "GET")
      return json({ path, version: V, comments });
    if (p === "/api/docs/comments" && req.method() === "POST") {
      const b = body();
      if (b.kind !== "general" && !path.endsWith(".md"))
        return json({ error: "inline comments are on markdown docs only" }, 400);
      const c: Comment = {
        id: next++,
        path,
        version: V,
        kind: b.kind,
        anchor: b.anchor || {},
        body: b.body,
        author: who.principal,
        created_at: "2026-12-14T10:00:00Z",
        state: "open",
        updated_at: "2026-12-14T10:00:00Z",
        replies: [],
        placement: { status: "anchored", version: V },
      };
      comments.push(c);
      return json(c, 201);
    }
    const rm = p.match(/^\/api\/docs\/comments\/(\d+)$/);
    if (rm && req.method() === "DELETE") {
      const i = comments.findIndex((x) => x.id === Number(rm[1]));
      const reply = body().reply as number | undefined;
      const c = comments[i];
      const entry = reply === undefined ? c : c.replies.find((r) => r.id === reply)!;
      if (who.principal !== "owner" && entry.author !== who.principal)
        return json(
          { error: `${who.principal} may not remove doc comment ${c.id}: only its author or the owner` },
          403,
        );
      if (reply === undefined) {
        comments.splice(i, 1);
        return json({ removed: c.id, path, replies: c.replies.length });
      }
      c.replies = c.replies.filter((r) => r.id !== reply);
      return json(c);
    }
    const m = p.match(/^\/api\/docs\/comments\/(\d+)\/(reply|resolve|reopen)$/);
    if (m) {
      const c = comments.find((x) => x.id === Number(m[1]))!;
      const b = body();
      if (m[2] !== "reply") c.state = m[2] === "resolve" ? "resolved" : "open";
      c.replies.push({
        id: next++,
        kind: m[2],
        author: who.principal,
        body: b.body || b.note || "",
        created_at: "2026-12-14T10:05:00Z",
      });
      return json(c);
    }
    if (p === "/api/version") return json({ version: "0.13.0 (4fadc8bc1234)", commit: null });
    const w = p.match(/^\/api\/bots\/([^/]+)\/wakes$/);
    if (w && req.method() === "POST") {
      wakes.push({ bot: w[1], body: body() });
      return json({ wake: 7, due_at: "2026-12-14T10:06:00Z" }, 201);
    }
    return route.fallback();
  });
  return { comments, wakes, who };
}

// Selects `text` in the doc body with the mouse-up a reader makes.
async function select(page: Page, text: string) {
  await page.evaluate((t) => {
    const walker = document.createTreeWalker(document.querySelector("article")!, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const i = (n as Text).data.indexOf(t);
      if (i < 0) continue;
      const r = document.createRange();
      r.setStart(n, i);
      r.setEnd(n, i + t.length);
      const s = getSelection()!;
      s.removeAllRanges();
      s.addRange(r);
      n.parentElement!.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
      return;
    }
    throw new Error(`no ${t}`);
  }, text);
}

// The Comments pane: the rail's Comments tab with the side rails, else the
// drawer the top bar button opens.
async function openPane(page: Page) {
  const tab = page.getByRole("tab", { name: /^Comments/ });
  if (await tab.isVisible()) {
    await tab.click();
    return page.getByRole("region", { name: "Comments" });
  }
  await page.getByRole("button", { name: /^Comments/ }).click();
  return page.getByRole("complementary", { name: "Comments" });
}

// The viewport point at the middle of `text` in the doc body.
async function textBox(page: Page, text: string) {
  return page.evaluate((t) => {
    const walker = document.createTreeWalker(document.querySelector("article")!, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const i = (n as Text).data.indexOf(t);
      if (i < 0) continue;
      const r = document.createRange();
      r.setStart(n, i);
      r.setEnd(n, i + t.length);
      const b = r.getBoundingClientRect();
      return { x: b.left + b.width / 2, y: b.top + b.height / 2 };
    }
    throw new Error(`no ${t}`);
  }, text);
}

// Without the side rails (narrower than 1280px) comments use the drawer;
// with them, the metadata rail's Comments tab. Either holds the doc-level
// comments and their composer: nothing sits below the doc (owner #9813).
const NARROW = { width: 1024, height: 900 };

test("a Markdown selection takes a comment; the drawer threads it", async ({ page }) => {
  await page.setViewportSize(NARROW);
  const srv = await mock(page, "notes/rollout.md", MD);
  await page.goto("/d/notes/rollout.md?server=http://axe.test");
  await expect(page.getByRole("heading", { name: "Plan" })).toBeVisible();
  await select(page, "first cut on Monday");
  await page.getByRole("button", { name: "Comment", exact: true }).click();
  const form = page.getByRole("form", { name: "New comment" });
  await expect(form.locator("blockquote")).toHaveText("first cut on Monday");
  await form.getByRole("textbox", { name: "Comment" }).fill("Why Monday?");
  await form.getByRole("button", { name: "Comment" }).click();
  // Saved with its quote, context and section. The drawer stays closed: the
  // count and the highlight are the confirmation (owner msg #9773).
  await expect(form).toHaveCount(0);
  expect(srv.comments[0].anchor).toMatchObject({
    quote: "first cut on Monday",
    prefix: expect.stringContaining("We ship the"),
    section: { id: "plan", text: "Plan" },
  });
  await expect(page.getByRole("button", { name: /^Comments\s*1$/ })).toBeVisible();
  const drawer = page.getByRole("complementary", { name: "Comments" });
  await expect(drawer).toHaveCount(0);
  // The quote is marked with a CSS highlight, the Markdown unchanged.
  await expect
    .poll(() =>
      page.evaluate(() => {
        const h = CSS.highlights;
        return (h.get("doc-comment")?.size ?? 0) + (h.get("doc-comment-active")?.size ?? 0);
      }),
    )
    .toBe(1);
  await expect(page.locator("article mark")).toHaveCount(0);
  // A click on the marked text opens its thread in the drawer.
  const at = await textBox(page, "first cut on Monday");
  await page.mouse.click(at.x, at.y);
  await expect(drawer).toBeVisible();
  await expect(drawer.locator("[data-comment='1']")).toContainText("Why Monday?");
  // Reply, then resolve: it leaves Open for Resolved.
  const thread = drawer.locator("[data-comment='1']");
  await thread.getByRole("button", { name: "Reply" }).click();
  await thread.getByRole("textbox", { name: "Reply" }).fill("Release train.");
  await thread.getByRole("button", { name: "Reply" }).click();
  await expect(thread).toContainText("Release train.");
  await thread.getByRole("button", { name: "Resolve" }).click();
  await expect(drawer.locator("[data-comment='1']")).toHaveCount(0);
  await drawer.getByRole("tab", { name: "Resolved" }).click();
  await expect(drawer.locator("[data-comment='1']")).toContainText("owner resolved");
  // Esc closes the drawer and focus returns to its button.
  await page.keyboard.press("Escape");
  await expect(drawer).toHaveCount(0);
  await expect(page.getByRole("button", { name: /^Comments/ })).toBeFocused();
});

test("other docs take doc-level comments only, in the Comments pane", async ({ page }) => {
  await page.setViewportSize(NARROW);
  const srv = await mock(page, "notes/plain.txt", "Plain words about the plan.\n");
  await page.goto("/d/notes/plain.txt?server=http://axe.test");
  await expect(page.getByText("Plain words about the plan.")).toBeVisible();
  await select(page, "Plain words");
  await expect(page.getByRole("button", { name: "Comment", exact: true })).toHaveCount(0);
  await expect(page.getByRole("region", { name: "Discussion" })).toHaveCount(0);
  const discussion = await openPane(page);
  await discussion.getByRole("textbox", { name: "Comment on this doc" }).click();
  await discussion.getByRole("textbox", { name: "Comment on this doc" }).fill("Needs a date.");
  await discussion.getByRole("button", { name: "Comment", exact: true }).click();
  await expect(discussion).toContainText("Needs a date.");
  expect(srv.comments[0]).toMatchObject({ kind: "general", anchor: {} });
});

test("Ask a bot shows its target, lets the owner change it, and sends one wake", async ({ page }) => {
  await page.setViewportSize(NARROW);
  const srv = await mock(page, "notes/rollout.md", MD);
  await page.goto("/d/notes/rollout.md?server=http://axe.test");
  const discussion = await openPane(page);
  await expect(discussion.getByRole("button", { name: "Ask a bot" })).toHaveCount(0);
  await discussion.getByRole("textbox", { name: "Comment on this doc" }).click();
  await discussion.getByRole("textbox", { name: "Comment on this doc" }).fill("Add a diagram.");
  await discussion.getByRole("button", { name: "Comment", exact: true }).click();
  await discussion.getByRole("button", { name: "Ask a bot" }).click();
  const dialog = page.getByRole("dialog", { name: "Ask a bot" });
  // Suggested: the bot that wrote the latest version, visible and named on
  // the send button.
  await expect(dialog.getByRole("combobox", { name: "Bot to ask" })).toContainText("writer");
  await expect(dialog.getByText("Suggested: it wrote the latest version.")).toBeVisible();
  await expect(dialog.getByRole("textbox", { name: "Note to the bot" })).toHaveValue(
    /^Please handle the open comments on doc notes\/rollout\.md \(1 open: #1\)\./,
  );
  // Changed to another live bot (archived ones are not offered).
  await dialog.getByRole("combobox", { name: "Bot to ask" }).click();
  await expect(page.getByRole("option", { name: "old" })).toHaveCount(0);
  await page.getByRole("option", { name: "ops" }).click();
  await dialog.getByRole("textbox", { name: "Note to the bot" }).fill("Please add the diagram.");
  await dialog.getByRole("button", { name: "Send to ops" }).click();
  await expect(dialog.getByRole("status")).toHaveText(/Sent to ops/);
  expect(srv.wakes).toEqual([
    {
      bot: "ops",
      body: {
        now: true,
        note: "Please add the diagram.",
        client: "axe_control_plane",
        client_version: "0.13.0 (4fadc8bc1234)",
      },
    },
  ]);
});

test("Ask a bot names no bot when no bot wrote the doc", async ({ page }) => {
  await page.setViewportSize(NARROW);
  await mock(page, "notes/rollout.md", MD, "owner");
  await page.goto("/d/notes/rollout.md?server=http://axe.test");
  const discussion = await openPane(page);
  await discussion.getByRole("textbox", { name: "Comment on this doc" }).click();
  await discussion.getByRole("textbox", { name: "Comment on this doc" }).fill("x");
  await discussion.getByRole("button", { name: "Comment", exact: true }).click();
  await discussion.getByRole("button", { name: "Ask a bot" }).click();
  const dialog = page.getByRole("dialog", { name: "Ask a bot" });
  await expect(dialog.getByRole("button", { name: "Pick a bot" })).toBeDisabled();
});

test.describe("on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 } });
  test("the drawer is a full-width sheet", async ({ page }) => {
    await mock(page, "notes/rollout.md", MD);
    await page.goto("/d/notes/rollout.md?server=http://axe.test");
    await page.getByRole("button", { name: /^Comments/ }).click();
    const drawer = page.getByRole("complementary", { name: "Comments" });
    await expect(drawer).toBeVisible();
    const box = await drawer.boundingBox();
    expect(Math.round(box!.width)).toBe(390);
    await expect(drawer).toContainText("No open comments.");
  });
});

// A phone's touch selection (long-press, drag handles) fires no mouseup or
// keyup: the pill follows the selection itself, sits inside the viewport
// below the selection's end (the native menu sits above it) and is a 44px
// tap target. The iPhone profile runs in the configured browser (WebKit with
// `--browser=webkit`).
const { defaultBrowserType: _, ...iPhone } = devices["iPhone 13"];
test.describe("on a touch phone", () => {
  test.use(iPhone);
  test("a touch selection takes a comment", async ({ page }) => {
    const srv = await mock(page, "notes/rollout.md", MD);
    await page.goto("/d/notes/rollout.md?server=http://axe.test");
    await expect(page.getByRole("heading", { name: "Plan" })).toBeVisible();
    // Select without any mouse or key event, as a long-press does.
    const end = await page.evaluate((t) => {
      const walker = document.createTreeWalker(document.querySelector("article")!, NodeFilter.SHOW_TEXT);
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        const i = (n as Text).data.indexOf(t);
        if (i < 0) continue;
        const r = document.createRange();
        r.setStart(n, i);
        r.setEnd(n, i + t.length);
        getSelection()!.removeAllRanges();
        getSelection()!.addRange(r);
        const rects = r.getClientRects();
        return rects[rects.length - 1].bottom;
      }
      throw new Error(`no ${t}`);
    }, "ship the first cut on Monday");
    const pill = page.getByRole("button", { name: "Comment", exact: true });
    await expect(pill).toBeVisible();
    const vw = page.viewportSize()!;
    const box = (await pill.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(8);
    expect(box.x + box.width).toBeLessThanOrEqual(vw.width - 8);
    expect(box.y).toBeGreaterThan(end);
    expect(box.y + box.height).toBeLessThanOrEqual(vw.height);
    expect(box.height).toBeGreaterThanOrEqual(44);
    await pill.tap();
    const form = page.getByRole("form", { name: "New comment" });
    await expect(form.locator("blockquote")).toHaveText("ship the first cut on Monday");
    const fbox = (await form.boundingBox())!;
    expect(fbox.x).toBeGreaterThanOrEqual(8);
    expect(fbox.x + fbox.width).toBeLessThanOrEqual(vw.width - 8);
    await form.getByRole("textbox", { name: "Comment" }).fill("Which Monday?");
    await form.getByRole("button", { name: "Comment" }).tap();
    // Saved; the full-screen drawer does not open over the doc.
    await expect(page.getByRole("button", { name: /^Comments\s*1$/ })).toBeVisible();
    await expect(form).toHaveCount(0);
    await expect(page.getByRole("complementary", { name: "Comments" })).toHaveCount(0);
    expect(srv.comments[0].anchor).toMatchObject({ quote: "ship the first cut on Monday" });
    expect(srv.comments[0].body).toBe("Which Monday?");
  });
});

test("the author deletes a comment or a reply after a confirm; another principal cannot", async ({ page }) => {
  await page.setViewportSize(NARROW);
  const srv = await mock(page, "notes/plain.txt", "Plain words about the plan.\n");
  await page.goto("/d/notes/plain.txt?server=http://axe.test");
  const discussion = await openPane(page);
  const box = discussion.getByRole("textbox", { name: "Comment on this doc" });
  for (const text of ["Needs a date.", "Typo in line 1."]) {
    await box.fill(text);
    await discussion.getByRole("button", { name: "Comment", exact: true }).click();
    await expect(discussion).toContainText(text);
    await expect(box).toHaveValue("");
  }
  const first = discussion.locator("[data-comment='1']");
  await first.getByRole("button", { name: "Reply" }).click();
  await first.getByRole("textbox", { name: "Reply" }).fill("Monday.");
  await first.getByRole("button", { name: "Reply" }).click();
  await expect(first).toContainText("Monday.");
  // A reply alone, after its confirm.
  await first.getByRole("button", { name: "Delete reply" }).click();
  const confirm = page.getByRole("alertdialog", { name: "Delete this reply?" });
  await expect(confirm).toBeVisible();
  await confirm.getByRole("button", { name: "Delete" }).click();
  await expect(confirm).toHaveCount(0);
  await expect(first).not.toContainText("Monday.");
  expect(srv.comments[0].replies).toEqual([]);
  // Cancel keeps the comment; Delete removes it.
  await first.getByRole("button", { name: "Delete", exact: true }).click();
  const del = page.getByRole("alertdialog", { name: "Delete this comment?" });
  await del.getByRole("button", { name: "Cancel" }).click();
  await expect(first).toBeVisible();
  await first.getByRole("button", { name: "Delete", exact: true }).click();
  await del.getByRole("button", { name: "Delete" }).click();
  await expect(first).toHaveCount(0);
  await expect(page.getByRole("button", { name: /^Comments\s*1$/ })).toBeVisible();
  expect(srv.comments.map((c) => c.id)).toEqual([2]);
  // Taken for another principal (not its author, not the owner), the
  // server refuses: the confirm shows why and the comment stays.
  srv.who.principal = "bot:other";
  const second = discussion.locator("[data-comment='2']");
  await second.getByRole("button", { name: "Delete", exact: true }).click();
  await del.getByRole("button", { name: "Delete" }).click();
  await expect(del.getByRole("alert")).toContainText("only its author or the owner");
  await del.getByRole("button", { name: "Cancel" }).click();
  await expect(second).toBeVisible();
  expect(srv.comments.map((c) => c.id)).toEqual([2]);
});

for (const [width, height] of [
  [1024, 900],
  [390, 844],
]) {
  test(`the Comments button stays in the sticky top bar while the doc scrolls (${width}px)`, async ({ page }) => {
    await mock(page, "notes/long.md", MD + "\n" + "A long paragraph about the plan.\n\n".repeat(80));
    await page.setViewportSize({ width, height });
    await page.goto("/d/notes/long.md?server=http://axe.test");
    const bar = page.locator("[data-doc-bar]");
    const button = bar.getByRole("button", { name: /^Comments/ });
    await expect(button).toBeVisible();
    // Beside the theme toggle, and nowhere else on the page.
    await expect(page.getByRole("button", { name: /^Comments/ })).toHaveCount(1);
    const toggle = (await bar.getByRole("button", { name: /theme/i }).boundingBox())!;
    const before = (await button.boundingBox())!;
    expect(Math.abs(before.y + before.height / 2 - (toggle.y + toggle.height / 2))).toBeLessThan(2);
    expect(before.x).toBeLessThan(toggle.x);
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    await expect.poll(() => page.evaluate(() => scrollY)).toBeGreaterThan(500);
    const after = (await button.boundingBox())!;
    expect(Math.round(after.y)).toBe(Math.round(before.y));
    await expect(button).toBeInViewport();
    await button.click();
    await expect(page.getByRole("complementary", { name: "Comments" })).toBeVisible();
  });
}

test("a doc page with no single doc has no Comments button", async ({ page }) => {
  await page.route("http://axe.test/**", (route) => {
    const p = new URL(route.request().url()).pathname;
    if (route.request().method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
    if (p === "/api/session")
      return route.fulfill({ json: { read: true, expires_at: "2099-01-01T00:00:00Z" }, headers: cors });
    if (p === "/api/docs/file")
      return route.fulfill({
        json: { path: "kit", version: V, kind: "folder", files: [{ path: "a.md", content: "# A\n" }] },
        headers: cors,
      });
    return route.fulfill({ json: [], headers: cors });
  });
  await page.goto("/d/kit?server=http://axe.test");
  await expect(page.getByRole("heading", { name: "A", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: /^Comments/ })).toHaveCount(0);
});

// A short HTML doc: its frame takes the document's height, no dead space
// below it (owner msg #9774).
test("an HTML doc's frame fits its content", async ({ page }) => {
  const html = "<!doctype html><html><body><h1>Q4 report</h1><p>Ship the catalog by Q4.</p></body></html>";
  await mock(page, "notes/report.html", html);
  for (const [width, height] of [
    [1440, 900],
    [390, 844],
  ]) {
    await page.setViewportSize({ width, height });
    await page.goto("/d/notes/report.html?server=http://axe.test");
    const frame = page.locator("iframe[title='Rendered notes/report.html']");
    await expect(page.frameLocator("iframe[title='Rendered notes/report.html']").getByRole("heading")).toHaveText(
      "Q4 report",
    );
    const inner = () =>
      page
        .frameLocator("iframe[title='Rendered notes/report.html']")
        .locator("html")
        .evaluate((e) => Math.ceil(e.getBoundingClientRect().height));
    await expect.poll(async () => Math.abs((await frame.boundingBox())!.height - (await inner()))).toBeLessThan(4);
    expect((await frame.boundingBox())!.height).toBeLessThan(height / 2);
    // The doc's own scripts never run: only the page's height report.
    expect(await frame.getAttribute("sandbox")).not.toContain("allow-same-origin");
  }
});

// The general comment box on an iPhone-sized touch screen (WebKit with
// `--browser=webkit`): 16px text, so iOS does not zoom, and a tap focuses
// it where it is, without moving the page.
test.describe("on a 390x844 touch phone", () => {
  test.use({ ...iPhone, viewport: { width: 390, height: 844 } });
  test("the general comment box neither zooms nor moves the page", async ({ page }) => {
    await mock(page, "notes/long.md", MD + "\n" + "A long paragraph about the plan.\n\n".repeat(40));
    await page.goto("/d/notes/long.md?server=http://axe.test");
    await expect(page.getByRole("heading", { name: "Plan" })).toBeVisible();
    // A web font swapping in reflows the text and scroll anchoring moves
    // the page; scroll once the fonts are in.
    await page.evaluate(() => document.fonts.ready);
    await page.evaluate(() => window.scrollTo(0, 600));
    await expect.poll(() => page.evaluate(() => scrollY)).toBe(600);
    await page.getByRole("button", { name: /^Comments/ }).tap();
    const box = page
      .getByRole("complementary", { name: "Comments" })
      .getByRole("textbox", { name: "Comment on this doc" });
    await expect(box).toBeInViewport();
    const size = await box.evaluate((e) => parseFloat(getComputedStyle(e).fontSize));
    expect(size).toBeGreaterThanOrEqual(16);
    const y = await page.evaluate(() => scrollY);
    await box.tap();
    await expect(box).toBeFocused();
    await page.waitForTimeout(300);
    expect(Math.abs((await page.evaluate(() => scrollY)) - y)).toBeLessThanOrEqual(1);
    await expect(box).toBeInViewport();
    // The page keeps the bottom clear of a phone's toolbar: the last of it
    // is above the safe-area inset, and the doc page sets viewport-fit.
    expect(await page.locator("meta[name='viewport']").getAttribute("content")).toContain("viewport-fit=cover");
  });
});

// Tapping or clicking the Comment pill opens the composer at the selection
// without moving the page (owner msg #9793: it jumped to the bottom).
for (const touch of [false, true]) {
  test.describe(touch ? "pill on a touch phone" : "pill with a mouse", () => {
    if (touch) test.use({ ...iPhone, viewport: { width: 390, height: 844 } });
    test("the Comment pill opens the composer in place", async ({ page }) => {
      await mock(page, "notes/long.md", "A long paragraph about the plan.\n\n".repeat(30) + MD + "A long paragraph about the plan.\n\n".repeat(40));
      await page.goto("/d/notes/long.md?server=http://axe.test");
      await expect(page.getByRole("heading", { name: "Plan" })).toBeVisible();
      await page.getByRole("heading", { name: "Plan" }).evaluate((e) =>
        window.scrollTo(0, e.getBoundingClientRect().top + scrollY - 200),
      );
      await select(page, "first cut on Monday");
      const pill = page.getByRole("button", { name: "Comment", exact: true });
      await expect(pill).toBeVisible();
      const y = await page.evaluate(() => scrollY);
      await (touch ? pill.tap() : pill.click());
      const form = page.getByRole("form", { name: "New comment" });
      await expect(form.getByRole("textbox", { name: "Comment" })).toBeFocused();
      await page.waitForTimeout(300);
      expect(Math.abs((await page.evaluate(() => scrollY)) - y)).toBeLessThanOrEqual(1);
      await expect(form).toBeInViewport();
    });
  });
}

// With the side rails the metadata rail switches between Info and Comments
// (owner msg #9800): no drawer over the doc, which keeps its width; the
// pill and a click on marked text switch the rail to Comments; the doc's
// discussion and its composer sit at the panel's foot.
test("with the side rails, comments are the metadata rail's Comments tab", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const srv = await mock(page, "notes/long.md", MD + "\n" + "A long paragraph about the plan.\n\n".repeat(60));
  await page.goto("/d/notes/long.md?server=http://axe.test");
  await expect(page.getByRole("heading", { name: "Plan" })).toBeVisible();
  const switcher = page.getByRole("tablist", { name: "Doc panel" });
  await expect(switcher.getByRole("tab", { name: "Info" })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByLabel("Doc details")).toBeVisible();
  // No top bar button and nothing below the doc here.
  await expect(page.getByRole("button", { name: /^Comments/ })).toBeHidden();
  await expect(page.getByRole("region", { name: "Discussion" })).toBeHidden();
  const article = page.locator("article:has(h2#plan)");
  const width = (await article.boundingBox())!.width;
  // The pill switches the rail to Comments; the composer stays at the text.
  await select(page, "first cut on Monday");
  await page.getByRole("button", { name: "Comment", exact: true }).click();
  await expect(switcher.getByRole("tab", { name: /^Comments/ })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByLabel("Doc details")).toBeHidden();
  const form = page.getByRole("form", { name: "New comment" });
  await form.getByRole("textbox", { name: "Comment" }).fill("Why Monday?");
  await form.getByRole("button", { name: "Comment" }).click();
  const panel = page.getByRole("region", { name: "Comments" });
  await expect(panel.locator("[data-comment='1']")).toContainText("Why Monday?");
  await expect(switcher.getByRole("tab", { name: "Comments 1" })).toBeVisible();
  await expect(page.getByRole("complementary", { name: "Comments" })).toHaveCount(0);
  expect((await article.boundingBox())!.width).toBe(width);
  // A doc-level comment: the composer at the panel's foot.
  await panel.getByRole("textbox", { name: "Comment on this doc" }).fill("Add a diagram.");
  await panel.getByRole("button", { name: "Comment", exact: true }).click();
  await expect(panel.locator("[data-comment='2']")).toContainText("Add a diagram.");
  expect(srv.comments[1]).toMatchObject({ kind: "general", anchor: {} });
  await expect(panel.getByRole("button", { name: "Ask a bot" })).toBeVisible();
  // Back to Info; a click on the marked text switches to its thread.
  await switcher.getByRole("tab", { name: "Info" }).click();
  await expect(page.getByLabel("Doc details")).toBeVisible();
  await expect(panel).toHaveCount(0);
  const at = await textBox(page, "first cut on Monday");
  await page.mouse.click(at.x, at.y);
  await expect(panel.locator("[data-comment='1']")).toHaveClass(/active/);
  // The rail stays in view while the doc scrolls.
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await expect.poll(() => page.evaluate(() => scrollY)).toBeGreaterThan(500);
  await expect(switcher).toBeInViewport();
});

// Closing the drawer keeps the reader's place (owner msg #9811: it jumped
// to the top), with its close button and with Esc.
test.describe("closing the drawer on a phone", () => {
  test.use({ ...iPhone, viewport: { width: 390, height: 844 } });
  test("keeps the scroll position", async ({ page }) => {
    await mock(page, "notes/long.md", "A long paragraph about the plan.\n\n".repeat(30) + MD + "A long paragraph about the plan.\n\n".repeat(30));
    await page.goto("/d/notes/long.md?server=http://axe.test");
    await expect(page.getByRole("heading", { name: "Plan" })).toBeVisible();
    // A web font swapping in reflows the text and scroll anchoring moves
    // the page; scroll once the fonts are in.
    await page.evaluate(() => document.fonts.ready);
    await page.evaluate(() => window.scrollTo(0, 1500));
    await expect.poll(() => page.evaluate(() => scrollY)).toBe(1500);
    const drawer = page.getByRole("complementary", { name: "Comments" });
    for (const how of ["button", "escape"]) {
      await page.getByRole("button", { name: /^Comments/ }).tap();
      await expect(drawer).toBeVisible();
      if (how === "button") await drawer.getByRole("button", { name: "Close comments" }).tap();
      else await page.keyboard.press("Escape");
      await expect(drawer).toHaveCount(0);
      await page.waitForTimeout(200);
      expect(await page.evaluate(() => scrollY)).toBe(1500);
    }
  });
});

// A comment's text is the quote's compact size, and its actions are small
// quiet text, not underlined body-size links (owner msg #9809).
test("thread text and actions use the compact scale", async ({ page }) => {
  await page.setViewportSize(NARROW);
  await mock(page, "notes/rollout.md", MD);
  await page.goto("/d/notes/rollout.md?server=http://axe.test");
  await expect(page.getByRole("heading", { name: "Plan" })).toBeVisible();
  await select(page, "first cut on Monday");
  await page.getByRole("button", { name: "Comment", exact: true }).click();
  const form = page.getByRole("form", { name: "New comment" });
  await form.getByRole("textbox", { name: "Comment" }).fill("Why Monday?");
  await form.getByRole("button", { name: "Comment" }).click();
  await expect(form).toHaveCount(0);
  await page.getByRole("button", { name: /^Comments/ }).click();
  const thread = page.getByRole("complementary", { name: "Comments" }).locator("[data-comment='1']");
  const size = (l: ReturnType<typeof page.locator>) => l.evaluate((e) => getComputedStyle(e).fontSize);
  expect(await size(thread.getByText("Why Monday?"))).toBe(await size(thread.locator("blockquote")));
  for (const name of ["Reply", "Resolve", "Delete"]) {
    const b = thread.getByRole("button", { name, exact: true });
    expect(await size(b)).toBe(await size(thread.locator("blockquote")));
    expect(await b.evaluate((e) => getComputedStyle(e).textDecorationLine)).toBe("none");
  }
});

// Existing doc-level comments stay in view after the move (owner #9813):
// they show in the Comments pane on a phone and with the side rails, with
// their actions, and nothing sits below the doc.
for (const [width, height] of [
  [1440, 900],
  [390, 844],
]) {
  test(`an existing doc-level comment shows in the Comments pane (${width}px)`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    const srv = await mock(page, "notes/plain.txt", "Plain words about the plan.\n");
    srv.comments.push({
      id: 9,
      path: "notes/plain.txt",
      version: V,
      kind: "general",
      anchor: {},
      body: "Already here.",
      author: "bot:writer",
      created_at: "2026-12-14T09:30:00Z",
      state: "open",
      updated_at: "2026-12-14T09:30:00Z",
      replies: [],
      placement: { status: "anchored", version: V },
    });
    await page.goto("/d/notes/plain.txt?server=http://axe.test");
    await expect(page.getByText("Plain words about the plan.")).toBeVisible();
    await expect(page.getByText("Already here.")).toBeHidden();
    const pane = await openPane(page);
    const thread = pane.locator("[data-comment='9']");
    await expect(thread).toContainText("Already here.");
    await expect(thread.getByRole("button", { name: "Reply" })).toBeVisible();
    await expect(thread.getByRole("button", { name: "Resolve" })).toBeVisible();
    await expect(pane.getByRole("button", { name: "Ask a bot" })).toBeVisible();
    await expect(page.getByRole("region", { name: "Discussion" })).toHaveCount(0);
  });
}

// A focused comment box draws no focus ring (owner msg #118, task 3674) and
// its edge is never clipped (owner msg #9828): the box sits inside every
// clipping ancestor (a scroller or a clip-path, e.g. the metadata rail) and
// the viewport. The empty text names the chosen filter.
async function edgeClip(box: ReturnType<Page["locator"]>) {
  return box.evaluate((el) => {
    const s = getComputedStyle(el);
    const out = el.getBoundingClientRect();
    const bad: string[] = [];
    if (s.outlineStyle !== "none") bad.push(`ring (${s.outline})`);
    const check = (name: string, c: { left: number; right: number; top: number; bottom: number }) => {
      for (const side of ["left", "top"] as const)
        if (out[side] < c[side] - 0.5) bad.push(`${name} ${side} ${out[side]} < ${c[side]}`);
      for (const side of ["right", "bottom"] as const)
        if (out[side] > c[side] + 0.5) bad.push(`${name} ${side} ${out[side]} > ${c[side]}`);
    };
    check("viewport", { left: 0, top: 0, right: innerWidth, bottom: innerHeight });
    for (let a = el.parentElement; a && a !== document.body; a = a.parentElement) {
      const cs = getComputedStyle(a);
      const scrolls = cs.overflowX !== "visible" || cs.overflowY !== "visible";
      if (!scrolls && cs.clipPath === "none") continue;
      const b = a.getBoundingClientRect();
      const left = b.left + a.clientLeft;
      const top = b.top + a.clientTop;
      // A clip-path inset() clips the border box; a scroller, its padding box.
      const c = scrolls
        ? { left, top, right: left + a.clientWidth, bottom: top + a.clientHeight }
        : { left: b.left, top: b.top, right: b.right, bottom: b.bottom };
      if (!scrolls) {
        const m = /inset\(([^)]*)\)/.exec(cs.clipPath);
        const [t = 0, rt = t, bt = t, l = rt] = (m?.[1].split(/\s+/) ?? []).map((v) => parseFloat(v) || 0);
        c.top += t;
        c.right -= rt;
        c.bottom -= bt;
        c.left += l;
      }
      check(`${a.tagName.toLowerCase()}.${String(a.className).split(" ")[0]}`, c);
    }
    return bad;
  });
}

for (const [width, height] of [
  [1440, 900],
  [1024, 900],
  [390, 844],
]) {
  test(`the focused comment box shows its whole edge and no ring; the empty text names the filter (${width}px)`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height });
    await mock(page, "notes/long.md", MD + "\n" + "A long paragraph about the plan.\n\n".repeat(60));
    await page.goto("/d/notes/long.md?server=http://axe.test");
    await expect(page.getByRole("heading", { name: "Plan" })).toBeVisible();
    const pane = await openPane(page);
    const states = pane.getByRole("tablist", { name: "Comment states" });
    for (const [tab, text] of [
      ["All", "No comments."],
      ["Resolved", "No resolved comments."],
      ["Open", "No open comments."],
    ]) {
      await states.getByRole("tab", { name: tab }).click();
      await expect(pane.getByText(/^No .*comments\.$/)).toHaveText(text);
    }
    const box = pane.getByRole("textbox", { name: "Comment on this doc" });
    await box.focus();
    await expect(box).toBeFocused();
    expect(await edgeClip(box)).toEqual([]);
    // A reply box in a thread, with the doc scrolled (the rail is sticky).
    await box.fill("Add a diagram.");
    await pane.getByRole("button", { name: "Comment", exact: true }).click();
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    await pane.locator("[data-comment='1']").getByRole("button", { name: "Reply" }).click();
    const reply = pane.getByRole("textbox", { name: "Reply" });
    await expect(reply).toBeFocused();
    expect(await edgeClip(reply)).toEqual([]);
    await reply.press("Escape");
    // Every other focusable control in the pane (tabs, buttons), focused
    // from the keyboard (:focus-visible), still without a ring.
    await page.keyboard.press("Shift");
    let stops = 0;
    for (const el of await pane.locator("button:visible, [role=tab]:visible").all()) {
      await el.focus();
      if (!(await el.evaluate((e) => e.matches(":focus-visible")))) continue;
      stops++;
      expect(await edgeClip(el), await el.evaluate((e) => e.outerHTML.slice(0, 80))).toEqual([]);
    }
    expect(stops).toBeGreaterThan(3);
  });
}

// The doc-level box's Comment and Cancel stay in view on a phone (owner msg
// #9830): at the drawer's foot with the doc scrolled to its end, and above
// the on-screen keyboard, which shrinks only the visual viewport (a stand-in
// visualViewport plays the keyboard: Chromium has none).
test.describe("the doc-level box on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 } });
  test("Comment and Cancel stay in view, with and without the keyboard", async ({ page }) => {
    await page.addInitScript(() => {
      const vv = Object.assign(new EventTarget(), {
        width: innerWidth,
        height: innerHeight,
        offsetTop: 0,
        offsetLeft: 0,
        pageTop: 0,
        pageLeft: 0,
        scale: 1,
      });
      Object.defineProperty(window, "visualViewport", { value: vv, configurable: true });
    });
    await mock(page, "notes/long.md", MD + "\n" + "A long paragraph about the plan.\n\n".repeat(60));
    await page.goto("/d/notes/long.md?server=http://axe.test");
    await expect(page.getByRole("heading", { name: "Plan" })).toBeVisible();
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    const pane = await openPane(page);
    const box = pane.getByRole("textbox", { name: "Comment on this doc" });
    await box.click();
    await box.fill("Add a diagram.");
    const buttons = [
      pane.getByRole("button", { name: "Cancel" }),
      pane.getByRole("button", { name: "Comment", exact: true }),
    ];
    for (const b of [box, ...buttons]) await expect(b).toBeInViewport({ ratio: 1 });
    // The keyboard takes the lower 340px; the page under it scrolled 40px.
    const keyboard = { height: 844 - 340, offsetTop: 40 };
    await page.evaluate((k) => {
      Object.assign(window.visualViewport!, k);
      window.visualViewport!.dispatchEvent(new Event("resize"));
    }, keyboard);
    for (const b of [box, ...buttons]) {
      const r = (await b.boundingBox())!;
      expect(r.y).toBeGreaterThanOrEqual(keyboard.offsetTop);
      expect(r.y + r.height).toBeLessThanOrEqual(keyboard.offsetTop + keyboard.height);
    }
    await buttons[1].click();
    await expect(pane.locator("[data-comment='1']")).toContainText("Add a diagram.");
  });
});

// The metadata rail is resizable from its left edge (owner msg #9833): an
// unmarked separator (no line on hover), drag or arrow keys, clamped, the
// width remembered; phones keep their layout.
test("the doc metadata rail resizes from its left edge and keeps its width", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await mock(page, "notes/long.md", MD + "\n" + "A long paragraph about the plan.\n\n".repeat(60));
  await page.goto("/d/notes/long.md?server=http://axe.test");
  await expect(page.getByRole("heading", { name: "Plan" })).toBeVisible();
  const rail = page.getByRole("complementary", { name: "Doc metadata" });
  const sep = page.getByRole("separator", { name: "Resize doc panel" });
  const width = async () => Math.round((await rail.boundingBox())!.width);
  const start = await width();
  expect(start).toBe(240);
  // Unmarked: hovering shows only the col-resize cursor.
  await sep.hover();
  expect(await sep.evaluate((e) => getComputedStyle(e).cursor)).toBe("col-resize");
  expect(await sep.evaluate((e) => getComputedStyle(e, "::after").backgroundColor)).toBe("rgba(0, 0, 0, 0)");
  // Drag 120px to the left.
  const s = (await sep.boundingBox())!;
  await page.mouse.move(s.x + s.width / 2, s.y + 100);
  await page.mouse.down();
  await page.mouse.move(s.x + s.width / 2 - 60, s.y + 100);
  await page.mouse.move(s.x + s.width / 2 - 120, s.y + 100);
  await page.mouse.up();
  expect(await width()).toBe(start + 120);
  // Keys: ArrowRight narrows by 16px; Home and End clamp.
  await sep.focus();
  await page.keyboard.press("ArrowRight");
  expect(await width()).toBe(start + 104);
  await page.keyboard.press("Home");
  expect(await width()).toBe(208);
  await page.keyboard.press("End");
  const widest = await width();
  expect(widest).toBeLessThanOrEqual(600);
  await expect(sep).toHaveAttribute("aria-valuenow", String(widest));
  // The body keeps its minimum and nothing overflows the window.
  const article = (await page.locator("article:has(h2#plan)").boundingBox())!;
  expect(article.width).toBeGreaterThanOrEqual(480);
  expect(article.x + article.width).toBeLessThanOrEqual((await rail.boundingBox())!.x);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(1440);
  // Remembered on the next visit.
  await page.keyboard.press("ArrowRight");
  await page.reload();
  await expect(page.getByRole("heading", { name: "Plan" })).toBeVisible();
  expect(await width()).toBe(widest - 16);
  // No separator without the side rails.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(sep).toBeHidden();
});

// Task 3640: the drawer opens and closes with the task pane's motion, as an
// overlay sliding in from the right edge.
test("the comments drawer slides like the task pane", async ({ page }) => {
  await page.setViewportSize(NARROW);
  await page.clock.install();
  await mock(page, "notes/rollout.md", MD);
  await page.goto("/d/notes/rollout.md?server=http://axe.test");
  await expect(page.getByRole("heading", { name: "Plan" })).toBeVisible();
  await expectSlide(
    page,
    page.locator("#doc-comments-drawer"),
    () => page.getByRole("button", { name: /^Comments/ }).click(),
    () => page.getByRole("button", { name: "Close comments" }).click(),
    "overlay",
  );
});

const highlighted = "function sum(a, b) {\n  const result = a + b;\n\n  return result;\n}\n";
const plain = "  echo '<ready>'\n\n\tfinish";
const samples = `# Examples\n\nBefore\n\n\`\`\`js\n${highlighted}\n\`\`\`\n\n\`\`\`\n${plain}\n\`\`\`\n\nAfter`;

test("code copies preserve source and leave existing comment ranges intact", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const { comments } = await mock(page, "examples.md", samples);
  for (const quote of ["const result = a + b;", "After"]) {
    comments.push({
      id: comments.length + 1, state: "open", replies: [], kind: "line",
      path: "examples.md", version: V, anchor: { quote }, body: "Review", author: "owner",
      created_at: "2026-12-14T10:00:00Z", placement: { status: "anchored", version: V },
    });
  }
  await page.goto("/d/examples.md?server=http://axe.test");
  await expect(page.locator("pre .hljs-keyword").first()).toBeVisible();
  const buttons = page.getByRole("button", { name: "Copy code" });
  await expect(buttons).toHaveCount(2);
  for (const [i, source] of [highlighted, plain].entries()) {
    const button = buttons.nth(i);
    const before = await button.boundingBox();
    await button.press("Enter");
    await expect(button.locator('[data-label="Copied"]')).toHaveAttribute("data-hidden", "false");
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(source);
    expect(await button.boundingBox()).toEqual(before);
  }
  await expect.poll(() => page.evaluate(() =>
    Array.from(CSS.highlights.get("doc-comment") ?? [], String).sort(),
  )).toEqual(["After", "const result = a + b;"]);
  const selection = await page.locator("article").evaluate((article) => {
    getSelection()!.selectAllChildren(article);
    return String(getSelection());
  });
  expect(selection).toContain("After");
  expect(selection).not.toContain("Copy");
  expect(selection).not.toContain("Copied");
});
