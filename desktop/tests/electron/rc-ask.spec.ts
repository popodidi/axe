/**
 * A bot's question in the window (`axe rc ask`), end to end: the built app, a
 * real local axe and the token of a bot run. The answer reaches the waiting
 * command, a button's own steps run in the app, an unanswered question goes
 * on in the chat, and the bot points at things and moves around the chats.
 * Over a web pane (a native view, which paints over the page) the question
 * takes real clicks.
 *
 * With AXE_RC_GALLERY_DIR it also keeps pictures of each, light and dark.
 * Needs a display: on headless Linux run it under `xvfb-run -a`.
 */
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { hostname, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { BotRig, type BotRun } from "./bot-rig";
import { dismissOffer } from "./dismiss-offer";

const PAGE = `<!doctype html><title>Status</title><body style="font:16px sans-serif;margin:24px;background:#f4f1ea;color:#222"><h1>Status page</h1><p>All systems normal.</p>`;
const gallery = process.env.AXE_RC_GALLERY_DIR;

let site: Server;
let siteUrl = "";
const rig = new BotRig();
let app: ElectronApplication;
let page: Page;
let run: BotRun;

/** `axe rc` as the bot; not `spawnSync`, which would hold the app's new views. */
const start = (...args: string[]) => rig.spawnCliWith(run.token, "bot:cos", "rc", ...args);
async function bot(...args: string[]) {
  const r = await start(...args).done;
  expect(r.ok, `axe rc ${args.join(" ")}\n${r.err}`).toBe(true);
  return r.out;
}
const owner = async (...args: string[]) => {
  const r = await rig.spawnCliWith(rig.ownerToken, null, ...args).done;
  expect(r.ok, `axe ${args.join(" ")}\n${r.err}`).toBe(true);
  return r.out;
};

/** The one chat, the owner's with the bot. */
async function chatId() {
  const chats = JSON.parse(await owner("chat", "list", "--json")) as { id: number }[] | { chats: { id: number }[] };
  return (Array.isArray(chats) ? chats : chats.chats)[0].id;
}

type Found = { native: boolean; onTop: boolean; x: number; y: number; width: number; height: number };
/** An element as the window shows it, in its page or in a native view over the panes. */
const find = (selector: string, text = ""): Promise<Found | null> =>
  app.evaluate(
    async ({ BrowserWindow }, q) => {
      const win = BrowserWindow.getAllWindows()[0];
      const views = [{ wc: win.webContents, x: 0, y: 0 }];
      for (const v of win.contentView.children as Electron.WebContentsView[]) if (v.webContents && v.webContents !== win.webContents && v.getVisible()) views.push({ wc: v.webContents, ...v.getBounds() });
      for (const { wc, x, y } of views) {
        const r = (await wc
          .executeJavaScript(`(() => { const el = [...document.querySelectorAll(${JSON.stringify(q.selector)})].find((e) => e.textContent.includes(${JSON.stringify(q.text)})); if (!el || getComputedStyle(el).visibility === "hidden") return null; const r = el.getBoundingClientRect(); return { x: r.x + ${x}, y: r.y + ${y}, width: r.width, height: r.height, onTop: getComputedStyle(el).pointerEvents === "none" || el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)) }; })()`)
          .catch(() => null)) as Omit<Found, "native"> | null;
        if (r) return { native: wc !== win.webContents, ...r };
      }
      return null;
    },
    { selector, text },
  );

/** A real click, given to the view that is on top at that place. */
async function click(at: Found) {
  await app.evaluate(
    ({ BrowserWindow }, p) => {
      const win = BrowserWindow.getAllWindows()[0];
      let [wc, ox, oy] = [win.webContents, 0, 0];
      for (const v of win.contentView.children as Electron.WebContentsView[]) {
        const b = v.getBounds();
        if (v.webContents && v.webContents !== win.webContents && v.getVisible() && p.x >= b.x && p.x < b.x + b.width && p.y >= b.y && p.y < b.y + b.height) [wc, ox, oy] = [v.webContents, b.x, b.y];
      }
      const e = { x: Math.round(p.x - ox), y: Math.round(p.y - oy), button: "left" as const, clickCount: 1 };
      wc.focus(); // as the system does for a real click
      wc.sendInputEvent({ type: "mouseDown", ...e });
      wc.sendInputEvent({ type: "mouseUp", ...e });
    },
    { x: at.x + at.width / 2, y: at.y + at.height / 2 },
  );
}

const QUESTION = '[data-testid="rc-question"]';
const BUTTON = '[data-testid="rc-question-button"]';
/** Waits for the question, past the moment in which it takes no press. */
async function shown(selector = QUESTION, text = "") {
  await expect.poll(() => find(selector, text), { timeout: 10_000 }).not.toBeNull();
  await page.waitForTimeout(700);
  const at = (await find(selector, text))!;
  // All of it is in the window, wherever it is drawn.
  expect(at.onTop).toBe(true);
  expect(at.x).toBeGreaterThanOrEqual(0);
  expect(at.y).toBeGreaterThanOrEqual(0);
  expect(at.x + at.width).toBeLessThanOrEqual(1280);
  expect(at.y + at.height).toBeLessThanOrEqual(800);
  return at;
}
async function press(label: string) {
  await click(await shown(BUTTON, label));
}

/** The whole window with its native views, in both themes. */
async function shot(name: string) {
  if (!gallery) return;
  for (const theme of ["light", "dark"] as const) {
    await page.evaluate((t) => (window as unknown as { axe: { setAppSettings(s: unknown): Promise<unknown> } }).axe.setAppSettings({ theme: t }), theme);
    await page.waitForTimeout(1200);
    const png = await app.evaluate(async ({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows()[0];
      const one = async (wc: Electron.WebContents) => (await wc.capturePage()).toDataURL();
      const layers = [{ src: await one(win.webContents), x: 0, y: 0, width: win.getContentBounds().width, height: win.getContentBounds().height }];
      for (const v of win.contentView.children as Electron.WebContentsView[]) if (v.webContents && v.webContents !== win.webContents && v.getVisible()) layers.push({ src: await one(v.webContents), ...v.getBounds() });
      const canvas = (await win.webContents.executeJavaScript(`(async () => {
        const layers = ${JSON.stringify(layers)};
        const c = document.createElement("canvas"); const g = c.getContext("2d");
        for (const l of layers) { const i = new Image(); i.src = l.src; await i.decode(); if (l === layers[0]) { c.width = i.width; c.height = i.height; } const k = c.width / layers[0].width; g.drawImage(i, l.x * k, l.y * k, l.width * k, l.height * k); }
        return c.toDataURL("image/png");
      })()`)) as string;
      return canvas;
    });
    writeFileSync(join(gallery, `${name}-${theme}.png`), Buffer.from(png.split(",")[1], "base64"));
  }
}

test.describe.configure({ mode: "serial" });

test.beforeAll(async () => {
  site = createServer((_req, r) => r.writeHead(200, { "content-type": "text/html" }).end(PAGE));
  await new Promise<void>((r) => site.listen(0, "127.0.0.1", r));
  siteUrl = `http://127.0.0.1:${(site.address() as AddressInfo).port}/`;
  await rig.start();
  await owner("chat", "send", "cos", "Can you set up my window for the release?");
  app = await electron.launch({
    args: [resolve(import.meta.dirname, "../.."), ...(process.platform === "linux" ? ["--no-sandbox", "--disable-lcd-text"] : []), ...(gallery ? ["--force-device-scale-factor=2"] : [])],
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: join(rig.dir, "desktop-home"),
      DISPLAY: process.env.DISPLAY ?? "",
      XAUTHORITY: process.env.XAUTHORITY ?? "",
      AXE_SERVER: rig.url,
      AXE_TOKEN: rig.ownerToken,
      AXE_DESKTOP_USER_DATA: mkdtempSync(join(tmpdir(), "axe-rc-ask-")),
    },
  });
  page = await app.firstWindow();
  await expect(page.locator("[data-form]").first()).toHaveAttribute("data-form", "side", { timeout: 30_000 });
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentBounds({ x: 0, y: 0, width: 1280, height: 800 }));
  await expect.poll(() => rig.cliWith(rig.ownerToken, null, "rc", "list").out, { timeout: 30_000 }).toContain(hostname());
  await dismissOffer(app);
  run = await rig.mintBotRun("rc-ask-1");
  const first = start("set", "companion.side=right");
  await page.getByTestId("rc-consent-always").click({ timeout: 10_000 });
  expect((await first.done).ok).toBe(true);
});

