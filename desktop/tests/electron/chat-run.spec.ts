/**
 * The chat's status line as the way to a run, in the built app on a real
 * local axe whose node runs a stand-in CLI: the live step and time, the last
 * run when idle, each click mode, a thread, two bots at once, the arrows, a
 * pane that follows the chat, and View run on a message the run wrote. All
 * content is synthetic.
 *
 * With AXE_RC_GALLERY_DIR it keeps pictures, light and dark.
 * Needs a display: on headless Linux run it under `xvfb-run -a`.
 */
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { appendFileSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { BotRun } from "@axe-os/api-types";
import { FakeLog } from "../lab/runs";
import { LocalAxe } from "./axe-server";
import { dismissOffer } from "./dismiss-offer";
import { gallery, galleryArgs } from "./gallery";
import { standIn } from "./stand-in";

const MOD = process.platform === "darwin" ? "Meta" : "Control";
const axe = new LocalAxe();
let app: ElectronApplication;
let page: Page;
/** The chat with `cos`, and its thread once open. */
let chat: number;
let thread: number;

/** Each run's log is `run-<id>.jsonl`, followed until `<file>.end` is there. */
const file = (run: number) => join(axe.dir, `run-${run}.jsonl`);
const log = () => new FakeLog({ started_at: new Date().toISOString() } as BotRun);
const write = (run: number, l: FakeLog) => appendFileSync(file(run), l.lines.splice(0).map((x) => `${x.text}\n`).join(""));
const works = (run: number, description: string) => write(run, log().step("Bash", { command: "rg -n 'status line' src | head", description }, 0));
const ends = (run: number) => writeFileSync(`${file(run)}.end`, "");

type Run = { id: number; bot: string; context: string; live: boolean };
const runs = (id: number) => axe.api<Run[]>("GET", `/api/bot-runs?context=axe_chat:${id}`);
/** The chat's live run, once there is one after run `past`. */
async function started(id: number, past = 0): Promise<number> {
  let run: Run | undefined;
  await expect.poll(async () => (run = (await runs(id)).find((r) => r.live && r.id > past))?.id ?? 0, { timeout: 60_000 }).toBeGreaterThan(0);
  return run!.id;
}
/** A message sent from elsewhere, so the window keeps its focus and its modal. */
const post = (id: number, text: string) => axe.api("POST", `/api/chats/${id}/messages`, { text, client: "headless_cli", idempotency_key: text });
/** A message from run `run` itself, sent with the token its node gave it. */
async function answers(run: number, id: number, text: string) {
  const res = await fetch(`${axe.url}/api/chats/${id}/messages`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-axe-protocol": "2", authorization: `Bearer ${readFileSync(`${file(run)}.token`, "utf8")}` },
    body: JSON.stringify({ text, client: "headless_cli" }),
  });
  expect(res.status).toBe(201);
}
const over = (id: number) => expect.poll(async () => (await runs(id)).some((r) => r.live), { timeout: 60_000 }).toBe(false);

const pane = (which: "primary" | "thread") => page.locator(`[data-pane="${which}"]`);
const line = (which: "primary" | "thread" = "primary") => pane(which).getByTestId("bot-status");
const open = (which: "primary" | "thread" = "primary") => line(which).getByRole("button", { name: /open/ });
const modal = () => page.getByTestId("preview-modal");
const view = (run: number) => page.getByTestId(`run-view-bot-${run}`).locator("visible=true");
const say = async (which: "primary" | "thread", text: string) => {
  await pane(which).locator(`[data-composer="${which}"]`).click();
  await page.keyboard.type(text);
  await page.keyboard.press("Enter");
};
const size = (width: number, height: number) => app.evaluate(({ BrowserWindow }, b) => BrowserWindow.getAllWindows()[0].setContentBounds({ x: 0, y: 0, ...b }), { width, height });
/** What the app has asked the server for since the last call, logs only. */
const logReads = () => app.evaluate(() => (globalThis as unknown as { reads: string[] }).reads.splice(0).filter((u) => /\/(log|meta)(\?|$)/.test(u)).length);

test.describe.configure({ mode: "serial" });

