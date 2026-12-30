/**
 * Stored HTML in the real app, under the real CSP: a doc (pane, preview,
 * folder, older version, live update) and a blob render as pages, their links
 * follow the click rule, the app's shortcuts work with focus inside the page,
 * and a hostile page runs nothing, goes nowhere and reaches nothing.
 *
 * Synthetic local fixtures only. Headless Linux: `xvfb-run -a`.
 */
import { _electron as electron, expect, test, type ElectronApplication, type Locator, type Page } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join, resolve } from "node:path";
import { LocalAxe } from "./axe-server";
import { dismissOffer } from "./dismiss-offer";
import { reached } from "./frame-pointer";

const axe = new LocalAxe();
const MOD = process.platform === "darwin" ? "Meta" : "Control";
let app: ElectronApplication;
let page: Page;
let remote: Server;
let remoteUrl = "";
const hits: string[] = [];
let hostileBlob = "";
let textBlob = "";

const filler = (n: number) => `<p>${"The rollout goes one region at a time. ".repeat(n)}</p>`;

const guide = (title: string) => `<!doctype html><html><head><title>${title}</title><style>
body{margin:0;padding:32px;font:16px/1.5 system-ui;background:#f4f1ea;color:#2a2622}
.dot{width:12px;height:12px;background:#b4532a;animation:slide 1s linear infinite alternate}
@keyframes slide{to{transform:translateX(120px)}}</style></head><body>
<h1>${title}</h1><div class="dot"></div>
<p><a href="doc:notes/other.md">other doc</a> <a href="${axe.url}/tasks/1">first task</a>
<a href="https://docs.example/page">web page</a> <a href="#region-three">jump down</a> <a href="sibling.html">sibling</a></p>
${["One", "Two", "Three", "Four", "Five"].map((n) => `<h2${n === "Three" ? ' id="region-three"' : ""}>Region ${n}</h2>${filler(40)}`).join("")}
</body></html>`;

// Everything here tries to run, leave or read; each attempt that worked shows in `hits`, the title or the page.
const hostile = () => `<!doctype html><html onclick="document.title='ran'"><head><title>Hostile</title>
<base href="${remoteUrl}/base/"><meta http-equiv="refresh" content="0;url=${remoteUrl}/refresh">
<script>document.documentElement.dataset.ran="inline";fetch("${remoteUrl}/fetch");parent.document.title="escaped"</script>
<script src="${remoteUrl}/remote.js"></script></head>
<body onload="new Image().src='${remoteUrl}/onload'"><h1>Hostile page</h1>
<img src="data:image/png;base64,xx" onerror="top.location='${remoteUrl}/onerror'">
<svg width="20" height="20" onload="parent.axe.openExternal('${remoteUrl}/svg')"><a href="${remoteUrl}/svg-link" target="_self"><rect width="20" height="20"/></a></svg>
<a id="js" href="javascript:document.documentElement.dataset.ran='js'">script link</a>
<a id="top" href="${remoteUrl}/top" target="_top">top link</a>
<a id="self" href="${remoteUrl}/self" target="_self">self link</a>
<iframe src="${remoteUrl}/nested"></iframe><object data="${remoteUrl}/object"></object><embed src="${remoteUrl}/embed">
<form action="${remoteUrl}/form" method="post"><input name="q" value="1"><button>Send form</button></form>
</body></html>`;

/** Runs `code` in the page as if the page's own script had been let in, past the CSP. */
const inPage = (title: string, code: string) => frame(title).locator("html").evaluate((_e, c) => (0, eval)(c) as unknown, code);

const file = (name: string, text: string) => {
  const f = join(axe.dir, name);
  mkdirSync(join(f, ".."), { recursive: true });
  writeFileSync(f, text);
  return f;
};

