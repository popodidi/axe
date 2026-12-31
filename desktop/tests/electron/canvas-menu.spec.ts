/**
 * Right-click on a canvas tab, a pane's header, an empty place of a web page,
 * and text of the built app: each menu's items, and that a pick does what the
 * button does. On macOS also the system's spelling suggestions, for real.
 *
 * Synthetic local fixtures only: `https://example.com` is answered by the
 * test. Headless Linux: `xvfb-run -a`. The menu is stood in for (system-menu.ts).
 */
import { _electron as electron, expect, test, type ElectronApplication, type Locator, type Page } from "@playwright/test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { LocalAxe } from "./axe-server";
import { dismissOffer } from "./dismiss-offer";
import { galleryArgs } from "./gallery";
import { FIELD, MAC, SystemMenu, middle } from "./system-menu";

const WINDOW = ["Open in new window", "-"];
const PIN = ["Pin to phone", "-"];
const pane = (zoom: string, more: string[] = []) => ["Split right", "Split down", zoom, "-", ...more, "Close"];

const axe = new LocalAxe();
let app: ElectronApplication;
let page: Page;
let sys: SystemMenu;

test.beforeAll(async () => {
  await axe.start();
  axe.cli("bot", "add", "cos");
  const chat = await axe.api<{ id: number }>("POST", "/api/chats/pair", { with: "cos" });
  const notes = join(axe.dir, "release.md");
  writeFileSync(notes, "# Release plan\n\nThe next version ships on Thursday.\n");
  axe.cli("doc", "set", "guides/release.md", notes);
  axe.cliAs({ AXE_ACTOR: "bot:cos" }, "chat", "send", String(chat.id), "The plan is in [the guide](doc:guides/release.md), and the numbers on [the status page](https://example.com/status).");
  app = await electron.launch({
    args: [resolve(import.meta.dirname, "../.."), ...(process.platform === "linux" ? ["--no-sandbox"] : []), ...galleryArgs],
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: join(axe.dir, "desktop-home"),
      DISPLAY: process.env.DISPLAY ?? "",
      XAUTHORITY: process.env.XAUTHORITY ?? "",
      AXE_SERVER: axe.url,
      AXE_TOKEN_FILE: join(axe.dir, "no-token"),
      AXE_DESKTOP_USER_DATA: mkdtempSync(join(tmpdir(), "axe-canvas-menu-userdata-")),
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
        const title = new URL(req.url).pathname.slice(1);
        const words = `<!doctype html><title>${title}</title><body style="font:16px system-ui;margin:32px;min-height:400px"><h1>${title}</h1><p>All systems work.</p><p><a href="/history">Past incidents</a></p><div id="empty" style="height:120px"></div>`;
        return new Response(words, { headers: { "content-type": "text/html; charset=utf-8" } });
      }),
    );
  });
});

test.afterAll(async () => {
  await app?.close();
  axe.stop();
});

const right = (at: Locator) => () => at.click({ button: "right" });
const link = (name: string) => page.getByRole("link", { name });
const box = (widget: string) => page.locator(`[data-widget-id="${widget}"]`);
/** The name in a pane's header, clear of its buttons. */
const header = (widget: string) => box(widget).getByTestId(/^pane-header-/);
const onHeader = (widget: string) => () => header(widget).click({ button: "right", position: { x: 12, y: 12 } });

