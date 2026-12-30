/**
 * Find (⌘F) in the built app over the real native views: Chromium's
 * `findInPage` in a web page and in a generated widget, with the field in the
 * app window.
 * - ⌘F, ⌘G and Esc pressed while the page has the keyboard reach the field.
 * - The keyboard stays in the field while results arrive.
 * - Closing find leaves no mark and gives the page its keyboard back.
 *
 * Synthetic local fixtures only. On headless Linux run under `xvfb-run -a`.
 * AXE_RC_GALLERY_DIR keeps pictures in both themes.
 */
import { _electron as electron, expect, test, type ElectronApplication, type Locator, type Page } from "@playwright/test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { hostname, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { axeBinary, LocalAxe } from "./axe-server";
import { dismissOffer } from "./dismiss-offer";
import { gallery, galleryArgs } from "./gallery";

const axe = new LocalAxe();
const MOD = process.platform === "darwin" ? "Meta" : "Control";
const INPUT_MOD = process.platform === "darwin" ? "meta" : "control";
let site: Server;
let url = "";
let app: ElectronApplication;
let page: Page;

const PAGE = `<!doctype html><title>Field notes</title>
<body style="margin:0;padding:32px;font:16px/1.6 system-ui,sans-serif;background:#fff;color:#1c1c1c">
<h1>Field notes</h1><p>The heron stands still for an hour. A second heron arrives at noon.</p>
<p style="margin-top:1400px">Far below, the last heron leaves.</p>
<script>window.__keys=[];addEventListener("keydown",(e)=>{if(e.key.length===1||["Escape","Enter"].includes(e.key))window.__keys.push(e.key)})</script>`;
const WIDGET = `export default function mount(root, host) {
  root.innerHTML = '<div style="padding:16px;color:var(--text-primary)"><h3>Stock</h3><p>Copper pipe, 12 left</p><p>Copper wire, 40 left</p><p>Steel wire, 3 left</p></div>';
  host.setReadiness("ready");
}`;
const DOC = `# Release Checklist

Work through the list from top to bottom. Every stage names who holds it.

## Stages

| Stage | Share | Owner | State |
| --- | ---: | --- | --- |
| Build | 0% | Ana | Done |
| Canary, first | 10% | Ben | Active |
| Canary, second | 50% | Ben | Queued |
| Everyone | 100% | Ana | Pending |

> [!WARNING]
> Hold the rollout if the error rate doubles in two windows in a row.

## Canary checks

Read \`canary-summary.txt\` before going on, and compare it with the last release.

\`\`\`ts
export function canaryIsHealthy(samples: { errors: number }[]): boolean {
  return samples.every((sample) => sample.errors < 5);
}
\`\`\`

## Traffic

Move the traffic in steps, and wait fifteen minutes at each of them.

## Going back

Return to the last tag if the numbers cross the budget.
${Array.from({ length: 12 }, (_, i) => `\n### Note ${i + 1}\n\nWrite down what changed, who saw it and when it was over.\n`).join("")}`;

function rc(...args: string[]) {
  const r = spawnSync(axeBinary(), ["rc", ...args], { env: { HOME: join(axe.dir, "home"), PATH: "/usr/bin:/bin", AXE_SERVER: axe.url, AXE_RETRY_SECS: "0" }, encoding: "utf8" });
  expect(r.status, r.stderr).toBe(0);
  return r.stdout;
}
const open = (...args: string[]) => (JSON.parse(rc("do", "workspace.pane.open", ...args, "waitReady=true", "--json")) as { paneId: string }).paneId;
const bind = (bindings: Record<string, string>) => `bindings=${JSON.stringify(bindings)}`;
const store = (path: string, text: string) => {
  const f = join(axe.dir, "doc.tmp");
  writeFileSync(f, text);
  axe.cli("doc", "set", path, f, "-m", "test");
};

