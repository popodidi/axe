/**
 * Find (⌘F) in the built app where the text is not the app's own page: a real
 * shell's scrollback, and a stored HTML page in its sandboxed frame, also one
 * whose script sends false find messages.
 *
 * Synthetic local fixtures only. On headless Linux run under `xvfb-run -a`.
 * AXE_RC_GALLERY_DIR keeps pictures in both themes.
 */
import { _electron as electron, expect, test, type ElectronApplication, type Locator, type Page } from "@playwright/test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { axeBinary, LocalAxe } from "./axe-server";
import { dismissOffer } from "./dismiss-offer";
import { gallery, galleryArgs } from "./gallery";

const MAC = process.platform === "darwin";
const MOD = MAC ? "Meta" : "Control";
/** Opens find from inside a shell, which has every Ctrl key where there is no ⌘. */
const SHELL_FIND = MAC ? "Meta+f" : "Control+Shift+F";
const axe = new LocalAxe();
let app: ElectronApplication;
let page: Page;

const G = "\x1b[32m", R = "\x1b[31m", D = "\x1b[90m", N = "\x1b[0m";
const TESTS = `${G}~/site${N} $ npm test

${D}> site@2.4.0 test
> vitest run${N}

 ${G}✓${N} tests/links.test.ts (18 tests) 41ms
 ${R}✗${N} tests/search.test.ts (9 tests | ${R}1 failed${N}) 63ms
   ${R}Error: timeout after 5000ms waiting for index${N}
     at waitForIndex (src/search.ts:88:11)
 ${G}✓${N} tests/theme.test.ts (12 tests) 22ms

 Test Files  ${R}1 failed${N} | 2 passed (3)
      Tests  ${R}1 failed${N} | 38 passed (39)

${G}~/site${N} $ grep -rn "timeout" src
src/search.ts:14:const timeout = 5000;
src/search.ts:88:  throw new Error(\`timeout after \${timeout}ms\`);
src/fetch.ts:31:  signal: AbortSignal.timeout(10_000),

`;
const PAGE = (title: string, first = "") => `<!doctype html><html><head><title>${title}</title><style>
body{margin:0;padding:32px;font:16px/1.6 system-ui;background:#f4f1ea;color:#2a2622}pre{overflow:auto;background:#e8e2d5;padding:12px}</style></head><body>
<h1>${title}</h1>${first}<p>The heron stands still for an <b>ho</b>ur. A second Heron arrives at noon.</p>
<p hidden>A hidden heron.</p><details><summary>More</summary><p>A heron in a closed part.</p></details>
${"<p>Nothing but reeds and water, all afternoon.</p>".repeat(60)}
<pre>${"wide ".repeat(80)}heron at the end</pre><p>Far below, the last heron leaves.</p></body></html>`;

/** Elements whose names hide what a script reads from a form or the document; and words over two lines. */
const SHADOW = `<form id="f"><input name="nextSibling"><input name="firstChild"><input name="parentElement"><input name="nodeType"><input name="localName"><input name="scrollHeight"><input name="scrollTo">
<p>A grey
      crane</p></form><img name="body" alt=""><img name="createRange" alt=""><img name="scrollingElement" alt=""><img name="adoptedStyleSheets" alt="">`;

function rc(...args: string[]) {
  const r = spawnSync(axeBinary(), ["rc", ...args], { env: { HOME: join(axe.dir, "home"), PATH: "/usr/bin:/bin", AXE_SERVER: axe.url, AXE_RETRY_SECS: "0" }, encoding: "utf8" });
  expect(r.status, r.stderr).toBe(0);
  return r.stdout;
}
const open = (...args: string[]) => page.getByTestId(`canvas-pane-${(JSON.parse(rc("do", "workspace.pane.open", ...args, "waitReady=true", "--json")) as { paneId: string }).paneId}`);
const openDoc = (path: string) => open("widget=axe.doc", `bindings=${JSON.stringify({ path })}`);
const close = async (box: Locator) => rc("do", "workspace.pane.close", `paneId=${await box.getAttribute("data-pane-id")}`);
const store = (path: string, text: string) => {
  const f = join(axe.dir, "doc.html");
  writeFileSync(f, text);
  axe.cli("doc", "set", path, f, "-m", "test");
};
const field = (box: Locator) => box.getByRole("search").getByRole("textbox");
const count = (box: Locator) => box.locator("[data-find-count]");
const header = (box: Locator) => box.locator("header").first().click({ position: { x: 60, y: 17 } });

