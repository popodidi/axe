/**
 * A bot at the app's controls (`axe rc`), end to end: the built app, a real
 * local axe and the token of a bot run, so every answer takes the way it
 * takes in use (renderer, preload, Main, server, CLI).
 */
import { expect, test } from "@playwright/test";
import { RcApp } from "./rc-app";

const rc = new RcApp();
const { bot } = rc;
const canvas = async () => (JSON.parse(await bot("show", "workspace.layout", "--json")) as { state: Record<string, unknown> }).state;

test.describe.configure({ mode: "serial" });
test.beforeAll(() => rc.launch("Can you set up my window for the release?"));
test.afterAll(() => rc.close());

test("sizes the window", async () => {
  const size = () => rc.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getBounds());
  await bot("set", 'window.size={"width":900,"height":640}');
  await expect.poll(size).toMatchObject({ width: 900, height: 640 });
  expect(await rc.refused("set", 'window.size={"width":200,"height":640}')).toContain("rc_invalid");
  await bot("set", 'window.size={"width":1280,"height":800}');
  await expect.poll(size).toMatchObject({ width: 1280, height: 800 });
});

test("saves a layout, opens it again, and takes that back", async () => {
  await bot("do", "workspace.pane.open", "widget=axe.pulse");
  await bot("do", "workspace.pane.split", "widget=axe.tasks", "position=right");
  const two = await canvas();
  await bot("do", "workspace.layouts.save", "name=Release week");
  expect(await rc.refused("do", "workspace.layouts.save", "name=release week")).toContain("rc_conflict");
  await bot("do", "workspace.pane.open", "widget=axe.fleet");
  const three = await canvas();
  await bot("do", "workspace.layouts.open", "name=Release week");
  await expect.poll(canvas).toEqual(two);
  await bot("do", "workspace.undo");
  await expect.poll(canvas).toEqual(three);
  await bot("do", "workspace.redo");
  await expect.poll(canvas).toEqual(two);
});

test("searches, previews, goes back and clicks a button that has no entry", async () => {
  const { page } = rc;
  await bot("do", "search.open", "query=pulse");
  await expect(page.locator('[data-control="cmdk-input"]')).toHaveValue("pulse");
  await bot("do", "ui.back");
  await expect(page.locator('[data-control="cmdk-input"]')).toHaveCount(0);
  await bot("do", "ui.preview", "target=doc:notes/release.md");
  expect(await bot("do", "ui.back")).toContain("preview");
  await expect.poll(() => bot("do", "ui.controls")).toContain("chat.switcher");
  await bot("do", "ui.click", "command=chat.switcher");
  await expect(page.locator('[data-axe-layer="title-popover"]')).toBeVisible();
  expect(await bot("do", "ui.back")).toContain("title_popover");
  expect(await rc.refused("do", "ui.click", "command=message.send")).toContain("rc_denied");
});

test("asks for an update check but cannot install one", async () => {
  expect(await bot("show", "settings.updates", "--json")).toContain('"version"');
  expect(await rc.refused("do", "settings.updates.install")).toContain("rc_denied");
});

test("a pane opened under the full chat makes room, unless the command sets the chat itself", async () => {
  const form = rc.page.locator("[data-form]").first();
  const goals = rc.page.getByTestId("canvas-workspace").getByText("Goals", { exact: true }).first();
  await bot("set", "companion.form=full");
  await rc.shot("room-1-full-chat");
  await bot("do", "workspace.pane.open", "widget=axe.goals");
  await expect(form).toHaveAttribute("data-form", "side");
  await expect(goals).toBeVisible();
  await expect.poll(async () => (await rc.find('[data-testid^="canvas-pane-"]', "Goals"))?.onTop).toBe(true);
  await rc.shot("room-2-after-open");
  await rc.page.getByTestId("rc-undo-one").click();
  await expect(form).toHaveAttribute("data-form", "full");
  await rc.page.waitForTimeout(2500); // the owner's click paused the bot for 2 s
  await bot("run", "do workspace.pane.open widget=axe.goals", "set companion.form=full");
  await expect(form).toHaveAttribute("data-form", "full");
  await bot("set", "companion.form=side");
});

// Last: taking over ends the bot's control for this run.
test("Undo in the title bar puts the canvas back after a bot's change", async () => {
  const { page } = rc;
  await bot("do", "workspace.pane.open", "widget=axe.tasks");
  const before = await canvas();
  await bot("run", "do workspace.pane.open widget=axe.pulse", "do workspace.pane.split widget=axe.fleet position=bottom targetPaneId=@1.paneId", "set companion.side=left");
  await expect(page.getByTestId("rc-attribution")).toHaveText("made 3 changes");
  expect(await canvas()).not.toEqual(before);
  await page.getByTestId("rc-undo-one").click();
  await expect.poll(canvas).toEqual(before);
  await expect(page.locator("[data-form]").first()).toHaveAttribute("data-side", "right");

  // Take over, then Undo all: the canvas too.
  await bot("do", "workspace.pane.open", "widget=axe.pulse");
  await expect(page.getByTestId("rc-attribution")).toHaveText("opened Pulse");
  await page.getByTestId("rc-take-over").click();
  await page.getByTestId("rc-undo-all").click();
  await expect(page.getByText("Pulse", { exact: true })).toHaveCount(0);
});
