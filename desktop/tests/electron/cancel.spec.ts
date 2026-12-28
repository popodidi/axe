/**
 * `/cancel` in the built app on a real local axe, whose node runs a stand-in
 * for the bot's CLI: it stops the run of the chat or thread it is typed in,
 * leaves the same bot's other run alone and posts nothing.
 *
 * With AXE_RC_GALLERY_DIR it keeps pictures, light and dark.
 * Needs a display: on headless Linux run it under `xvfb-run -a`.
 */
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { LocalAxe } from "./axe-server";
import { dismissOffer } from "./dismiss-offer";
import { gallery, galleryArgs } from "./gallery";

type Run = { id: number; context: string; live: boolean; stop_reason: string | null };
type Chat = { id: number; status: string };

const axe = new LocalAxe();
let app: ElectronApplication;
let page: Page;
let chat: number;

/** A runtime whose CLI only waits: a long run. */
function fakeRuntime() {
  const home = join(axe.dir, "home");
  const login = join(axe.dir, "runtimes", "claude-1");
  const config = join(home, ".config", "axe");
  for (const d of [join(login, "home"), config, join(axe.dir, "ws")]) mkdirSync(d, { recursive: true });
  const cli = join(axe.dir, "claude");
  writeFileSync(cli, "#!/bin/sh\nexec sleep 300\n", { mode: 0o755 });
  writeFileSync(join(login, "runtime.toml"), `harness = "claude-code"\nagent = "claude"\nlogin_dir = "${join(login, "home")}"\nprobe = []\n`);
  writeFileSync(join(login, "state.json"), JSON.stringify({ state: "ok" }));
  writeFileSync(
    join(config, "config.toml"),
    `workspace_root = "${join(axe.dir, "ws")}"
log_dir = "${join(axe.dir, "logs")}"
poll_seconds = 1

[runtimes]
dir = "${join(axe.dir, "runtimes")}"

[agents.claude]
cmd = ["${cli}", "-p", "--session-id", "{session_id}", "{prompt}"]
resume_cmd = ["${cli}", "-p", "--resume", "{session_id}", "{prompt}"]
session = "preset"
harness = "claude-code"
`,
  );
}

const runs = async (id: number) => (await axe.api<Run[]>("GET", "/api/bot-runs?bot=cos")).filter((r) => r.context === `axe_chat:${id}`);
const messages = async (id: number) => (await axe.api<{ messages: { text: string }[] }>("GET", `/api/chats/${id}/messages`)).messages.map((m) => m.text);
const composer = (pane: "primary" | "thread") => page.locator(`[data-pane="${pane}"] [data-composer="${pane}"]`);
const line = (pane: "primary" | "thread") => page.locator(`[data-pane="${pane}"] [data-control="composer"] [role="status"]`);

/** Types `/cancel` and sends it, as the list completes it. */
async function cancel(pane: "primary" | "thread", shot?: string) {
  await composer(pane).click();
  await page.keyboard.type("/can");
  await expect(page.locator('[data-slash-option="cancel"]')).toBeVisible();
  if (shot) await gallery(app, page, shot);
  await page.keyboard.press("Enter");
  await expect(composer(pane).locator('[data-slash-command="cancel"]')).toBeVisible();
  await page.keyboard.press("Enter");
}