test.afterAll(async () => {
  await app?.close();
  rig.stop();
  site?.close();
});

test("the press reaches the waiting command, and the button's steps are done by then", async () => {
  const asked = start("ask", "Where do you want the chat?", "--buttons", "Left=left,Leave it=no", "--on", "left=set companion.side=left", "--at", "chat");
  const q = await shown();
  const chat = (await find('[data-testid="hud-card"]'))!;
  expect(q.x + q.width).toBeLessThanOrEqual(chat.x);
  await shot("1-question-at-chat");
  await press("Left");
  const r = await asked.done;
  expect(r.ok, r.err).toBe(true);
  expect(r.out).toContain("pressed: left (Left)");
  expect(r.out).toContain("1 set companion.side: ");
  await expect(page.locator("[data-form]").first()).toHaveAttribute("data-side", "left");
  await expect.poll(() => find(QUESTION)).toBeNull();
  // The press is an answer, not the owner at work: the bot goes on at once.
  await bot("set", "companion.width=400");
  await shot("2-after-the-press");
  await bot("set", "companion.side=right");
});

test("over a web pane the question takes the owner's click and text", async () => {
  await bot("do", "workspace.pane.open", "widget=axe.browser", `bindings=${JSON.stringify({ url: siteUrl })}`);
  await expect.poll(() => find("h1", "Status page"), { timeout: 20_000 }).toMatchObject({ native: true });
  // The page follows the canvas to its new side (the chat has just moved to the right).
  await expect.poll(async () => (await find("h1", "Status page"))!.x).toBeLessThan(80);
  const asked = start("ask", "What should the release be called?", "--buttons", "Use this name=name,You choose=any", "--text", "Release name");
  await expect.poll(() => find(QUESTION), { timeout: 10_000 }).toMatchObject({ native: true });
  await shown();
  await shot("3-question-with-text");
  await click((await find('[data-testid="rc-question-text"]'))!);
  await app.evaluate(({ BrowserWindow, webContents }) => {
    const focused = webContents.getAllWebContents().find((w) => w.isFocused() && w !== BrowserWindow.getAllWindows()[0].webContents);
    for (const c of "Harbor") focused?.sendInputEvent({ type: "char", keyCode: c });
  });
  await press("Use this name");
  const r = await asked.done;
  expect(r.out).toContain("pressed: name");
  expect(r.out).toContain("text: Harbor");
});

