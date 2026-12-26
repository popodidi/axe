/**
 * A bot at the app's controls (`axe rc`), end to end: the built app, a real
 * local axe and the token of a bot run, so every answer takes the way it
 * takes in use (renderer, preload, Main, server, CLI).
 */
import { expect, test } from "@playwright/test";
import { RcApp } from "./rc-app";

const rc = new RcApp();
const { bot } = rc;
const canvas = async () => (JSON.parse(await bot("show", "workspace", "--json")) as { state: Record<string, unknown> }).state;

test.describe.configure({ mode: "serial" });
test.beforeAll(() => rc.launch("Can you set up my window for the release?"));
test.afterAll(() => rc.close());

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