test.beforeAll(async () => {
  fakeRuntime();
  await axe.start();
  const bot = join(axe.dir, "bot.json");
  writeFileSync(bot, JSON.stringify({ name: "cos", agent: "claude-1" }));
  // The server knows the runtime once the node has reported it.
  await expect(() => axe.cli("bot", "add", "--file", bot)).toPass({ timeout: 30_000 });
  chat = (await axe.api<Chat>("POST", "/api/chats/pair", { with: "cos" })).id;
  app = await electron.launch({
    args: [resolve(import.meta.dirname, "../.."), ...(process.platform === "linux" ? ["--no-sandbox", "--disable-lcd-text"] : []), ...galleryArgs],
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: join(axe.dir, "desktop-home"),
      DISPLAY: process.env.DISPLAY ?? "",
      XAUTHORITY: process.env.XAUTHORITY ?? "",
      AXE_SERVER: axe.url,
      AXE_TOKEN_FILE: join(axe.dir, "no-token"),
      AXE_DESKTOP_USER_DATA: mkdtempSync(join(tmpdir(), "axe-cancel-app-")),
    },
  });
  page = await app.firstWindow();
  await expect(page.getByRole("button", { name: "Switch chat (current: cos)" })).toBeVisible({ timeout: 30_000 });
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentBounds({ x: 0, y: 0, width: 1280, height: 800 }));
  await dismissOffer(app);
});

test.afterAll(async () => {
  await app?.close();
  axe.stop();
});

test("/cancel stops the run where it is typed, and only that one", async () => {
  // A run in the chat, and one in a thread off it.
  await composer("primary").click();
  await page.keyboard.type("Draft the release notes");
  await page.keyboard.press("Enter");
  await expect.poll(async () => (await runs(chat)).map((r) => r.live), { timeout: 60_000 }).toEqual([true]);
  await page.keyboard.type("/thread Check the open issues");
  await page.keyboard.press("Enter");
  await expect(composer("thread")).toBeVisible();
  const { chats } = await axe.api<{ chats: (Chat & { kind: string })[] }>("GET", "/api/chats");
  const thread = chats.find((c) => c.kind === "thread")!.id;
  await expect.poll(async () => (await runs(thread)).map((r) => r.live), { timeout: 60_000 }).toEqual([true]);
  // It waits for the thread's run.
  await composer("thread").click();
  await page.keyboard.type("And the pull requests");
  await page.keyboard.press("Enter");
  await expect.poll(() => messages(thread)).toContain("And the pull requests");
  const said = [await messages(chat), await messages(thread)];
  const ended = async (id: number) => (await runs(id)).sort((a, b) => a.id - b.id).map((r) => (r.live ? "live" : r.stop_reason));

  // In the thread: its run ends and what waited runs, the chat's run goes on.
  await cancel("thread");
  await expect(line("thread")).toHaveText("Run cancelled");
  await expect.poll(() => ended(thread), { timeout: 30_000 }).toEqual(["stop", "live"]);
  // The line goes as the next command is typed, which moves the composer and
  // opens the list under the mouse: it must not pick for a mouse at rest.
  await cancel("thread");
  await expect(line("thread")).toHaveText("Run cancelled");
  await expect.poll(() => ended(thread), { timeout: 30_000 }).toEqual(["stop", "stop"]);
  await gallery(app, page, "4-thread-cancelled");
  expect(await ended(chat)).toEqual(["live"]);

  // In the chat, whose status clears with the run.
  await page.getByRole("button", { name: "Back to cos" }).click();
  await expect(page.getByTestId("bot-status").first()).toContainText("Working…");
  await cancel("primary", "1-picker");
  await expect(line("primary")).toHaveText("Run cancelled");
  await expect.poll(() => ended(chat), { timeout: 30_000 }).toEqual(["stop"]);
  await expect(page.getByTestId("bot-status").first()).toContainText("Idle");
  await gallery(app, page, "2-cancelled");

  await cancel("primary");
  await expect(line("primary")).toHaveText("Nothing is running here");
  await gallery(app, page, "3-nothing-running");
  await page.keyboard.type("/cancel please");
  await page.keyboard.press("Enter");
  await expect(line("primary")).toContainText("Send /cancel on its own");
  await gallery(app, page, "5-hint");

  // Nothing was posted, and no message started again.
  expect([await messages(chat), await messages(thread)]).toEqual(said);
  expect([(await runs(chat)).length, (await runs(thread)).length]).toEqual([1, 2]);
});