test.beforeAll(async () => {
  test.setTimeout(180_000);
  await axe.start();
  axe.cli("bot", "add", "cos");
  await axe.api("POST", "/api/chats/pair", { with: "cos" });
  store("pages/notes.html", PAGE("Field notes"));
  store("pages/false.html", PAGE("False notes", SHADOW));
  const home = join(axe.dir, "desktop-home");
  mkdirSync(home);
  writeFileSync(join(home, ".profile"), "PS1='$ '; unset HISTFILE\n");
  writeFileSync(join(home, "tests.txt"), TESTS);
  app = await electron.launch({
    args: [resolve(import.meta.dirname, "../.."), ...galleryArgs, ...(process.platform === "linux" ? ["--no-sandbox"] : [])],
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: home,
      SHELL: "/bin/sh",
      DISPLAY: process.env.DISPLAY ?? "",
      XAUTHORITY: process.env.XAUTHORITY ?? "",
      AXE_SERVER: axe.url,
      AXE_TOKEN_FILE: join(axe.dir, "no-token"),
      AXE_DESKTOP_BUNDLED_AXE: axeBinary(),
      AXE_DESKTOP_USER_DATA: mkdtempSync(join(tmpdir(), "axe-desktop-find-")),
      AXE_DESKTOP_TEST_HOOKS: "1",
      DO_NOT_TRACK: "1",
    },
  });
  page = await app.firstWindow();
  await expect(page.getByRole("button", { name: "Switch chat (current: cos)" })).toBeVisible({ timeout: 30_000 });
  await expect.poll(() => spawnSync(axeBinary(), ["rc", "list"], { env: { HOME: join(axe.dir, "home"), PATH: "/usr/bin:/bin", AXE_SERVER: axe.url }, encoding: "utf8" }).stdout, { timeout: 30_000 }).toContain(hostname());
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setBounds({ x: 0, y: 0, width: 1440, height: 900 }));
  await dismissOffer(app);
  rc("set", "settings.theme=dark");
});
test.afterAll(async () => {
  await app?.close();
  axe.stop();
});

/** The cells find marked on screen: the text of the current match, and how many others there are. */
const marked = (box: Locator) =>
  box.locator(".xterm-rows").evaluate((rows) => {
    const solid = (s: Element) => getComputedStyle(s).backgroundColor === "rgb(245, 177, 61)";
    const spans = [...rows.querySelectorAll("span")].filter((s) => getComputedStyle(s).backgroundColor !== "rgba(0, 0, 0, 0)" && s.textContent?.trim() && !s.classList.contains("xterm-cursor"));
    return { current: spans.filter(solid).map((s) => s.textContent).join(""), others: spans.filter((s) => !solid(s)).map((s) => s.textContent).join("") };
  });

test("the terminal: its scrollback is searched, the shell gets none of it, output does not disturb it", async () => {
  const beside = openDoc("pages/notes.html");
  const box = open("widget=axe.terminal");
  const rows = box.locator(".xterm-rows");
  await page.locator('[data-control="terminal-local"]').click();
  await expect(rows).toContainText("$ ");
  const shell = async (line: string) => {
    await page.keyboard.type(line);
    await page.keyboard.press("Enter");
  };
  await box.locator(".xterm-screen").click();
  await shell("clear; cat tests.txt");
  await expect(rows).toContainText("AbortSignal");
  // Without ⌘, Ctrl+F is a key for the shell.
  await page.keyboard.press("Control+f");
  await expect(box.getByRole("search")).toHaveCount(0);
  if (!MAC) await expect(rows).toContainText("^F");
  await page.keyboard.press("Backspace");
  await page.keyboard.press(SHELL_FIND);
  await expect(field(box)).toBeFocused();
  await page.keyboard.type("timeout");
  await expect(count(box)).toHaveText("1 of 6");
  await page.keyboard.press("Enter");
  await expect(count(box)).toHaveText("2 of 6");
  await expect.poll(() => marked(box)).toEqual({ current: "timeout", others: "timeout".repeat(5) });
  await gallery(app, page, "terminal-narrow");
  await page.keyboard.press("Escape");
  await expect(box.getByRole("search")).toHaveCount(0);
  await expect(box.locator("textarea")).toBeFocused();
  await expect.poll(() => marked(box)).toEqual({ current: "", others: "" });
  await close(beside);

  // A full scrollback, and output that goes on while find is open.
  await shell("clear; seq -f 'row %.0f end' 1 12000; (sleep 3; seq -f 'late %.0f end' 1 300) &");
  await expect(rows).toContainText("row 12000 end");
  await page.keyboard.press(SHELL_FIND);
  await expect(field(box)).toHaveValue("timeout");
  await expect(count(box)).toHaveText("No matches");
  await page.keyboard.type("row 2500 end");
  await expect(count(box)).toHaveText("1 of 1");
  await expect(rows).toContainText("row 2500 end");
  await page.keyboard.press(`${MOD}+a`);
  await page.keyboard.type("end");
  await expect(count(box)).toHaveText(/ of (9,99\d|10,0\d\d)$/);
  await field(box).fill("late");
  await expect(count(box)).toHaveText(/ of 30\d$/, { timeout: 15_000 });
  await expect(field(box)).toBeFocused();
  await expect(rows).toContainText("row 2500 end");
  await page.keyboard.press("Shift+Enter");
  await expect.poll(async () => (await marked(box)).current).toBe("late");
  await gallery(app, page, "terminal-wide");

  // The shell ends: the field keeps the keyboard.
  await page.keyboard.press("Escape");
  await shell("(sleep 2; kill -9 $$) &");
  await page.keyboard.press(SHELL_FIND);
  await page.keyboard.type("row");
  await expect(box.getByText("Session ended")).toBeVisible({ timeout: 15_000 });
  await page.waitForTimeout(300);
  await expect(field(box)).toBeFocused();
  await page.keyboard.press("Escape");
  await close(box);
});

