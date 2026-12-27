/**
 * The tour (`/onboard`, Show me around) end to end in the built app on a real
 * local axe: the test is the bot's node, so it answers as the bot would, with
 * a run's own token. The bot controls the window during the tour without a
 * question and is asked again once it is over.
 *
 * With AXE_RC_GALLERY_DIR it keeps a picture of every step, light and dark.
 * Needs a display: on headless Linux run it under `xvfb-run -a`.
 */
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { FRESH_UI_STATE } from "../../src/shared/fresh-ui-state";
import { BotRig, type BotRun } from "./bot-rig";
import { gallery, galleryArgs } from "./gallery";

const rig = new BotRig();
const userData = mkdtempSync(join(tmpdir(), "axe-tour-"));
let app: ElectronApplication;
let page: Page;
const shot = (name: string) => gallery(app, page, name);
const card = () => page.getByTestId("tour");
const press = (name: string) => card().getByRole("button", { name, exact: true }).click();

/** The bot's own `axe`, in its run. */
async function bot(run: BotRun, ...args: string[]) {
  const r = await rig.spawnCliWith(run.token, `bot:${rig.bot}`, ...args).done;
  expect(r.ok, `axe ${args.join(" ")}\n${r.err}`).toBe(true);
  return r.out;
}
const size = (width: number, height: number) =>
  app.evaluate(({ BrowserWindow }, s) => BrowserWindow.getAllWindows()[0].setContentBounds({ x: 0, y: 0, ...s }), { width, height });

async function launch() {
  app = await electron.launch({
    args: [resolve(import.meta.dirname, "../.."), ...(process.platform === "linux" ? ["--no-sandbox", "--disable-lcd-text"] : []), ...galleryArgs],
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: join(rig.dir, "desktop-home"),
      DISPLAY: process.env.DISPLAY ?? "",
      XAUTHORITY: process.env.XAUTHORITY ?? "",
      AXE_SERVER: rig.url,
      AXE_TOKEN: rig.ownerToken,
      AXE_DESKTOP_USER_DATA: userData,
    },
  });
  page = await app.firstWindow();
  await expect(page.locator("[data-form]").first()).toBeVisible({ timeout: 30_000 });
  await size(1280, 800);
}

const PAGE = `# Tide table

A small web page that shows today's high and low water for one harbour.

## How it is put together

| Part | What it does |
| --- | --- |
| \`index.html\` | The page and its table |
| \`tides.js\` | Reads the harbour's times and draws them |
| \`data/\` | One file of times per harbour, for this year |

## The most useful next step

The times end on 31 December. Load next year's file now, so the page is not empty on New Year's Day.
`;

test.describe.configure({ mode: "serial" });

test.beforeAll(async () => {
  await rig.start();
  await launch();
  await expect.poll(() => rig.cliWith(rig.ownerToken, null, "rc", "list").out, { timeout: 30_000 }).toContain(hostname());
  // The profile of AXE_SERVER is not a new one: give it what a new one starts with (full chat, and the bot greets).
  await page.evaluate((s) => (window as unknown as { axe: { setUiState(s: unknown): void } }).axe.setUiState(s), FRESH_UI_STATE);
  const saved = join(userData, "ui-state.json");
  await expect.poll(() => existsSync(saved)).toBe(true);
  await app.close();
  const states = JSON.parse(readFileSync(saved, "utf8")) as { workspaces: Record<string, unknown> };
  for (const id of Object.keys(states.workspaces)) states.workspaces[id] = FRESH_UI_STATE;
  writeFileSync(saved, JSON.stringify(states));
  await launch();
  await expect(page.getByTestId("first-chat")).toBeVisible({ timeout: 30_000 });
});

test.afterAll(async () => {
  await app?.close();
  rig.stop();
});

test("a first-time owner gets a page about their own work, beside the chat", async () => {
  await shot("01-first-chat");
  await page.getByRole("button", { name: /^Show me around/ }).click();
  await expect(card()).toContainText("What are you working on?");
  await shot("02-what-are-you-working-on");
  await card().getByRole("button", { name: /^A code project/ }).click();
  await card().getByLabel("Where is the project?").fill("~/Projects/tide-table");
  await shot("03-the-project");
  await press("Start");
  await expect(card()).toHaveAttribute("data-step", "result");

  const run = await rig.chatRun("tour-1");
  await bot(run, "chat", "send", run.chat, "On it. I read it first and change nothing.");
  await expect(card()).toContainText("Reading tide-table");
  await shot("04-reading");
  const file = join(rig.dir, "page.md");
  writeFileSync(file, PAGE);
  await bot(run, "doc", "set", "getting-started/tide-table.md", file);
  await bot(run, "chat", "send", run.chat, "It is a small web page with one harbour's tide times. It works, but the times end on 31 December, so next year's file is the thing to do first.");
  await rig.finish(run);
  await expect(card()).toContainText("Your page is ready");
  await shot("05-page-ready");
  await press("Show it");
  await expect(card()).toContainText("This space is the canvas");
  await expect(page.locator("[data-form]").first()).toHaveAttribute("data-form", "side");
  await expect(page.getByTestId("rc-highlight")).toBeVisible();
  await expect(page.getByTestId("canvas-workspace")).toContainText("The most useful next step");
  await shot("06-the-canvas");
  await press("Next");
});