test.beforeAll(async () => {
  standIn(axe, `case "$*" in *"bot created"*) exit 0;; esac\nf="${axe.dir}/run-$AXE_BOT_RUN.jsonl"\nprintf %s "$AXE_TOKEN" > "$f.token"\n[ -e "$f" ] || : >> "$f"`);
  await axe.start();
  for (const name of ["cos", "ops"]) {
    const bot = join(axe.dir, `${name}.json`);
    writeFileSync(bot, JSON.stringify({ name, agent: "claude-1" }));
    // The server knows the runtime once the node has reported it.
    await expect(() => axe.cli("bot", "add", "--file", bot)).toPass({ timeout: 30_000 });
  }
  chat = (await axe.api<{ id: number }>("POST", "/api/chats/pair", { with: "cos" })).id;
  app = await electron.launch({
    args: [resolve(import.meta.dirname, "../.."), ...(process.platform === "linux" ? ["--no-sandbox", "--disable-lcd-text"] : []), ...galleryArgs],
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: join(axe.dir, "desktop-home"),
      DISPLAY: process.env.DISPLAY ?? "",
      XAUTHORITY: process.env.XAUTHORITY ?? "",
      AXE_SERVER: axe.url,
      AXE_TOKEN_FILE: join(axe.dir, "no-token"),
      AXE_DESKTOP_USER_DATA: mkdtempSync(join(tmpdir(), "axe-chat-run-app-")),
    },
  });
  await app.evaluate(({ net }) => {
    const reads: string[] = ((globalThis as unknown as { reads: string[] }).reads = []);
    const real = net.fetch.bind(net);
    net.fetch = (input, init) => (reads.push(String(input)), real(input, init));
  });
  page = await app.firstWindow();
  await expect(page.getByRole("button", { name: "Switch chat (current: cos)" })).toBeVisible({ timeout: 30_000 });
  await size(1280, 800);
  await dismissOffer(app);
});

test.afterAll(async () => {
  await app?.close();
  axe.stop();
});

let first: number;
test("before the first run the line is only words; at work it shows the step and the time", async () => {
  await expect(line()).toContainText("Idle");
  await expect(open()).toHaveCount(0);
  await gallery(app, page, "s2-1-never-run");
  await say("primary", "Show me what the agent is doing while it works.");
  first = await started(chat);
  works(first, "Reading the chat status line");
  await expect(line()).toContainText("Working…");
  await expect(line()).toContainText("Reading the chat status line", { timeout: 20_000 });
  await expect(line()).toContainText(/\d+s/);
  await page.mouse.move(5, 5);
  await gallery(app, page, "s2-2-working");
  await open().hover();
  await gallery(app, page, "s2-3-working-hover");
  // Nothing read the log so far.
  expect(await logReads()).toBe(0);
});