/** The native view at `prefix`. */
type View = { focused: boolean; hostFocused: boolean; keys: string[]; selection: string; scrollY: number };
const view = (prefix: string) =>
  app.evaluate(async ({ BrowserWindow, webContents }, prefix) => {
    const win = BrowserWindow.getAllWindows()[0];
    const wc = webContents.getAllWebContents().find((w) => w.id !== win.webContents.id && w.getURL().startsWith(prefix))!;
    const inPage = await wc.executeJavaScript("({ keys: window.__keys ?? [], selection: String(getSelection()), scrollY })");
    return { focused: wc.isFocused(), hostFocused: win.webContents.isFocused(), ...inPage };
  }, prefix) as Promise<View>;
/** What it paints, as one string. */
const painted = (prefix: string) =>
  app.evaluate(async ({ BrowserWindow, webContents }, prefix) => {
    const win = BrowserWindow.getAllWindows()[0];
    const wc = webContents.getAllWebContents().find((w) => w.id !== win.webContents.id && w.getURL().startsWith(prefix));
    return wc ? (await wc.capturePage()).toDataURL() : "";
  }, prefix);
/** Whether two pictures show the same: drawn again, a letter's edge can differ by a shade; a mark is far more. */
const alike = (a: string, b: string) =>
  page.evaluate(async (urls) => {
    const [x, y] = await Promise.all(
      urls.map(async (src) => {
        const img = new Image();
        img.src = src;
        await img.decode();
        const g = Object.assign(document.createElement("canvas"), { width: img.width, height: img.height }).getContext("2d")!;
        g.drawImage(img, 0, 0);
        return g.getImageData(0, 0, img.width, img.height);
      }),
    );
    return x.width === y.width && x.height === y.height && x.data.every((v, i) => Math.abs(v - y.data[i]) <= 16);
  }, [a, b]);
/** The same once it is at rest: a pane still opening paints another size. */
const settled = async (prefix: string) => {
  let last = "";
  await expect.poll(async () => { const now = await painted(prefix); const same = now.length > 2000 && now === last; last = now; return same; }, { intervals: [250], timeout: 15_000 }).toBe(true);
  return last;
};
/** A native key press in it, as a person's. */
const press = (prefix: string, keyCode: string, mods: string[] = []) =>
  app.evaluate(
    ({ BrowserWindow, webContents }, { prefix, keyCode, mods }) => {
      const win = BrowserWindow.getAllWindows()[0];
      const wc = webContents.getAllWebContents().find((w) => w.id !== win.webContents.id && w.getURL().startsWith(prefix))!;
      wc.focus();
      const modifiers = mods as Electron.InputEvent["modifiers"];
      wc.sendInputEvent({ type: "keyDown", keyCode, modifiers });
      wc.sendInputEvent({ type: "keyUp", keyCode, modifiers });
    },
    { prefix, keyCode, mods },
  );
/** Keys as the window gets them: they go where the keyboard is, not where the test points. */
const typeHere = (text: string) =>
  app.evaluate(({ webContents }, text) => {
    for (const keyCode of text) for (const type of ["keyDown", "char", "keyUp"] as const) webContents.getFocusedWebContents()?.sendInputEvent({ type, keyCode });
  }, text);