test("dismissed is an answer too", async () => {
  const asked = start("ask", "Keep this page open?", "--buttons", "Keep=keep,Close=close");
  await shown();
  await click((await find('[data-testid="rc-question-dismiss"]'))!);
  expect((await asked.done).out).toContain("dismissed");
});

test("four long buttons fit beside the full chat and in the smallest window", async () => {
  const resize = (width: number, height: number) => app.evaluate(({ BrowserWindow }, b) => BrowserWindow.getAllWindows()[0].setContentBounds({ x: 0, y: 0, ...b }), { width, height });
  await bot("set", "companion.form=full");
  const asked = start("ask", "The build is green and the notes are written. What should I do with the release now?", "--buttons", "Publish it now=now,Publish it tomorrow morning=morning,Show me the notes first=notes,Leave it to me=me");
  await shown();
  const box = (await find('[data-testid="hud-card"] [data-composer-row]'))!;
  const q = (await find(QUESTION))!;
  expect(q.y + q.height).toBeLessThanOrEqual(box.y);
  await shot("8-full-chat");
  await resize(560, 480);
  await expect.poll(async () => { const s = (await find(QUESTION))!; return s.x >= 0 && s.y >= 0 && s.x + s.width <= 560 && s.y + s.height <= 480; }).toBe(true);
  await shot("9-smallest-window");
  await click((await find('[data-testid="rc-question-dismiss"]'))!);
  await asked.done;
  await resize(1280, 800);
  await bot("set", "companion.form=side");
});