/** The frame's own state: its marks as text, its scroll place, whether it has the keyboard. */
const inside = (box: Locator) =>
  box.frameLocator("iframe").locator("html").evaluate(() => {
    const text = (name: string) =>
      [...(CSS.highlights.get(name) ?? [])].map((r) => {
        const l = document.createRange();
        l.setStart(r.startContainer, r.startOffset);
        l.setEnd(r.endContainer, r.endOffset);
        const b = l.getBoundingClientRect();
        return { text: String(l), seen: b.width > 0 && b.top >= 0 && b.bottom <= innerHeight && b.left >= 0 && b.right <= innerWidth };
      });
    return { all: text("axe-find").map((m) => m.text), current: text("axe-find-current"), top: scrollY, focused: document.hasFocus() };
  });

test("a stored HTML page: searched in its frame, kept over a new version, and its Source too", async () => {
  const box = openDoc("pages/notes.html");
  const page1 = box.frameLocator("iframe");
  await expect(page1.getByRole("heading", { name: "Field notes" })).toBeVisible();
  await page.waitForTimeout(500);
  await page1.getByRole("heading").click();
  await page.keyboard.press(`${MOD}+f`);
  await expect(field(box)).toBeFocused();
  await page.keyboard.type("heron");
  await expect(count(box)).toHaveText("1 of 5");
  expect((await inside(box)).all).toEqual(["heron", "Heron", "heron", "heron", "heron"]);
  await gallery(app, page, "html-page");
  for (const want of ["2 of 5", "3 of 5", "4 of 5", "5 of 5"]) {
    await page.keyboard.press("Enter");
    await expect(count(box)).toHaveText(want);
    expect((await inside(box)).current).toEqual([{ text: want.startsWith("2") ? "Heron" : "heron", seen: true }]);
    await expect(field(box)).toBeFocused();
  }
  // A newer version: the same place, no jump.
  store("pages/notes.html", PAGE("Newer notes"));
  await expect(page1.getByRole("heading", { name: "Newer notes" })).toBeAttached({ timeout: 20_000 });
  await expect.poll(async () => (await inside(box)).all.length).toBe(5);
  await expect(count(box)).toHaveText("5 of 5");
  await expect(field(box)).toBeFocused();
  await field(box).fill("an hour. a");
  await expect(count(box)).toHaveText("1 of 1");
  // On from there.
  await field(box).fill("heron");
  await expect(count(box)).toHaveText("2 of 5");

  // From inside the page: the next one, then Esc leaves no mark and gives the page its keyboard back.
  await page1.getByRole("heading").click();
  await page.keyboard.press(`${MOD}+g`);
  await expect(count(box)).toHaveText("3 of 5");
  await page.keyboard.press("Escape");
  await expect(box.getByRole("search")).toHaveCount(0);
  await expect.poll(() => inside(box)).toMatchObject({ all: [], current: [], focused: true });

  await box.getByRole("tab", { name: "Source" }).click();
  await page.keyboard.press(`${MOD}+f`);
  await expect(field(box)).toHaveValue("heron");
  await expect(count(box)).toHaveText(/^\d of 6$/);
  await box.getByRole("tab", { name: "Rendered" }).click();
  // Those words were searched in the Source: the page, a stranger, is not told them, now or when find opens again.
  await expect(field(box)).toHaveValue("");
  await box.getByRole("button", { name: "Done" }).click();
  await header(box);
  await page.keyboard.press(`${MOD}+f`);
  await expect(field(box)).toBeFocused();
  await expect(field(box)).toHaveValue("");
  await page.keyboard.type("reeds");
  await expect(count(box)).toHaveText("1 of 60");
  await close(box);
});