test.beforeAll(async () => {
  test.setTimeout(180_000);
  site = createServer((_req, reply) => reply.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(PAGE));
  await new Promise<void>((r) => site.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${(site.address() as AddressInfo).port}/`;
  await axe.start();
  axe.cli("bot", "add", "cos");
  await axe.api("POST", "/api/chats/pair", { with: "cos" });
  store("guides/release-checklist.md", DOC);
  const res = await fetch(`${axe.url}/api/blobs`, { method: "POST", headers: { "content-type": "text/javascript" }, body: WIDGET });
  const ref = `blob:${((await res.json()) as { sha256: string }).sha256}`;
  const none = { type: "object", additionalProperties: false, properties: {} };
  store("widgets/stock/manifest.json", JSON.stringify({ schemaVersion: "canvas.widget.v1", id: "stock", version: "1.0.0", source: "store", title: "Stock", entry: { kind: "blob", ref }, sizing: { minWidth: 320, minHeight: 220 }, requestedCapabilities: [], configSchema: none, bindingsSchema: none, defaults: {} }));
  app = await electron.launch({
    args: [resolve(import.meta.dirname, "../.."), ...galleryArgs, ...(process.platform === "linux" ? ["--no-sandbox"] : [])],
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: join(axe.dir, "desktop-home"),
      DISPLAY: process.env.DISPLAY ?? "",
      XAUTHORITY: process.env.XAUTHORITY ?? "",
      AXE_SERVER: axe.url,
      AXE_TOKEN_FILE: join(axe.dir, "no-token"),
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
  // The theme the pictures end with, so that a view paints the same before and after.
  rc("set", "settings.theme=dark");
});

test.afterAll(async () => {
  await app?.close();
  axe.stop();
  await new Promise((r) => site.close(r));
});

const field = (box: Locator) => box.getByRole("search").getByRole("textbox");
const count = (box: Locator) => box.locator("[data-find-count]");

async function overView(box: Locator, prefix: string, words: string, want: string[], name: string) {
  const plain = await painted(prefix);
  await press(prefix, "F", [INPUT_MOD]);
  await expect(field(box)).toBeFocused();
  await expect.poll(async () => (await view(prefix)).hostFocused).toBe(true);
  for (const letter of words) {
    await typeHere(letter);
    await page.waitForTimeout(120);
    // The result of the last letter did not take the keyboard.
    expect((await view(prefix)).focused).toBe(false);
  }
  await expect(field(box)).toHaveValue(words);
  await expect(field(box)).toBeFocused();
  await expect(count(box)).toHaveText(want[0]);
  await expect.poll(async () => alike(await painted(prefix), plain)).toBe(false);
  await gallery(app, page, name);
  for (const [i, text] of want.slice(1).entries()) {
    if (i % 2) await page.keyboard.press(`${MOD}+g`);
    else await page.keyboard.press("Enter");
    await expect(count(box)).toHaveText(text);
    expect(await view(prefix)).toMatchObject({ focused: false, hostFocused: true });
  }
}

test("a web page: focus stays in the field, the page's own keys reach find, nothing stays marked", async () => {
  const box = page.getByTestId(`canvas-pane-${open("widget=axe.browser", bind({ url }))}`);
  await expect.poll(async () => (await view(url).catch(() => null))?.scrollY).toBe(0);
  const plain = await settled(url);
  await overView(box, url, "heron", ["1 of 3", "2 of 3", "3 of 3", "1 of 3"], "web-page");
  // From the page: Cmd+G goes on, Esc closes find and the page has the keyboard again.
  await press(url, "G", [INPUT_MOD]);
  await expect(count(box)).toHaveText("2 of 3");
  await press(url, "G", [INPUT_MOD, "shift"]);
  await expect(count(box)).toHaveText("1 of 3");
  await press(url, "Escape");
  await expect(box.getByRole("search")).toHaveCount(0);
  await expect.poll(async () => (await view(url)).focused).toBe(true);
  // The count comes before the page's next frame, and only that scrolls to the match.
  await expect.poll(() => view(url)).toMatchObject({ keys: [], selection: "", scrollY: 0 });
  await expect.poll(async () => alike(await painted(url), plain)).toBe(true);
  // With find closed those keys are the page's.
  await press(url, "Escape");
  await expect.poll(async () => (await view(url)).keys).toEqual(["Escape"]);
  // Cmd+L still reaches the address, whose place the field had.
  await press(url, "F", [INPUT_MOD]);
  await expect(field(box)).toBeFocused();
  await press(url, "L", [INPUT_MOD]);
  await expect(page.getByRole("textbox", { name: "Address" })).toBeFocused();
  rc("do", "workspace.pane.close", `paneId=${await box.getAttribute("data-pane-id")}`);
});

test("a generated widget is searched the same way", async () => {
  const box = page.getByTestId(`canvas-pane-${open("widget=stock", "manifest=doc:widgets/stock/manifest.json")}`);
  const at = "axe-widget://";
  const plain = await settled(at);
  await overView(box, at, "copper", ["1 of 2", "2 of 2", "1 of 2"], "widget");
  await box.getByRole("button", { name: "Done" }).click();
  await expect(box.getByRole("search")).toHaveCount(0);
  await expect.poll(async () => (await view(at)).focused).toBe(true);
  await expect.poll(async () => alike(await painted(at), plain)).toBe(true);
  rc("do", "workspace.pane.close", `paneId=${await box.getAttribute("data-pane-id")}`);
});

test("a page in a preview: Esc closes find first, then the preview", async () => {
  rc("do", "ui.preview", `target=${url}`);
  const modal = page.getByTestId("preview-modal");
  await expect(modal).toBeVisible();
  await expect.poll(async () => (await view(url).catch(() => null))?.scrollY).toBe(0);
  await press(url, "F", [INPUT_MOD]);
  await expect(field(modal)).toBeFocused();
  await typeHere("heron");
  await expect(count(modal)).toHaveText("1 of 3");
  await press(url, "Escape");
  await expect(modal.getByRole("search")).toHaveCount(0);
  await expect(modal).toBeVisible();
  await press(url, "Escape");
  await expect(modal).toHaveCount(0);
});

test("a doc in a pane and in the preview, wide and narrow", async () => {
  const id = open("widget=axe.doc", bind({ path: "guides/release-checklist.md" }));
  const box = page.getByTestId(`canvas-pane-${id}`);
  await box.locator("header").first().click({ position: { x: 60, y: 17 } });
  await page.keyboard.press(`${MOD}+f`);
  await gallery(app, page, "doc-just-opened");
  await page.keyboard.type("canary");
  await expect(count(box)).toHaveText("1 of 5");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  await expect(count(box)).toHaveText("4 of 5");
  await gallery(app, page, "doc-wide");
  await field(box).fill("canarx");
  await expect(count(box)).toHaveText("No matches");
  await gallery(app, page, "doc-nothing");
  await field(box).fill("Hold the rollout if the error rate doubles in two windows in a row");
  await expect(count(box)).toHaveText("1 of 1");
  await gallery(app, page, "doc-long-words");
  await page.keyboard.press("Escape");
  await expect(box.getByRole("search")).toHaveCount(0);
  const beside = open("widget=axe.browser", bind({ url }));
  await box.locator("header").first().click({ position: { x: 60, y: 17 } });
  await page.keyboard.press(`${MOD}+f`);
  await page.keyboard.type("canary");
  await expect(count(box)).toHaveText(/of 5$/);
  await expect(box.locator('[data-control="pane-close"]')).toBeHidden();
  await gallery(app, page, "doc-narrow");
  await page.keyboard.press("Escape");
  for (const p of [beside, id]) rc("do", "workspace.pane.close", `paneId=${p}`);
  rc("do", "ui.preview", "target=doc:guides/release-checklist.md");
  const modal = page.getByTestId("preview-modal");
  await expect(modal.locator("article")).toBeVisible();
  await page.keyboard.press(`${MOD}+f`);
  await page.keyboard.type("canary");
  await page.keyboard.press("Enter");
  await expect(count(modal)).toHaveText("2 of 5");
  await gallery(app, page, "preview");
  expect(await page.evaluate(() => CSS.highlights.get("find-match")?.size)).toBe(5);
  await page.keyboard.press("Escape");
  await expect(modal.getByRole("search")).toHaveCount(0);
  expect(await page.evaluate(() => [CSS.highlights.get("find-match")?.size, CSS.highlights.get("find-current")?.size])).toEqual([0, 0]);
});
