import { _electron as electron, expect, test, type Locator, type Page } from "@playwright/test";
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { LocalAxe } from "./axe-server";
import { dismissOffer } from "./dismiss-offer";

const path = "notes/launch.md";
const axe = new LocalAxe();
test.afterAll(() => axe.stop());

async function compose(page: Page, index: number, body: string) {
  const text = page.locator("article strong").nth(index);
  await text.evaluate((el) => {
    const r = document.createRange();
    r.selectNodeContents(el);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(r);
    el.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
  });
  await page.getByRole("button", { name: "Comment", exact: true }).click();
  const form = page.getByRole("form", { name: "New comment" });
  await form.getByRole("textbox").fill(body);
  return form;
}

async function post(form: Locator) {
  await form.getByRole("button", { name: "Comment" }).click();
  await expect(form).toHaveCount(0);
}

async function marks(page: Page) {
  return page.evaluate(() => {
    const targets = [...document.querySelectorAll("article strong")];
    return ["doc-comment", "doc-comment-active"].flatMap((key) =>
      [...(CSS.highlights.get(key) ?? [])].map((r) => targets.findIndex((el) => el.contains(r.startContainer))),
    ).sort();
  });
}

test("Desktop and the portal place the same quotes and share the review", async () => {
  await axe.start();
  axe.cli("bot", "add", "writer");
  const file = join(axe.dir, "launch.md");
  writeFileSync(file, "# Early draft\n\nPreview layout.\n");
  axe.cli("doc", "set", path, file);
  writeFileSync(file, "# Launch plan\n\n## Preview\n\nCheck **版面** before the preview.\n\n## Release\n\nVerify **版面** after publishing.\n");
  axe.cli("doc", "set", path, file);
  const chat = await axe.api<{ id: number }>("POST", "/api/chats/pair", { with: "writer" });
  await axe.api("POST", `/api/chats/${chat.id}/messages`, { text: `Review doc:${path}`, client: "test" });
  const app = await electron.launch({
    args: [resolve(import.meta.dirname, "../.."), ...(process.platform === "linux" ? ["--no-sandbox"] : [])],
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: join(axe.dir, "desktop-home"),
      DISPLAY: process.env.DISPLAY ?? "", XAUTHORITY: process.env.XAUTHORITY ?? "",
      AXE_SERVER: axe.url, AXE_TOKEN_FILE: join(axe.dir, "no-token"),
      AXE_DESKTOP_USER_DATA: join(axe.dir, "user-data"), AXE_DESKTOP_TEST_HOOKS: "1",
    },
  });
  try {
    const page = await app.firstWindow();
    page.setDefaultTimeout(10000);
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setSize(1440, 900));
    await dismissOffer(app);
    await page.getByRole("button", { name: /notes\/launch.md|Launch plan/ }).first().click({
      modifiers: [process.platform === "darwin" ? "Meta" : "Control"],
    });
    await page.mouse.move(2, 2);
    const form = await compose(page, 1, "Check the release layout.");
    await page.getByRole("tab", { name: "Info" }).click();
    const original = await page.getByRole("list", { name: "Doc history" }).getByRole("button").first().getAttribute("title");
    await page.getByRole("list", { name: "Doc history" }).getByRole("button").last().click();
    await expect(page.getByRole("heading", { name: "Early draft" })).toBeVisible();
    await expect(form.getByRole("textbox")).toHaveValue("Check the release layout.");
    await expect(form.locator("blockquote")).toHaveText("版面");
    await post(form);
    const saved = await axe.api<{ comments: { version: string }[] }>("GET", `/api/docs/comments?path=${path}`);
    expect(saved.comments[0]?.version).toBe(original);
    await page.getByRole("button", { name: "Current version" }).click();
    await expect.poll(() => marks(page)).toEqual([1]);
    // A second Chromium window, without Desktop's preload, loads the real portal.
    const opened = app.waitForEvent("window");
    await app.evaluate(async ({ BrowserWindow }, url) => {
      const win = new BrowserWindow({ width: 1440, height: 900, show: false, webPreferences: { sandbox: true, partition: "portal-test", backgroundThrottling: false } });
      await win.loadURL(url);
    }, `${axe.url}/d/${path}`);
    const portal = await opened;
    await expect.poll(() => marks(portal)).toEqual([1]);
    await post(await compose(portal, 0, "Check the preview too."));
    await expect.poll(() => marks(page), { timeout: 10000 }).toEqual([0, 1]);
    await portal.close();
    await page.getByRole("tab", { name: "Info" }).click();
    await page.locator("article strong").nth(1).click();
    const thread = page.locator('[data-comment="1"]:visible');
    await thread.getByRole("button", { name: /Show in document/ }).press("Enter");
    await thread.getByRole("button", { name: "Reply" }).click();
    await thread.getByRole("textbox").fill("Looks good.");
    await thread.getByRole("button", { name: "Reply" }).click();
    await expect(thread).toContainText("Looks good.");
    await thread.getByRole("button", { name: "Resolve" }).click();
    await expect(thread).toHaveCount(0);
    await page.getByRole("tab", { name: "Resolved" }).click();
    await thread.getByRole("button", { name: "Reopen" }).click();
    await page.getByRole("tab", { name: "Open", exact: true }).click();
    await expect(thread).toBeVisible();
    await page.getByRole("textbox", { name: "Comment on this doc" }).fill("Add a checklist.");
    await page.getByRole("button", { name: "Comment", exact: true }).click();
    await expect(page.locator("[data-comment]").getByText("Add a checklist.")).toBeVisible();
    await page.getByRole("button", { name: "Ask a bot" }).click();
    const dialog = page.getByRole("dialog", { name: "Ask a bot" });
    await dialog.getByRole("combobox").click();
    await page.getByRole("option", { name: "writer" }).click();
    await expect(dialog.getByRole("textbox")).toHaveValue(/3 open/);
    await dialog.getByRole("textbox").fill("Review the checklist.");
    await dialog.getByRole("button", { name: "Send to writer" }).click();
    await expect(dialog.getByRole("status")).toContainText("Sent to writer");
    await page.keyboard.press("Escape");
    await thread.getByRole("button", { name: "Delete", exact: true }).click();
    await page.getByRole("alertdialog").getByRole("button", { name: "Delete" }).click();
    await expect(thread).toHaveCount(0);
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setSize(820, 800));
    await page.getByRole("button", { name: /^Comments/ }).click();
    const drawer = page.getByRole("complementary", { name: "Comments" });
    await expect(drawer).not.toHaveAttribute("data-phase", /./);
    // Inside its pane, never over the window.
    const pane = await page.locator('[data-widget-id="axe.doc"]').boundingBox();
    await expect.poll(async () => {
      const box = await drawer.boundingBox();
      return box!.x >= pane!.x - 1 && box!.y > pane!.y && box!.x + box!.width <= pane!.x + pane!.width + 1 && box!.y + box!.height <= pane!.y + pane!.height + 1;
    }).toBe(true);
    await drawer.getByRole("textbox").fill("Keep this draft.");
    await drawer.getByRole("button", { name: "Close comments" }).click();
    await expect(drawer).toHaveCount(0);
    await page.getByRole("button", { name: /^Comments/ }).click();
    await expect(drawer.getByRole("textbox")).toHaveValue("Keep this draft.");
  } finally {
    await app.close();
  }
});