test.beforeAll(async () => {
  remote = createServer((req, reply) => {
    hits.push(req.url ?? "");
    reply.writeHead(200, { "content-type": req.url === "/remote.js" ? "text/javascript" : "text/html" });
    reply.end(req.url === "/remote.js" ? `document.documentElement.dataset.ran = "remote"` : "<title>Web page</title><h1>Web page</h1>");
  });
  await new Promise<void>((ok) => remote.listen(0, "127.0.0.1", ok));
  remoteUrl = `http://127.0.0.1:${(remote.address() as { port: number }).port}`;
  await axe.start();
  axe.cli("bot", "add", "cos");
  axe.cli("task", "add", "--title", "Verify the rollout", "--detail-file", file("spec.md", "## Outcome\nDone.\n"), "--owner", "bot:cos");
  axe.cli("doc", "set", "notes/other.md", file("other.md", "# Other doc\n\nPlain words.\n"));
  axe.cli("doc", "set", "pages/guide.html", file("guide.html", guide("Early guide")));
  axe.cli("doc", "set", "pages/guide.html", file("guide.html", guide("Rollout guide")));
  axe.cli("doc", "set", "pages/hostile.html", file("hostile.html", hostile()));
  axe.cli("doc", "set", "site", (file("site/a.html", "<h1>Folder page A</h1>"), file("site/b.html", "<h1>Folder page B</h1>"), join(axe.dir, "site")));
  hostileBlob = axe.cli("blob", "add", file("hostile-blob.html", hostile())).trim().split(/\s/)[0]!;
  textBlob = axe.cli("blob", "add", file("notes.txt", "Kept as plain text.\n")).trim().split(/\s/)[0]!;
  const chat = await axe.api<{ id: number }>("POST", "/api/chats/pair", { with: "cos" });
  await axe.api("POST", `/api/chats/${chat.id}/messages`, {
    text: `Look at doc:pages/guide.html doc:pages/hostile.html doc:site blob:${hostileBlob} blob:${textBlob}`,
    client: "test",
  });
  app = await electron.launch({
    args: [resolve(import.meta.dirname, "../.."), ...(process.platform === "linux" ? ["--no-sandbox"] : [])],
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: join(axe.dir, "desktop-home"),
      DISPLAY: process.env.DISPLAY ?? "",
      XAUTHORITY: process.env.XAUTHORITY ?? "",
      AXE_SERVER: axe.url,
      AXE_TOKEN_FILE: join(axe.dir, "no-token"),
      AXE_DESKTOP_USER_DATA: join(axe.dir, "user-data"),
      AXE_DESKTOP_TEST_HOOKS: "1",
    },
  });
  page = await app.firstWindow();
  page.setDefaultTimeout(10_000);
  await app.evaluate(({ BrowserWindow, shell }) => {
    BrowserWindow.getAllWindows()[0]!.setBounds({ x: 0, y: 0, width: 1440, height: 900 });
    (globalThis as unknown as { __opened: string[] }).__opened = [];
    shell.openExternal = async (url: string) => void (globalThis as unknown as { __opened: string[] }).__opened.push(url);
  });
  await dismissOffer(app);
});

test.afterAll(async () => {
  await app?.close();
  axe.stop();
  remote?.close();
});

const modal = () => page.getByTestId("preview-modal");
const panes = () => page.locator("[data-pane-id][data-widget-id]");
const pill = (name: RegExp) => page.getByTestId("hud").getByRole("button", { name }).first();
const GUIDE = "Rendered pages/guide.html";
const frame = (title = GUIDE) => page.frameLocator(`iframe[title="${title}"]`);
/** Whether the box around the page scrolls too, and the space left under the page. */
const fit = (within: Locator) =>
  within.locator("[data-pane-body]").evaluate((box) => {
    const [f, b] = [box.querySelector("iframe")!.getBoundingClientRect(), box.getBoundingClientRect()];
    return { scrolls: box.scrollHeight > box.clientHeight, gap: Math.round(b.bottom - f.bottom) };
  });