test("a pane's header has its buttons' actions", async () => {
  await sys.menu(right(link("the guide")), ["Open", "Open in canvas", "Open in browser", "-", "Copy link"], "Open in canvas");
  await expect(box("axe.doc")).toHaveCount(1);
  // The list of pins comes from the server, a moment after the pane.
  await expect.poll(() => sys.labelsAfter(onHeader("axe.doc"))).toContain("Pin to phone");
  await sys.menu(onHeader("axe.doc"), pane("Zoom", PIN), "Zoom");
  await expect(box("axe.doc")).toHaveAttribute("data-zoomed", "");
  await sys.menu(onHeader("axe.doc"), pane("Restore split layout", PIN), "Restore split layout");
  await expect(box("axe.doc")).not.toHaveAttribute("data-zoomed", "");
  await sys.screenshot("menu-pane-doc", onHeader("axe.doc"), await middle(header("axe.doc")));

  await sys.menu(onHeader("axe.doc"), pane("Zoom", PIN), "Split right");
  const search = page.getByTestId("cmdk");
  await expect(search).toBeVisible();
  await page.keyboard.type("services");
  await search.getByRole("option", { name: /^Services/ }).first().click();
  await expect(box("axe.services")).toHaveCount(1);
  await sys.screenshot("menu-pane-window", onHeader("axe.services"), await middle(header("axe.services")));
  await sys.menu(onHeader("axe.services"), pane("Zoom", [...WINDOW, ...PIN]), "Open in new window");
  await expect.poll(() => app.windows().length).toBe(2);
  await app.windows()[1]!.close();
  const pins = async () => (await axe.api<{ pins: { item: string }[] }>("GET", "/api/pins")).pins.map((p) => p.item);
  await sys.menu(onHeader("axe.services"), pane("Zoom", [...WINDOW, ...PIN]), "Pin to phone");
  await expect.poll(pins).toEqual(["widget:axe.pulse", "widget:axe.services"]);
  await expect.poll(() => sys.labelsAfter(onHeader("axe.services"))).toContain("Unpin from phone");
  await sys.menu(onHeader("axe.services"), pane("Zoom", [...WINDOW, "Unpin from phone", "-"]), "Unpin from phone");
  await expect.poll(pins).toEqual(["widget:axe.pulse"]);
  await expect.poll(() => sys.labelsAfter(onHeader("axe.services"))).toContain("Pin to phone");
  await sys.menu(onHeader("axe.services"), pane("Zoom", [...WINDOW, ...PIN]), "Close");
  await expect(box("axe.services")).toHaveCount(0);
});

test("an empty place of a web page goes back, forward and reloads", async () => {
  await sys.menu(right(link("the status page")), ["Open", "Open in canvas", "Open in browser", "-", "Copy link"], "Open in canvas");
  const at = () => sys.inPage("location.pathname").catch(() => null);
  await expect.poll(at, { timeout: 15_000 }).toBe("/status");
  const empty = () => sys.rightClickInPage("#empty");
  await sys.menu(empty, ["Reload"]);
  // No Copy of the link macOS selects under the press.
  await sys.menu(() => sys.rightClickInPage("a"), ["Open", "Open in canvas", "Open in browser", "-", "Copy link"], "Open");
  await expect.poll(at).toBe("/history");
  await sys.menu(empty, ["Back", "Reload"], "Back");
  await expect.poll(at).toBe("/status");
  await sys.menu(empty, ["Forward", "Reload"], "Forward");
  await expect.poll(at).toBe("/history");
  await sys.inPage("void (window.kept = true)");
  await sys.menu(empty, ["Back", "Reload"], "Reload");
  await expect.poll(() => sys.inPage("[document.readyState, window.kept ?? null].join()").catch(() => null)).toBe("complete,");
  await sys.screenshot("menu-web-page", empty, await sys.inWindow("#empty"));
  await sys.menu(onHeader("axe.browser"), pane("Zoom"), "Close");
  await expect(box("axe.browser")).toHaveCount(0);
});

test("a canvas tab renames and closes", async () => {
  await expect(box("axe.doc")).toHaveCount(1);
  await link("the status page").click({ modifiers: [MAC ? "Meta" : "Control", "Shift"] });
  const tabs = page.getByRole("tablist", { name: "Canvas tabs" }).getByRole("tab");
  await expect(tabs).toHaveCount(2);
  await sys.menu(right(tabs.first()), ["Rename", "-", "Close"], "Rename");
  const field = page.getByRole("textbox", { name: "Rename tab" });
  await expect(field).toBeFocused();
  await field.fill("Plans");
  await field.press("Enter");
  await expect(tabs.first()).toContainText("Plans");
  await sys.screenshot("menu-tab", right(tabs.first()), await middle(tabs.first()));
  await sys.menu(right(tabs.last()), ["Rename", "-", "Close"], "Close");
  await expect(tabs).toHaveCount(0);
});