test("the bot starts a task and shows it itself, without a question", async () => {
  await shot("07-background-offer");
  await press("Start it");
  const run = await rig.chatRun("tour-2");
  const id = (await bot(run, "task", "add", "--title", "Load next year's tide times", "--owner", "bot:cos", "--detail", "Find the file for next year.")).match(/\d+/)![0];
  await bot(run, "rc", "do", "workspace.pane.open", "widget=axe.task", `bindings=${JSON.stringify({ taskId: Number(id) })}`);
  await expect(page.getByTestId("rc-consent-always")).toHaveCount(0);
  await bot(run, "chat", "send", run.chat, `I started task #${id} for next year's times. I tell you here when it is done.`);
  // No node has room for it: it has not started, and it may never.
  await expect(card()).toContainText(`Task #${id} is waiting to start`);
  await shot("08a-the-task-waits");
  const state = async (...set: string[]) => expect(rig.cliWith(rig.ownerToken, null, "task", "set", id, ...set).ok).toBe(true);
  await state("--state", "escalated", "--note", "no runtime can run it");
  await expect(card()).toContainText(`Task #${id} needs you`);
  await expect(card()).not.toContainText("I started");
  await shot("08b-the-task-could-not-start");
  await state("--state", "in_progress", "--note", "it runs");
  await expect(card()).toContainText(`I started task #${id}`);
  await expect(card().getByRole("button", { name: "Show it" })).toHaveCount(0);
  await shot("08-the-task");
  await rig.finish(run);
  await press("Next");
});

test("a routine only on a yes; then the bot has to ask again", async () => {
  await shot("09-routine-offer");
  await press("Every morning");
  const run = await rig.chatRun("tour-3");
  const file = join(rig.dir, "routine.json");
  writeFileSync(file, JSON.stringify({ name: "tide-table-morning", cron: "0 9 * * *", timezone: "UTC", title: "Look at the tide table", detail: "Tell the owner what is new." }));
  await bot(run, "routine", "add", "--file", file, "--owner", "bot:cos");
  await bot(run, "chat", "send", run.chat, "Done. Every morning at 9:00 I look at it and tell you here what is new.");
  await expect(card()).toContainText("Your routine is on");
  await shot("10-the-routine");
  await press("Next");
  await expect(card()).toHaveAttribute("data-step", "name");
  const after = await rig.spawnCliWith(run.token, "bot:cos", "rc", "set", "--no-wait", "companion.side=left").done;
  expect(after.ok).toBe(false);
  expect(after.err).toContain("rc_consent_pending");
  await page.getByTestId("rc-consent-deny").click();
  await rig.finish(run);
});

test("a new name and the menu end it", async () => {
  await shot("11-a-name");
  await card().getByLabel("Name").fill("harbor");
  await press("Rename");
  await expect(card()).toContainText("That is the tour");
  await expect(page.getByTestId("chat-title-trigger")).toContainText("harbor");
  rig.bot = "harbor";
  // The card has grown: the last message is still all there above it.
  await expect(page.locator('[data-pane="thread"] [data-control="chat-to-end"]')).toHaveCount(0);
  await shot("12-the-menu");
  await card().getByRole("button", { name: /shortcuts$/ }).click();
  await shot("13-shortcuts");
  await press("Telegram");
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.waitForTimeout(2500);
  await shot("14-telegram");
  await page.keyboard.press("Escape");
  await press("Done");
  await expect(card()).toHaveCount(0);
  await expect(page.getByTestId("notify-offer")).toBeVisible();
  await shot("15-after-the-tour");
  // The offer as a strip in full chat, on one line; and at the smallest window.
  await page.keyboard.press("Control+Shift+B");
  await expect(page.locator("[data-form]").first()).toHaveAttribute("data-form", "full");
  await shot("16-notifications-full");
  await page.getByRole("button", { name: "Close thread" }).click();
  await size(560, 480);
  await shot("17-notifications-smallest");
  await size(1280, 800);
  await page.getByTestId("notify-offer").getByRole("button", { name: "Not now" }).click();
  await page.keyboard.press("Control+Shift+B");
});

test("run again, stopped, continued, and a bot without an AI account", async () => {
  const composer = page.locator('[data-pane="primary"] [data-composer-input]');
  await composer.click();
  await page.keyboard.type("/onb");
  // Enter ahead of the list would send the text as a message.
  await expect(page.locator('[data-slash-option="onboard"]')).toBeVisible();
  await shot("18-onboard-command");
  await page.keyboard.press("Enter");
  await expect(composer.locator('[data-slash-command="onboard"]')).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(card()).toContainText("What are you working on?");
  await size(560, 480);
  await shot("19-smallest-first-step");
  await size(1280, 800);
  await card().getByRole("button", { name: /^Research/ }).click();
  await card().getByLabel("What do you want to know?").fill("Where next year's tide times come from");
  await press("Start");
  await expect(card()).toHaveAttribute("data-step", "result");
  await press("Stop tour");
  await expect(card()).toContainText("The tour is paused");
  await shot("20-paused");
  await press("Continue");
  await shot("21-no-account");
  const run = await rig.chatRun("tour-4");
  await expect(card()).toContainText("Working on your page");
  await rig.finish(run);
  // It ended without a word, and this axe has no AI account at all: that comes first.
  await expect(card()).toContainText("No AI account is connected");
  await size(560, 480);
  await shot("22-smallest-no-account");
  await press("Go on without it");
  await expect(card()).toContainText("Bigger work runs as a task");
  await shot("23-smallest-task");
});
