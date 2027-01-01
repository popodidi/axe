/**
 * Right-click menus and long links in the built app: a link in a chat, in an
 * HTML doc and in a web page of the browser pane, selected text, text fields,
 * the address of a page that did not load, and a link over the limit. The
 * system menu itself is stood in for: the check reads its items and picks one.
 *
 * Synthetic local fixtures only: `https://github.com` is answered by the test.
 * Headless Linux: `xvfb-run -a`. With AXE_RC_GALLERY_DIR it keeps pictures of
 * the real menus instead (they are the system's, drawn over the window).
 */
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { LocalAxe } from "./axe-server";
import { dismissOffer } from "./dismiss-offer";
import { reached } from "./frame-pointer";
import { gallery, galleryArgs } from "./gallery";
import { SystemMenu, WORDS, middle } from "./system-menu";

const LONG = "https://github.com/popodidi/axe/compare?q=1%262&body=".padEnd(4800, "x");
const OVER = "https://github.com/popodidi/axe/compare?body=".padEnd(9000, "x");
const WRITTEN = "https://github.com/文件?a=1%26b";
const DEAD = `http://127.0.0.1:9/${"long/".repeat(400)}end?a=%26`;

const axe = new LocalAxe();
let app: ElectronApplication;
let page: Page;
let sys: SystemMenu;


test.beforeAll(async () => {
  await axe.start();
  axe.cli("bot", "add", "cos");
  const chat = await axe.api<{ id: number }>("POST", "/api/chats/pair", { with: "cos" });
  const html = join(axe.dir, "notes.html");
  writeFileSync(html, `<!doctype html><title>Notes</title><h1>Release notes</h1><p>Read <a id="there" href="${WRITTEN}">the changes</a>.</p>`);
  axe.cli("doc", "set", "guides/notes.html", html);
  const text = [
    `[Compare the branches](${LONG}) before the review.`,
    `The notes are in [this file](${WRITTEN}) and in [the guide](doc:guides/notes.html).`,
    `This one is too long to open: [the whole form](${OVER}). And [a page that is down](${DEAD}).`,
  ].join("\n\n");
  axe.cliAs({ AXE_ACTOR: "bot:cos" }, "chat", "send", String(chat.id), "--long", text);
  app = await electron.launch({
    args: [resolve(import.meta.dirname, "../.."), ...(process.platform === "linux" ? ["--no-sandbox"] : []), ...galleryArgs],
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: join(axe.dir, "desktop-home"),
      DISPLAY: process.env.DISPLAY ?? "",
      XAUTHORITY: process.env.XAUTHORITY ?? "",
      AXE_SERVER: axe.url,
      AXE_TOKEN_FILE: join(axe.dir, "no-token"),
      AXE_DESKTOP_USER_DATA: mkdtempSync(join(tmpdir(), "axe-link-menu-userdata-")),
      AXE_DESKTOP_TEST_HOOKS: "1",
    },
  });
  page = await app.firstWindow();
  await expect(page.getByRole("button", { name: "Switch chat (current: cos)" })).toBeVisible({ timeout: 30_000 });
  await dismissOffer(app);
  sys = new SystemMenu(app, page);
  await sys.standIn();
  await app.evaluate(({ app: a }) => {
    a.on("session-created", (ses) =>
      ses.protocol.handle("https", (req) => {
        const words = `<!doctype html><title>Compare</title><body style="font:16px system-ui;margin:32px"><h1>Compare</h1><p><a href="${"/popodidi/axe/issues?q=%26"}">All issues</a></p><p id="length">${req.url.length}</p>`;
        return new Response(words, { headers: { "content-type": "text/html; charset=utf-8" } });
      }),
    );
  });
});

test.afterAll(async () => {
  await app?.close();
  axe.stop();
});

const LINK = ["Open", "Open in canvas", "Open in browser", "-", "Copy link"];
const chatLink = (name: string) => page.getByRole("link", { name });
const rightClick = (name: string) => chatLink(name).click({ button: "right" });
const closePreview = async () => {
  await page.getByTestId("preview-close").click();
  await expect(page.getByTestId("preview-modal")).toHaveCount(0);
};

test("a chat link's menu copies the address as written and opens it", async () => {
  await sys.menu(() => rightClick("this file"), LINK, "Copy link");
  await expect.poll(sys.text).toBe(WRITTEN);
  await sys.menu(() => rightClick("Compare the branches"), LINK, "Open in browser");
  await expect.poll(sys.outside).toEqual([LONG]);
  await sys.menu(() => rightClick("the guide"), LINK, "Open in canvas");
  await expect(page.locator('[data-widget-id="axe.doc"]')).toHaveCount(1);
  await page.locator('[data-widget-id="axe.doc"]').getByRole("button", { name: /^Close/ }).first().click();
  await sys.menu(() => rightClick("the guide"), LINK, "Copy link");
  await expect.poll(sys.text).toBe(`${axe.url}/d/guides/notes.html`);
  await sys.screenshot("menu-link-chat", () => rightClick("Compare the branches"), await middle(chatLink("Compare the branches")));
});

