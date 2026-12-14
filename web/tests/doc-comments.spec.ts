import { test, expect, devices, type Page, type Route } from "@playwright/test";

// Doc comments on the doc page (components/dashboard/doc-comments.tsx; store
// doc harvis/docs/decisions/axe-doc-comments.md option A): a Markdown
// selection takes an inline comment, every doc takes bottom comments, the
// review drawer lists threads by state, and Ask a bot sends one wake to a
// bot the owner sees and may change. A small in-memory server stands in for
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
        author: "owner",
        created_at: "2026-12-14T10:00:00Z",
        state: "open",
        updated_at: "2026-12-14T10:00:00Z",
        replies: [],
        placement: { status: "anchored", version: V },
      };
      comments.push(c);
      return json(c, 201);
    }
    const m = p.match(/^\/api\/docs\/comments\/(\d+)\/(reply|resolve|reopen)$/);
    if (m) {
      const c = comments.find((x) => x.id === Number(m[1]))!;
      const b = body();
      if (m[2] !== "reply") c.state = m[2] === "resolve" ? "resolved" : "open";
      c.replies.push({
        id: next++,
        kind: m[2],
        author: "owner",
        body: b.body || b.note || "",
        created_at: "2026-12-14T10:05:00Z",
      });
      return json(c);
    }
    const w = p.match(/^\/api\/bots\/([^/]+)\/wakes$/);
    if (w && req.method() === "POST") {
      wakes.push({ bot: w[1], body: body() });
      return json({ wake: 7, due_at: "2026-12-14T10:06:00Z" }, 201);
    }
    return route.fallback();
  });
  return { comments, wakes };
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

test("a Markdown selection takes a comment; the drawer threads it", async ({ page }) => {
  const srv = await mock(page, "notes/rollout.md", MD);
  await page.goto("/d/notes/rollout.md?server=http://axe.test");
  await expect(page.getByRole("heading", { name: "Plan" })).toBeVisible();
  await select(page, "first cut on Monday");
  await page.getByRole("button", { name: "Comment", exact: true }).click();
  const form = page.getByRole("form", { name: "New comment" });
  await expect(form.locator("blockquote")).toHaveText("first cut on Monday");
  await form.getByRole("textbox", { name: "Comment" }).fill("Why Monday?");
  await form.getByRole("button", { name: "Comment" }).click();
  // Saved with its quote, context and section, and opened in the drawer.
  expect(srv.comments[0].anchor).toMatchObject({
    quote: "first cut on Monday",
    prefix: expect.stringContaining("We ship the"),
    section: { id: "plan", text: "Plan" },
  });
  const drawer = page.getByRole("complementary", { name: "Comments" });
  await expect(drawer).toBeVisible();
  await expect(drawer.locator("[data-comment='1']")).toContainText("Why Monday?");
  await expect(page.getByRole("button", { name: /^Comments\s*1$/ })).toBeVisible();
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

test("other docs take comments below them only", async ({ page }) => {
  const srv = await mock(page, "notes/plain.txt", "Plain words about the plan.\n");
  await page.goto("/d/notes/plain.txt?server=http://axe.test");
  await expect(page.getByText("Plain words about the plan.")).toBeVisible();
  await select(page, "Plain words");
  await expect(page.getByRole("button", { name: "Comment", exact: true })).toHaveCount(0);
  const discussion = page.getByRole("region", { name: "Discussion" });
  await discussion.getByRole("button", { name: "Add a comment on this doc…" }).click();
  await discussion.getByRole("textbox", { name: "Comment on this doc" }).fill("Needs a date.");
  await discussion.getByRole("button", { name: "Comment" }).click();
  await expect(discussion).toContainText("Needs a date.");
  expect(srv.comments[0]).toMatchObject({ kind: "general", anchor: {} });
});

test("Ask a bot shows its target, lets the owner change it, and sends one wake", async ({ page }) => {
  const srv = await mock(page, "notes/rollout.md", MD);
  await page.goto("/d/notes/rollout.md?server=http://axe.test");
  const discussion = page.getByRole("region", { name: "Discussion" });
  await expect(discussion.getByRole("button", { name: "Ask a bot" })).toHaveCount(0);
  await discussion.getByRole("button", { name: "Add a comment on this doc…" }).click();
  await discussion.getByRole("textbox", { name: "Comment on this doc" }).fill("Add a diagram.");
  await discussion.getByRole("button", { name: "Comment" }).click();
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
      body: { now: true, note: "Please add the diagram.", client: "axe_control_plane" },
    },
  ]);
});

test("Ask a bot names no bot when no bot wrote the doc", async ({ page }) => {
  await mock(page, "notes/rollout.md", MD, "owner");
  await page.goto("/d/notes/rollout.md?server=http://axe.test");
  const discussion = page.getByRole("region", { name: "Discussion" });
  await discussion.getByRole("button", { name: "Add a comment on this doc…" }).click();
  await discussion.getByRole("textbox", { name: "Comment on this doc" }).fill("x");
  await discussion.getByRole("button", { name: "Comment" }).click();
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
    await expect(page.getByRole("complementary", { name: "Comments" }).locator("[data-comment='1']")).toContainText(
      "Which Monday?",
    );
    expect(srv.comments[0].anchor).toMatchObject({ quote: "ship the first cut on Monday" });
  });
});