test("a row of the search has the menu of what it opens", async () => {
  await page.keyboard.press(MAC ? "Meta+K" : "Control+K");
  const search = page.getByTestId("cmdk");
  await expect(search).toBeVisible();
  await page.keyboard.type("release");
  const row = search.locator('[data-resource-ref="doc:guides/release.md"]');
  const items = ["Open", "Open in canvas", "Open in browser", "-", "Copy link"];
  await sys.menu(right(row), items, "Copy link");
  await expect.poll(sys.text).toBe(`${axe.url}/d/guides/release.md`);
  await sys.screenshot("menu-search-row", right(row), await middle(row));
  await sys.menu(right(row), items, "Open");
  await expect(page.getByTestId("preview-modal")).toContainText("Release plan");
  await expect(search).toHaveCount(0);
  await page.getByTestId("preview-close").click();
});

test("a text field selects all, and only fields of prose check spelling", async () => {
  const field = page.locator("[data-composer-input]").first();
  await field.click();
  await page.keyboard.type("Ship the relase notes");
  await app.evaluate(({ clipboard }) => clipboard.writeText("words"));
  // Beside the misspelled word: macOS selects the one that is there.
  const beside = () => field.click({ button: "right", position: { x: 8, y: 8 } });
  const { x, y } = (await field.boundingBox())!;
  await sys.screenshot("menu-text-field", beside, [x + 8, y + 8]);
  await sys.menu(beside, FIELD, "Select all");
  await expect.poll(() => page.evaluate(() => String(getSelection()))).toBe("Ship the relase notes");
  const checked = await page.evaluate(() => {
    const plain = document.body.appendChild(document.createElement("input"));
    const spelled = [document.querySelector<HTMLElement>("[data-composer-input]")!, plain].map((e) => e.spellcheck);
    plain.remove();
    return spelled;
  });
  expect(checked).toEqual([true, false]);
});

test("on the Mac a misspelled word has suggestions, and a pick replaces it", async () => {
  test.skip(!MAC, "the system's own checker");
  const words = page.getByText("The next version ships on Thursday.");
  const { x: left, y: top } = (await words.boundingBox())!;
  await sys.screenshot("menu-look-up", () => words.click({ button: "right", position: { x: 45, y: 8 } }), [left + 45, top + 8]);
  const field = page.locator("[data-composer-input]").first();
  await field.press("ControlOrMeta+a");
  // At a person's pace: words that come all at once are not checked.
  await page.keyboard.type("Ship the relase notes ", { delay: 50 });
  const at = () =>
    page.evaluate((): [number, number] => {
      const text = document.createTreeWalker(document.querySelector("[data-composer-input]")!, NodeFilter.SHOW_TEXT).nextNode()!;
      const range = document.createRange();
      const from = text.textContent!.indexOf("relase");
      range.setStart(text, from);
      range.setEnd(text, from + 6);
      const r = range.getBoundingClientRect();
      return [r.x + r.width / 2, r.y + r.height / 2];
    });
  const onWord = async () => page.mouse.click(...(await at()), { button: "right" });
  // The word is checked a moment after it is written.
  await expect(async () => expect(await sys.labelsAfter(onWord)).toContain("release")).toPass({ timeout: 20_000 });
  const items = (await sys.labels())!;
  expect(items.slice(items.indexOf("-"))).toEqual(["-", "Cut", "Copy", "Paste", "Select all"]);
  await sys.screenshot("menu-spelling", onWord, await at());
  await sys.menu(onWord, items, "release");
  await expect(field).toHaveText("Ship the release notes");
  // The same word in a field that does not ask for it, as an address or a key.
  await page.evaluate(() => {
    const plain = document.body.appendChild(document.createElement("input"));
    plain.id = "plain";
    plain.style.cssText = "position:fixed;top:60px;left:20px;width:200px;z-index:9999";
  });
  await page.locator("#plain").click();
  await page.keyboard.type("relase notes ", { delay: 50 });
  await page.waitForTimeout(3000);
  await sys.menu(() => page.locator("#plain").click({ button: "right", position: { x: 15, y: 8 } }), FIELD);
});