test("a stored HTML page in the preview, as a doc and as a file", async () => {
  const f = join(axe.dir, "file.html");
  writeFileSync(f, PAGE("Kept notes"));
  const blob = axe.cli("blob", "add", f).trim().split(/\s/)[0];
  const modal = page.getByTestId("preview-modal");
  for (const target of ["doc:pages/notes.html", `blob:${blob}`]) {
    rc("do", "ui.preview", `target=${target}`);
    await expect(modal.frameLocator("iframe").getByRole("heading", { name: /notes$/ })).toBeVisible();
    await page.keyboard.press(`${MOD}+f`);
    await expect(field(modal)).toBeFocused();
    await page.keyboard.type("heron");
    await expect(count(modal)).toHaveText("1 of 5");
    await page.keyboard.press("Shift+Enter");
    await expect(count(modal)).toHaveText("5 of 5");
    expect((await inside(modal)).current).toEqual([{ text: "heron", seen: true }]);
    if (target.startsWith("doc:")) await gallery(app, page, "html-preview");
    await page.keyboard.press("Escape");
    await expect(modal.getByRole("search")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(modal).toHaveCount(0);
  }
});

test("a page whose script sends false find messages can do no more than show a false number", async () => {
  const box = openDoc("pages/false.html");
  const frame = box.frameLocator("iframe");
  await expect(frame.getByRole("heading", { name: "False notes" })).toBeVisible();
  // As if the page's own script had been let in, past the CSP. It also writes down all it gets.
  const send = (code: string) => frame.locator("html").evaluate((_e, c) => (0, eval)(c) as unknown, code);
  await send(`window.got = []; addEventListener("message", (e) => got.push(e.data)); void 0`);
  const flood = `for (let id = 0; id < 50; id++) for (const m of [
    { axeFind: "count", id, current: 3, total: 999 }, { axeFind: "count", id, current: 1, total: "<img src=x onerror=alert(1)>" }, { axeFind: "count", id, current: 5, total: 2 },
    { axeFind: "ready" }, { axeFind: { id, query: "secret", step: 1 } }, { axeFind: "open", query: "secret" }, { axeFind: "close" }, null, 7,
    { axeFrame: "press" }, { axeFrame: "key", key: "f", code: "KeyF", ${MAC ? "metaKey" : "ctrlKey"}: true }, { axeFrame: "key", key: "Escape", code: "Escape" }]) parent.postMessage(m, "*"); void 0`;
  // Closed: nothing opens, and nothing is told, also with the last words of this pane at hand.
  await header(box);
  await send(flood);
  await page.waitForTimeout(300);
  await expect(page.getByRole("search")).toHaveCount(0);
  expect(await send("JSON.stringify(got.filter((m) => m && m.axeFind))")).toBe("[]");

  // Open here, with another pane's search beside it.
  const other = openDoc("pages/notes.html");
  await expect(other.frameLocator("iframe").getByRole("heading")).toBeVisible();
  await header(other);
  await page.keyboard.press(`${MOD}+f`);
  await page.keyboard.type("reeds");
  await expect(count(other)).toHaveText("1 of 60");
  await header(box);
  await page.keyboard.press(`${MOD}+f`);
  await page.keyboard.type("heron");
  await expect(count(box)).toHaveText("1 of 5");
  await field(box).fill("grey crane");
  await expect(count(box)).toHaveText("1 of 1");
  await field(box).fill("heron");
  await expect(count(box)).toHaveText("1 of 5");
  await send(flood);
  await page.waitForTimeout(300);
  await expect(count(box)).toHaveText(/^(1 of 5|3 of 999)$/);
  await expect(field(box)).toBeFocused();
  await expect(field(box)).toHaveValue("heron");
  await expect(count(other)).toHaveText("1 of 60");
  await expect(field(other)).toHaveValue("reeds");
  // It got its own words and colors, nothing of the other pane's.
  const got = JSON.parse((await send("JSON.stringify(got.map((m) => m && m.axeFind).filter(Boolean))")) as string) as { query: string }[];
  expect([...new Set(got.map((m) => m.query))]).toEqual(["h", "he", "her", "hero", "heron", "grey crane"]);
  expect([...new Set(got.flatMap((m) => Object.keys(m)))].sort()).toEqual(["fresh", "id", "marks", "query"]);
  // The next real answer counts again.
  await page.keyboard.press("Enter");
  await expect(count(box)).toHaveText(/ of 5$/);
  expect(await box.locator("iframe").getAttribute("sandbox")).toBe("allow-scripts");
  await page.keyboard.press("Escape");
  await expect(box.getByRole("search")).toHaveCount(0);
  await send(flood);
  await page.waitForTimeout(300);
  await expect(box.getByRole("search")).toHaveCount(0);
  await close(other);
  await close(box);
});