test("selected text copies, and the message field cuts, copies and pastes", async () => {
  const words = page.getByText("This one is too long");
  await words.dblclick({ position: { x: 5, y: 8 } });
  await sys.menu(() => words.click({ button: "right", position: { x: 5, y: 8 } }), WORDS, "Copy");
  await expect.poll(async () => (await sys.text()).trim()).toBe("This");
  const field = page.locator("[data-composer-input]").first();
  await field.click();
  await app.evaluate(({ clipboard: c }) => c.writeText("pasted words"));
  await sys.menu(() => field.click({ button: "right" }), ["(Cut)", "(Copy)", "Paste", "Select all"], "Paste");
  await expect(field).toContainText("pasted words");
  await field.press(process.platform === "darwin" ? "Meta+A" : "Control+A");
  await field.press("Backspace");
});

test("a 4,800-character link opens in the preview and in a pane, whose page has the menu too", async () => {
  await chatLink("Compare the branches").click();
  await expect.poll(() => sys.inPage(`document.querySelector("#length").textContent`), { timeout: 15_000 }).toBe("4800");
  await expect(page.getByTestId(/^browser-(blocked|refused|error)-/)).toHaveCount(0);
  await gallery(app, page, "long-link-preview");
  await page.getByTestId("preview-open-pane").click();
  await expect(page.locator('[data-widget-id="axe.browser"]')).toHaveCount(1);
  await expect.poll(() => sys.inPage(`document.querySelector("#length").textContent`), { timeout: 15_000 }).toBe("4800");

  await sys.menu(() => sys.rightClickInPage("a"), LINK, "Copy link");
  await expect.poll(sys.text).toBe("https://github.com/popodidi/axe/issues?q=%26");
  await sys.screenshot("menu-link-pane", () => sys.rightClickInPage("a"), await sys.inWindow("a"));
  await sys.menu(() => sys.rightClickInPage("a"), LINK, "Open");
  await expect.poll(() => sys.inPage("location.href")).toBe("https://github.com/popodidi/axe/issues?q=%26");
});

test("a link in an HTML doc has the menu", async () => {
  await chatLink("the guide").click();
  const link = page.getByTestId("preview-modal").frameLocator("iframe").getByRole("link", { name: "the changes" });
  await expect(link).toBeVisible({ timeout: 15_000 });
  await reached(link);
  await sys.menu(() => link.click({ button: "right" }), LINK, "Copy link");
  await expect.poll(sys.text).toBe(WRITTEN);
  await sys.screenshot("menu-link-doc", () => link.click({ button: "right" }), await middle(link));
  await closePreview();
});

test("the address of a page that did not load copies whole", async () => {
  await chatLink("a page that is down").click();
  const card = page.getByTestId("preview-modal").getByTestId(/^browser-error-/);
  await expect(card).toBeVisible({ timeout: 15_000 });
  await gallery(app, page, "page-down");
  // The menu offers Paste only with something to paste.
  await app.evaluate(({ clipboard: c }) => c.writeText("pasted words"));
  const address = page.getByTestId("preview-modal").getByRole("textbox", { name: "Address" });
  await sys.menu(() => address.click({ button: "right" }), ["Cut", "Copy", "Paste", "Select all"], "Copy");
  await expect.poll(sys.text).toBe(DEAD);
  await app.evaluate(({ clipboard: c }) => c.writeText(""));
  await card.getByRole("button", { name: "Copy link" }).click();
  await expect.poll(sys.text).toBe(DEAD);
  await closePreview();
});

test("a link over the limit says so in plain words and copies", async () => {
  await chatLink("the whole form").click();
  const card = page.getByTestId("preview-modal").getByTestId(/^browser-refused-/);
  await expect(card).toContainText("This link is longer than 8,192 characters");
  await expect(page.locator("body")).not.toContainText("a string of at most");
  await gallery(app, page, "refused-preview");
  await card.getByRole("button", { name: "Copy link" }).click();
  await expect.poll(sys.text).toBe(OVER);
  await closePreview();

  const opened = (await sys.outside()).length;
  await sys.menu(() => rightClick("the whole form"), LINK, "Open in browser");
  await expect(card).toContainText("This link is longer than 8,192 characters");
  await closePreview();
  // This one Axe opens itself, but never hands to the browser.
  await sys.menu(() => rightClick("a page that is down"), LINK, "Open in browser");
  const toast = page.locator('[data-kind="error"]', { hasText: "Could not open in your browser" });
  await expect(toast).toContainText("only https links");
  await gallery(app, page, "refused-toast");
  await toast.getByText("Copy link").click();
  await expect.poll(sys.text).toBe(DEAD);
  expect(await sys.outside()).toHaveLength(opened);
});