test("a very long step is cut, and nothing moves: not the message box, not the line", async () => {
  const boxes = async () => [await pane("primary").locator('[data-composer="primary"]').boundingBox(), (await line().boundingBox())!.height, (await line().boundingBox())!.y];
  const before = await boxes();
  works(first, `Comparing ${"every part of the list with the one before it, ".repeat(6)}`);
  await expect(line()).toContainText("Comparing every part", { timeout: 20_000 });
  expect(await boxes()).toEqual(before);
  expect(await line().evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  // The time stays whole beside it.
  const time = line().getByText(/^\d+(m \d\d)?s$/);
  expect(await time.evaluate((el) => el.scrollWidth <= el.clientWidth && getComputedStyle(el).fontVariantNumeric)).toBe("tabular-nums");
  await page.mouse.move(5, 5);
  await gallery(app, page, "s2-4-long-step-side-chat");
  await page.emulateMedia({ reducedMotion: "reduce" });
  expect(await line().locator("[data-working-glyph]").evaluate((g) => g.getAnimations().length)).toBe(0);
  await expect(open()).toBeEnabled();
  await page.emulateMedia({ reducedMotion: null });
});

test("a click opens the live run in a modal, by keyboard too; with ⌘ a pane, with ⌘⇧ a tab", async () => {
  await open().click();
  await expect(modal().getByTestId("run-start")).toContainText("Show me what the agent is doing");
  await expect(modal().getByTestId("run-status")).toContainText("Running");
  await expect.poll(logReads).toBeGreaterThan(0);
  await gallery(app, page, "s2-5-modal");
  await page.keyboard.press("Escape");
  await expect(modal()).toHaveCount(0);
  await expect(open()).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(modal()).toBeVisible();
  await page.keyboard.press("Escape");

  await open().click({ modifiers: [MOD] });
  await expect(view(first)).toHaveCount(1);
  await expect(modal()).toHaveCount(0);
  await page.mouse.move(5, 5);
  await gallery(app, page, "s2-6-pane");
  await open().click({ modifiers: [MOD, "Shift"] });
  const tabs = page.locator('[role="tab"][data-tab-id]');
  await expect(tabs).toHaveCount(2);
  await expect(tabs.last()).toHaveAttribute("aria-selected", "true");
  await expect(view(first)).toHaveCount(1);
  await tabs.last().hover();
  await page.locator('[data-testid^="canvas-tab-close-"]').last().click();
  await expect(view(first)).toHaveCount(1);
});

test("a step without a description keeps its command; the open step shows it either way", async () => {
  write(first, log().step("Bash", { command: "git status --short" }, 0));
  await expect(line()).toContainText("Bash: git status --short", { timeout: 20_000 });
  await page.mouse.move(5, 5);
  await gallery(app, page, "s3-1-raw-command");
  works(first, "Comparing the two lists");
  await expect(line().getByText("Comparing the two lists", { exact: true })).toBeVisible({ timeout: 20_000 });
  await gallery(app, page, "s3-2-described-step");
  await view(first).getByRole("button", { name: /Comparing the two lists/ }).click();
  await expect(view(first).getByText("$ rg -n 'status line' src | head")).toBeVisible();
  await gallery(app, page, "s3-3-run-view-step");
});

let second: number;
test("idle, the same click opens the last run; the pane goes on to the next one", async () => {
  ends(first);
  await over(chat);
  await expect(line()).toContainText("Idle");
  await expect(line().getByText(/Last run/)).toBeHidden();
  await open().hover();
  await expect(line().getByText(/Last run, \d/)).toBeVisible();
  await gallery(app, page, "s2-7-idle-hover");
  await open().click();
  await expect(modal().getByTestId(`run-view-bot-${first}`)).toBeVisible();

  // The next run starts: the modal stays on its run, the pane behind it moves on.
  await post(chat, "And the next part.");
  second = await started(chat, first);
  works(second, "Reading the next part");
  await expect(page.locator('[data-widget-id="axe.run"]').getByTestId(`run-view-bot-${second}`)).toBeAttached({ timeout: 20_000 });
  await expect(modal().getByTestId(`run-view-bot-${first}`)).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(view(second)).toHaveCount(1);
});

test("the arrows go to the chat's older and newer runs; back on an older one, the pane stays", async () => {
  const older = page.getByRole("button", { name: "Older run" });
  const newer = page.getByRole("button", { name: "Newer run" });
  await expect(newer).toHaveAttribute("aria-disabled", "true");
  await older.click();
  await expect(view(first)).toHaveCount(1);
  await expect(older).toHaveAttribute("aria-disabled", "true");
  await gallery(app, page, "s2-8-pane-older-run");
  ends(second);
  await over(chat);
  await post(chat, "One more.");
  const third = await started(chat, second);
  works(third, "Checking once more");
  await expect(line()).toContainText("Checking once more", { timeout: 20_000 });
  await expect(view(first)).toHaveCount(1);
  await newer.focus();
  await page.keyboard.press("Enter");
  await expect(view(second)).toHaveCount(1);
  await page.keyboard.press("Enter");
  await expect(view(third)).toHaveCount(1);
  // At the newest one again, it follows again.
  ends(third);
  await over(chat);
  await post(chat, "The last one.");
  second = await started(chat, third);
  works(second, "Sorting the notes");
  await expect(view(second)).toHaveCount(1, { timeout: 20_000 });
});

test("a thread and another bot's chat each open their own run, all at work at once", async () => {
  const root = pane("primary").locator("article").filter({ hasText: "Show me what the agent" });
  await root.hover();
  await root.getByRole("button", { name: "Reply in thread" }).click();
  await say("thread", "Look at this part only.");
  await expect.poll(async () => (thread = (await axe.api<{ chats: { id: number }[] }>("GET", `/api/chats?parent_chat_id=${chat}`)).chats[0]?.id ?? 0), { timeout: 20_000 }).toBeGreaterThan(0);
  const own = await started(thread);
  works(own, "Reading only this part");
  await expect(line("thread")).toContainText("Reading only this part", { timeout: 20_000 });
  await size(1500, 800);
  await page.getByTestId("chrome-chat-layout").click();
  await expect(line("primary")).toContainText("Sorting the notes");
  await page.mouse.move(5, 5);
  await gallery(app, page, "s2-9-chat-and-thread");
  await open("thread").click();
  await expect(modal().getByTestId(`run-view-bot-${own}`)).toBeVisible();
  await expect(modal().getByTestId("run-start")).toContainText("Look at this part only.");
  await page.keyboard.press("Escape");
  await open("primary").click();
  await expect(modal().getByTestId(`run-view-bot-${second}`)).toBeVisible();
  await page.keyboard.press("Escape");

  const other = (await axe.api<{ id: number }>("POST", "/api/chats/pair", { with: "ops" })).id;
  await post(other, "Check the disks.");
  const disks = await started(other);
  works(disks, "Checking the disks");
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.locator('[data-control="sidebar-chat"]').filter({ hasText: "ops" }).first().click();
  await expect(line("primary")).toContainText("Checking the disks", { timeout: 20_000 });
  await expect(line("primary")).toContainText("ops");
  await open("primary").click();
  await expect(modal().getByTestId(`run-view-bot-${disks}`)).toBeVisible();
  await expect(modal().getByRole("button", { name: "Older run" })).toHaveAttribute("aria-disabled", "true");
  await page.keyboard.press("Escape");
  for (const id of [disks, own, second]) ends(id);
});

test("View run on a bot's message opens the run that wrote it, by the click rule", async () => {
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.locator('[data-control="sidebar-chat"]').filter({ hasText: "cos" }).first().click();
  await over(chat);
  await post(chat, "What changed in the notes?");
  const wrote = await started(chat, second);
  works(wrote, "Comparing the notes with last week");
  await answers(wrote, chat, "Two notes are new: one on the release and one on the disks.");
  ends(wrote);
  await over(chat);
  // A later run, so the chat's last run is not the message's.
  await post(chat, "Thanks.");
  const later = await started(chat, wrote);
  ends(later);
  await over(chat);

  const bubble = (text: string) => pane("primary").locator("article").filter({ hasText: text });
  const menu = async (text: string) => {
    await bubble(text).hover();
    await bubble(text).getByRole("button", { name: "More actions" }).click();
  };
  const item = page.getByRole("menuitem", { name: "View run" });
  await menu("Thanks.");
  await expect(page.getByRole("menuitem", { name: "Edit" })).toBeVisible();
  await expect(item).toHaveCount(0);
  await page.keyboard.press("Escape");

  await menu("Two notes are new");
  await item.hover();
  await gallery(app, page, "s3-4-menu");
  await item.click();
  await expect(modal().getByTestId(`run-view-bot-${wrote}`)).toBeVisible();
  await gallery(app, page, "s3-5-modal");
  await expect(item).toHaveCount(0); // While the menu closes, Escape is still its own.
  await page.keyboard.press("Escape");
  await expect(modal()).toHaveCount(0);

  // By keyboard: the menu, its item, and back.
  await bubble("Two notes are new").getByRole("button", { name: "More actions" }).focus();
  await page.keyboard.press("Enter");
  await expect(item).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(modal().getByTestId(`run-view-bot-${wrote}`)).toBeVisible();
  await expect(item).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(modal()).toHaveCount(0);

  await menu("Two notes are new");
  await item.click({ modifiers: [MOD] });
  await expect(view(wrote)).toHaveCount(1);
  await expect(modal()).toHaveCount(0);
  await gallery(app, page, "s3-6-pane");
  const tabs = page.locator('[role="tab"][data-tab-id]');
  await menu("Two notes are new");
  await item.click({ modifiers: [MOD, "Shift"] });
  await expect(tabs).toHaveCount(2); // One tab alone has no tab bar.
  await expect(view(wrote)).toHaveCount(1);

  await size(760, 700);
  await menu("Two notes are new");
  await item.hover();
  await gallery(app, page, "s3-7-menu-narrow");
  await item.click();
  await expect(modal().getByTestId(`run-view-bot-${wrote}`)).toBeVisible();
  await gallery(app, page, "s3-8-modal-narrow");
});