/** The mouse leaves the chip it opened first: resting there, it would open the chip's card, over the next chip. */
const closeModal = async () => {
  await page.mouse.move(1, 1);
  await page.keyboard.press("Escape");
  await expect(modal()).toHaveCount(0);
};
/** Keys that end the page they are pressed in. It can be gone before its key-up, which Playwright then waits for: so its end is what counts. */
const pressAway = async (keys: string[], gone: () => Promise<void>) => {
  void page.keyboard.press(keys.join("+")).catch(() => undefined);
  await gone();
  for (const key of keys.toReversed()) await page.keyboard.up(key);
};
const closePane = async () => {
  const left = (await panes().count()) - 1;
  await pressAway([MOD, "w"], () => expect(panes()).toHaveCount(left));
};
const closePanes = async () => {
  while (await panes().count()) await closePane();
};
/** Once the pane's opening slide is over: until then the page's text reflows under the mouse. */
const settled = async () => {
  const width = () => page.locator(`iframe[title="${GUIDE}"]`).evaluate((f) => f.getBoundingClientRect().width);
  await expect.poll(async () => (await width()) === (await new Promise((r) => setTimeout(r, 150)).then(width))).toBe(true);
};

test("an HTML doc opens as its page, with Source, contents, versions and live updates", async () => {
  await pill(/guide\.html|Rollout guide/).click();
  await expect(modal().locator("iframe")).toHaveAttribute("title", GUIDE);
  await expect(frame().getByRole("heading", { name: "Rollout guide" })).toBeVisible();
  await expect(modal().getByRole("tab", { name: "Rendered" })).toHaveAttribute("aria-selected", "true");
  // Stacked, the page is all that scrolls; the metadata folds above it.
  await expect.poll(() => fit(modal())).toMatchObject({ scrolls: false });
  expect((await fit(modal())).gap).toBeLessThanOrEqual(32);
  await expect(modal().getByRole("list", { name: "Doc history" })).toBeHidden();
  await modal().getByText("Details", { exact: true }).first().click();
  await modal().getByRole("list", { name: "Doc history" }).getByRole("button").last().click();
  await expect(frame().getByRole("heading", { name: "Early guide" })).toBeVisible();
  await modal().getByText("Details", { exact: true }).first().click();
  await expect.poll(() => fit(modal())).toMatchObject({ scrolls: false });
  expect((await fit(modal())).gap).toBeLessThanOrEqual(32);
  await modal().getByRole("button", { name: "Current version" }).click();
  await expect(frame().getByRole("heading", { name: "Rollout guide" })).toBeVisible();
  await closeModal();

  await pill(/guide\.html|Rollout guide/).click({ modifiers: [MOD] });
  await expect(panes()).toHaveCount(1);
  const heading = (name: string) => frame().getByRole("heading", { name });
  await expect(heading("Rollout guide")).toBeVisible();
  // Its own colours and a running animation.
  expect(await frame().locator("body").evaluate((b) => getComputedStyle(b).backgroundColor)).toBe("rgb(244, 241, 234)");
  const x = () => frame().locator(".dot").evaluate((e) => e.getBoundingClientRect().x);
  const before = await x();
  await expect.poll(x).not.toBe(before);
  // One scrollbar: the page's own, in a frame that fills the pane.
  await expect.poll(() => fit(page.locator("body"))).toMatchObject({ scrolls: false });
  expect((await fit(page.locator("body"))).gap).toBeLessThanOrEqual(32);

  // Contents: listed, jumping, following.
  const toc = page.getByRole("navigation", { name: "Contents" }).filter({ visible: true });
  await expect(toc.getByRole("link")).toHaveText([/Region One/, /Region Two/, /Region Three/, /Region Four/, /Region Five/]);
  await toc.getByRole("link", { name: /Region Four/ }).click();
  await expect(heading("Region Four")).toBeInViewport();
  await expect(toc.getByRole("link", { name: /Region Four/ })).toHaveAttribute("aria-current", "location");

  // A newer version shows in place, where the reader was.
  const top = () => frame().locator("html").evaluate(() => scrollY);
  await expect.poll(async () => (await top()) === (await new Promise((r) => setTimeout(r, 200)).then(top))).toBe(true);
  const at = await top();
  expect(at).toBeGreaterThan(200);
  axe.cli("doc", "set", "pages/guide.html", file("guide.html", guide("Newest guide")));
  await expect(heading("Newest guide")).toBeAttached({ timeout: 20_000 });
  await expect.poll(top).toBe(at);
  await expect(toc.getByRole("link")).toHaveCount(5);

  // Source: the stored markup in the code viewer.
  await page.getByRole("tab", { name: "Source" }).click();
  await expect(page.locator("iframe")).toHaveCount(0);
  await expect(page.locator('[data-code-viewer][data-language="xml"], [data-code-viewer][data-language="html"]')).toContainText("<h1>Newest guide</h1>");
  await expect(page.getByRole("button", { name: "Wrap" })).toBeVisible();
  await expect(toc).toHaveCount(0);
  await page.getByRole("tab", { name: "Rendered" }).click();
  await expect(heading("Newest guide")).toBeVisible();

  // An older version, and a folder.
  await page.getByRole("list", { name: "Doc history" }).getByRole("button").last().click();
  await expect(heading("Early guide")).toBeVisible();
  await page.getByRole("button", { name: "Current version" }).click();
  await expect(heading("Newest guide")).toBeVisible();
  await closePanes();
  await pill(/^(?!.*(guide|hostile)).*site/i).click();
  await expect(frame("Rendered a.html").getByRole("heading", { name: "Folder page A" })).toBeVisible();
  await expect(frame("Rendered b.html").getByRole("heading", { name: "Folder page B" })).toBeVisible();
  await closeModal();
});