test("unanswered, it goes on in the chat with its buttons", async () => {
  const asked = start("--timeout", "2", "ask", "Shall I post the release notes now?", "--buttons", "Post them=post,Not yet=wait");
  await shown();
  await expect(asked.done).resolves.toMatchObject({ ok: true, out: expect.stringContaining("no answer in the window") });
  await expect.poll(() => find(QUESTION)).toBeNull();
  await expect(page.getByTestId("hud-card").getByText("Shall I post the release notes now?")).toBeVisible();
  await shot("4-moved-to-chat");
  await page.getByTestId("hud-card").getByRole("button", { name: "Post them" }).click();
  await expect.poll(async () => owner("chat", "log", String(await chatId()))).toContain("Post them");
});

test("it points at the message box, drafts there and never over the owner's text", async () => {
  await page.waitForTimeout(2500); // the owner's press in the chat paused the bot for 2 s
  await bot("do", "ui.highlight", "at=message-box", "caption=Write to me here at any time", "seconds=30");
  await shown('[data-testid="rc-highlight-caption"]');
  await expect(page.getByTestId("rc-highlight")).toBeVisible();
  await shot("5-highlight");
  await bot("do", "chat.draft", "text=Please post the notes at 5 pm.");
  const box = page.getByTestId("hud-card").getByRole("textbox").first();
  await expect(box).toContainText("Please post the notes at 5 pm.");
  await shot("6-draft");
  // The owner uses the control: the highlight has done its job.
  await box.click();
  await expect(page.getByTestId("rc-highlight")).toBeHidden();
  await page.keyboard.press("End");
  await page.keyboard.type(" Thanks!");
  await page.waitForTimeout(2500);
  const refused = await start("do", "chat.draft", "text=Something else").done;
  expect(refused.ok).toBe(false);
  expect(refused.err).toContain("rc_draft_taken");
  await expect(box).toContainText("Thanks!");
});

test("it opens a thread by its id and jumps to a message", async () => {
  const chat = await chatId();
  const old = JSON.parse(await owner("chat", "send", String(chat), "The checklist: tag, notes, downloads.", "--json")) as { id: number };
  for (let i = 0; i < 25; i++) await owner("chat", "send", String(chat), `Update ${i + 1}: still going.`);
  await expect(page.getByText("Update 25: still going.")).toBeVisible();
  await expect(page.getByText("The checklist: tag")).not.toBeInViewport();
  await bot("do", "chat.open", `chat=${chat}`, `message=${old.id}`);
  await expect(page.getByText("The checklist: tag")).toBeInViewport();
  await shot("7-jump");
});

test("revoked between question and press, the steps do not run", async () => {
  const asked = start("ask", "Dock the chat on the left?", "--buttons", "Yes=yes,No=no", "--on", "yes=set companion.side=left");
  await shown();
  await page.evaluate(() => (window as unknown as { axe: { setAppSettings(s: unknown): Promise<unknown> } }).axe.setAppSettings({ rc: { allowedBots: [] } }));
  await expect.poll(() => find(QUESTION)).toBeNull();
  const r = await asked.done;
  expect(r.ok).toBe(false);
  expect(r.err).toContain("rc_ended");
  await expect(page.locator("[data-form]").first()).toHaveAttribute("data-side", "right");
});