test("links in the page follow the click rule", async () => {
  await pill(/guide\.html|guide/).click({ modifiers: [MOD] });
  await expect(panes()).toHaveCount(1);
  await settled();
  const link = (name: string) => frame().getByRole("link", { name });
  const opened = () => app.evaluate(() => (globalThis as unknown as { __opened: string[] }).__opened);
  await reached(link("other doc"));
  await link("other doc").click();
  await expect(modal()).toContainText("Plain words.");
  await expect(panes()).toHaveCount(1);
  await closeModal();
  await link("first task").click();
  await expect(modal()).toHaveAttribute("data-kind", "task");
  await closeModal();
  await link("web page").click({ modifiers: ["Alt"] });
  await expect.poll(opened).toEqual(["https://docs.example/page"]);
  // In the page: a jump, and a link with nothing behind it.
  await link("jump down").click();
  await expect(frame().getByRole("heading", { name: "Region Three" })).toBeInViewport();
  await expect(frame().getByText("sibling", { exact: true })).not.toHaveAttribute("href", /.*/);
  await link("other doc").click({ modifiers: [MOD] });
  await expect(panes()).toHaveCount(2);
  await expect(page.locator('[data-widget-id="axe.doc"]').last()).toContainText("Plain words.");
  await settled();
  await link("other doc").click({ modifiers: [MOD, "Shift"] });
  await expect(page.getByTestId("canvas-tab-rail")).toBeVisible();
  await expect(modal()).toHaveCount(0);
  await expect(panes().filter({ visible: true })).toHaveCount(1);
  await expect(panes().filter({ visible: true })).toContainText("Plain words.");
  await closePane();
  await closePanes();
});

test("the app's shortcuts work with focus inside the page", async () => {
  await pill(/guide\.html|guide/).click();
  await reached(frame().getByRole("heading", { name: "Region One" }));
  await frame().getByRole("heading", { name: "Region One" }).click();
  await pressAway(["Escape"], () => expect(modal()).toHaveCount(0));

  await pill(/other\.md|guide/).click({ modifiers: [MOD] });
  await expect(panes()).toHaveCount(1);
  const clickPage = async () => {
    await settled();
    await reached(frame().getByRole("heading", { name: "Region One" }));
    await frame().getByRole("heading", { name: "Region One" }).click();
  };
  const press = async (key: string) => {
    await clickPage();
    await page.keyboard.press(key);
  };
  await press(`${MOD}+k`);
  await expect(page.getByTestId("cmdk")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("cmdk")).toHaveCount(0);
  await press(`${MOD}+b`);
  await expect(page.getByTestId("hud")).toHaveAttribute("data-form", "hidden");
  await press(`${MOD}+b`);
  await expect(page.getByTestId("hud")).toHaveAttribute("data-form", "side");
  await settled();
  // ⌘W closes the pane whose page was clicked, not the one opened last.
  await frame().getByRole("link", { name: "other doc" }).click({ modifiers: [MOD] });
  await expect(panes()).toHaveCount(2);
  await clickPage();
  await closePane();
  await expect(page.locator("iframe")).toHaveCount(0);
  await closePanes();
});

for (const kind of ["doc", "blob"] as const) {
  test(`a hostile HTML ${kind} runs nothing, goes nowhere and reaches nothing`, async () => {
    hits.length = 0;
    await app.evaluate(() => void ((globalThis as unknown as { __opened: string[] }).__opened = []));
    const at = page.url();
    const title = kind === "doc" ? "Rendered pages/hostile.html" : `Preview of ${hostileBlob.slice(0, 12)}`;
    const name = kind === "doc" ? /hostile\.html|Hostile$/ : new RegExp(hostileBlob);
    await pill(name).click();
    const inner = frame(title);
    await expect(inner.getByRole("heading", { name: "Hostile page" })).toBeVisible();
    expect(await page.locator(`iframe[title="${title}"]`).getAttribute("sandbox")).toBe("allow-scripts");
    await reached(inner.getByText("script link"));
    await inner.getByText("script link").click();
    await inner.getByRole("button", { name: "Send form" }).click();
    await page.waitForTimeout(1500);
    expect(hits).toEqual([]);
    await expect(inner.locator("html")).not.toHaveAttribute("data-ran", /.*/);
    expect(await page.title()).toBe("Axe");

    // Were a script let in, it would find no app, no parent, no storage, no network and no way out.
    const reach = await inPage(
      title,
      `(async () => {
        const t = async (f) => { try { return String(await f()); } catch (e) { return "refused"; } };
        return {
          origin: self.origin, axe: typeof self.axe, node: typeof self.require + typeof self.process,
          parentAxe: await t(() => parent.axe), parentDoc: await t(() => parent.document.title), storage: await t(() => localStorage.length),
          cookie: await t(() => document.cookie), fetch: await t(() => fetch("${remoteUrl}/reach")), server: await t(() => fetch("${axe.url}/api/tasks")),
          blob: await t(() => fetch("axe-blob://blob/${hostileBlob}").then((r) => r.status)), popup: String(open("${remoteUrl}/popup")),
          top: await t(() => { top.location = "${remoteUrl}/top"; return "sent"; }),
        };
      })()`,
    );
    expect(reach).toMatchObject({
      origin: "null", axe: "undefined", node: "undefinedundefined", parentAxe: "refused", parentDoc: "refused", storage: "refused",
      cookie: "refused", fetch: "refused", server: "refused", blob: "refused", popup: "null", top: "refused",
    });
    await inPage(title, `void (() => { const s = document.createElement("script"); s.textContent = "document.documentElement.dataset.ran='late'"; document.body.append(s); })()`);
    await expect(inner.locator("html")).not.toHaveAttribute("data-ran", /.*/);
    expect(hits).toEqual([]);
    expect(page.url()).toBe(at);

    // Its links, whatever their target, open as the app opens links: in the preview.
    // The preview takes the place of the page, which can be gone before its mouse-up, as in `pressAway`: so what opened counts.
    await reached(inner.getByRole("link", { name: "top link" }));
    await page.mouse.down();
    void page.mouse.up().catch(() => undefined);
    await expect(modal()).toHaveAttribute("data-kind", "browser");
    await expect.poll(() => hits).toContain("/top");
    expect(hits.filter((h) => h !== "/top" && h !== "/favicon.ico")).toEqual([]);
    expect(page.url()).toBe(at);
    expect(await app.evaluate(() => (globalThis as unknown as { __opened: string[] }).__opened)).toEqual([]);
    await closeModal();

    // Nor can a script take the frame to another page: nothing loads there.
    hits.length = 0;
    await pill(name).click();
    await expect(inner.getByRole("heading", { name: "Hostile page" })).toBeVisible();
    await inPage(title, `void (location.href = "${remoteUrl}/away")`);
    await page.waitForTimeout(500);
    expect(hits).toEqual([]);
    expect(page.url()).toBe(at);
    await closeModal();
  });
}

test("a text blob shows its text", async () => {
  await pill(new RegExp(textBlob)).click();
  await expect(modal().locator("pre")).toHaveText("Kept as plain text.");
  await closeModal();
});
