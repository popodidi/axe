/**
 * The run view in the built app on a real local axe, whose node runs a
 * stand-in CLI that writes synthetic logs: a task's run and a bot's run with
 * the same number, live and ended, from the Runs list, the task's Runs tab
 * and `axe rc`; and a long log, whose times it prints.
 *
 * With AXE_RC_GALLERY_DIR it keeps pictures, light and dark.
 * Needs a display: on headless Linux run it under `xvfb-run -a`.
 */
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { execFile } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { BotRun } from "@axe-os/api-types";
import { FakeLog, longLog } from "../lab/runs";
import { axeBinary, LocalAxe } from "./axe-server";
import { dismissOffer } from "./dismiss-offer";
import { gallery, galleryArgs } from "./gallery";

const MOD = process.platform === "darwin" ? "Meta" : "Control";
const axe = new LocalAxe();
let app: ElectronApplication;
let page: Page;

/** What the CLI writes in the chat's, the second task's and the long run: a file each, followed until `<file>.end` is there. The bot's and the tasks' first runs end at once. */
type Who = "chat" | "task" | "long";
const WHO: Who[] = ["chat", "task", "long"];
const file = (who: Who) => join(axe.dir, `${who}.jsonl`);
const write = (who: Who, log: FakeLog) => appendFileSync(file(who), log.lines.splice(0).map((l) => `${l.text}\n`).join(""));
const end = (who: Who) => writeFileSync(`${file(who)}.end`, "");
const start = (id: string) => ({ type: "system", subtype: "init", session_id: id, model: "model-a" });
const result = {
  type: "result",
  session_id: "task",
  subtype: "success",
  is_error: false,
  num_turns: 9,
  modelUsage: { "model-a": { inputTokens: 2400, outputTokens: 8100, cacheReadInputTokens: 412_000, cacheCreationInputTokens: 31_000, costUSD: 0.62 } },
};
const log = () => new FakeLog({ started_at: new Date().toISOString() } as BotRun);

function standIn() {
  const home = join(axe.dir, "home");
  const login = join(axe.dir, "runtimes", "claude-1");
  const config = join(home, ".config", "axe");
  for (const d of [join(login, "home"), config, join(axe.dir, "ws")]) mkdirSync(d, { recursive: true });
  const cli = join(axe.dir, "claude");
  writeFileSync(
    cli,
    `#!/bin/sh
case "$AXE_TASK:$*" in
  1:*|:*"bot created"*) echo '${JSON.stringify({ ...result, session_id: "first" })}'; exit 0;;
  2:*) f=task;;
  :*"long log"*) f=long;;
  *) f=chat;;
esac
f="${axe.dir}/$f.jsonl"
tail -n +1 -f "$f" & t=$!
while [ ! -e "$f.end" ]; do sleep 0.2; done
sleep 1.5; kill $t; exit 0
`,
    { mode: 0o755 },
  );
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

/** `axe rc` as the owner; not `spawnSync`, which would hold this process. */
const rc = (...args: string[]) =>
  new Promise<{ ok: boolean; err: string }>((res) => {
    const env = { HOME: join(axe.dir, "home"), PATH: "/usr/bin:/bin", AXE_SERVER: axe.url, AXE_RETRY_SECS: "0" };
    execFile(axeBinary(), ["rc", ...args], { env }, (e, _out, err) => res({ ok: !e, err }));
  });
const open = async (widget: string, bindings?: object) => {
  const r = await rc("do", "workspace.pane.open", `widget=${widget}`, ...(bindings ? [`bindings=${JSON.stringify(bindings)}`] : []));
  expect(r.ok, r.err).toBe(true);
};
const view = (source: "task" | "bot", id: number) => page.getByTestId(`run-view-${source}-${id}`);
const modal = () => page.getByTestId("preview-modal");
const runsRow = (source: "task" | "bot", id: number) => page.getByTestId(`runs-row-${source}-${id}`);
const live = async (path: string) => (await axe.api<{ id: number; live: boolean }[]>("GET", path)).map((r) => [r.id, r.live]);
const size = (width: number, height: number) => app.evaluate(({ BrowserWindow }, b) => BrowserWindow.getAllWindows()[0].setContentBounds({ x: 0, y: 0, ...b }), { width, height });

test.describe.configure({ mode: "serial" });

test.beforeAll(async () => {
  standIn();
  await axe.start();
  const bot = join(axe.dir, "cos.json");
  writeFileSync(bot, JSON.stringify({ name: "cos", agent: "claude-1" }));
  // The server knows the runtime once the node has reported it.
  await expect(() => axe.cli("bot", "add", "--file", bot)).toPass({ timeout: 30_000 });
  await axe.api("POST", "/api/chats/pair", { with: "cos" });
  axe.cli("task", "add", "--title", "Sweep the notes", "--owner", "bot:cos", "--no-repos", "--detail", "Sweep the notes.");
  await expect.poll(() => live("/api/bot-runs?bot=cos"), { timeout: 60_000 }).toEqual([[1, false]]);
  await expect.poll(() => live("/api/runs"), { timeout: 60_000 }).toEqual([[1, false]]);
  for (const who of WHO) writeFileSync(file(who), `${JSON.stringify(start(who))}\n`);
  write(
    "chat",
    log()
      .step("Bash", { command: "axe chat send 'On it.'" }, 0, "sent")
      .say("I will check how the list is built first, then look at what each row records.", 0)
      .step("Read", { file_path: "/work/src/runs-list.ts" }, 0, "export function runsList() {}\n")
      .step("Bash", { command: 'rg -n "runs" src', description: "Search for the list's routes" }, 0, 'src/routes.ts:14: path: "/runs"\nsrc/routes.ts:50: path: "/runs/{id}/log"')
      .think("The routes are there. Only the view is missing.", 0)
      .say("The server already has these logs. Only the view cannot open them yet.", 0)
      .step("Bash", { command: "npm test", description: "Run the list's tests" }, 0),
  );
  write("task", log().say("Reading the task first.", 0).step("Bash", { command: "npm run lint", description: "Check the style" }, 0, "2 problems", 100, true).step("Edit", { file_path: "/work/src/routes.ts" }, 0, "ok"));
  app = await electron.launch({
    args: [resolve(import.meta.dirname, "../.."), ...(process.platform === "linux" ? ["--no-sandbox", "--disable-lcd-text"] : []), ...galleryArgs],
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: join(axe.dir, "desktop-home"),
      DISPLAY: process.env.DISPLAY ?? "",
      XAUTHORITY: process.env.XAUTHORITY ?? "",
      AXE_SERVER: axe.url,
      AXE_TOKEN_FILE: join(axe.dir, "no-token"),
      AXE_DESKTOP_USER_DATA: mkdtempSync(join(tmpdir(), "axe-runs-app-")),
    },
  });
  page = await app.firstWindow();
  await expect(page.getByRole("button", { name: "Switch chat (current: cos)" })).toBeVisible({ timeout: 30_000 });
  await size(1280, 800);
  await dismissOffer(app);
});

test.afterAll(async () => {
  for (const who of WHO) end(who);
  await app?.close();
  axe.stop();
});

test("a task's run and a bot's run with the same number each open their own log from the Runs list", async () => {
  await page.locator('[data-pane="primary"] [data-composer="primary"]').click();
  await page.keyboard.type("Show me what the agent is doing while it works.");
  await page.keyboard.press("Enter");
  axe.cli("task", "add", "--title", "Tidy the routes", "--owner", "bot:cos", "--no-repos", "--detail", "Tidy the routes.");
  await expect.poll(() => live("/api/bot-runs?bot=cos"), { timeout: 60_000 }).toEqual([[2, true], [1, false]]);
  await expect.poll(() => live("/api/runs"), { timeout: 60_000 }).toEqual([[2, true], [1, false]]);

  await open("axe.runs");
  await runsRow("bot", 2).click();
  await expect(modal().getByTestId("run-start")).toContainText("Started by your message");
  await expect(modal().getByTestId("run-start")).toContainText("Show me what the agent is doing");
  await expect(modal().getByTestId("run-status")).toContainText("Running");
  await expect(view("bot", 2).locator("[data-live]")).toContainText("Run the list's tests");
  await expect(modal().getByLabel("Run details")).toContainText("When it ends");
  // The time each step came, though the node notes it only every few seconds.
  await expect(view("bot", 2).locator("li[data-kind=tool] time").last()).toBeVisible();
  await view("bot", 2).getByRole("button", { name: /Search for the list's routes/ }).click();
  await expect(view("bot", 2)).toContainText('$ rg -n "runs" src');
  await gallery(app, page, "1-bot-run-live-modal");
  await page.keyboard.press("Escape");

  await runsRow("task", 2).click();
  await expect(view("task", 2)).toContainText("Reading the task first.");
  await expect(view("task", 2)).not.toContainText("The server already has these logs");
  await expect(modal().getByTestId("run-start")).toContainText("Tidy the routes");
  // The filters.
  await view("task", 2).getByRole("button", { name: /^Errors/ }).click();
  await expect(view("task", 2).getByRole("button", { name: /Check the style/ })).toBeVisible();
  await expect(view("task", 2).getByRole("button", { name: /routes\.ts/ })).toHaveCount(0);
  await view("task", 2).getByRole("button", { name: "Messages" }).click();
  await expect(view("task", 2).getByRole("button", { name: /Check the style/ })).toHaveCount(0);
  await expect(view("task", 2)).toContainText("Reading the task first.");
  await page.keyboard.press("Escape");
  await expect(modal()).toHaveCount(0);
});

test("⌘-click opens the run in a pane and ⌘⇧-click in a tab; it follows what the run writes", async () => {
  await runsRow("bot", 2).click({ modifiers: [MOD] });
  await expect(modal()).toHaveCount(0);
  await expect(view("bot", 2)).toBeVisible();
  const more = log();
  for (let i = 0; i < 30; i++) more.step("Bash", { command: "true", description: `Check part ${i}` }, 0, "ok");
  write("chat", more);
  await expect(view("bot", 2).getByText("Check part 29")).toBeInViewport({ timeout: 15_000 });

  // A reader who scrolled up stays there.
  await view("bot", 2).getByTestId("run-scroll").hover();
  await page.mouse.wheel(0, -300);
  await expect(view("bot", 2).getByRole("button", { name: "Jump to latest" })).toBeVisible();
  const row = view("bot", 2).getByText("Check part 16", { exact: true });
  const y = (await row.boundingBox())!.y;
  write("chat", log().step("Bash", { command: "true", description: "Check the last part" }, 0, "ok"));
  await expect(view("bot", 2).getByText("Check the last part")).toBeAttached({ timeout: 15_000 });
  expect(Math.abs((await row.boundingBox())!.y - y)).toBeLessThan(2);
  await gallery(app, page, "2-bot-run-pane-scrolled-up");
  await view("bot", 2).getByRole("button", { name: "Jump to latest" }).click();
  await expect(view("bot", 2).getByText("Check the last part")).toBeInViewport();

  await runsRow("task", 2).click({ modifiers: [MOD, "Shift"] });
  await expect(page.locator('[role="tab"][data-tab-id]')).toHaveCount(2);
  await expect(view("task", 2)).toBeVisible();
  await gallery(app, page, "3-task-run-tab");
});

test("when a run ends its status, cost and tokens show by themselves", async () => {
  appendFileSync(file("task"), `${JSON.stringify(result)}\n`);
  end("task");
  await expect(page.locator('[data-widget-id="axe.run"]:visible').getByTestId("run-status")).toContainText(/Done|Ended/, { timeout: 30_000 });
  const tab = view("task", 2);
  if (!(await tab.getByLabel("Run details").count())) await tab.getByRole("button", { name: "Details" }).click();
  await expect(tab.getByLabel("Run details")).toContainText("$0.62", { timeout: 15_000 });
  await expect(tab.getByLabel("Run details")).toContainText("8.1k");
  await gallery(app, page, "4-task-run-ended-tab");
});

test("axe rc opens a run by its bindings; the task's Runs tab shows the same view", async () => {
  expect((await rc("do", "workspace.tab.create", "title=rc")).ok).toBe(true);
  await open("axe.run", { source: "bot", runId: 2 });
  await expect(page.locator('[data-widget-id="axe.run"]:visible').getByTestId("run-view-bot-2")).toContainText("Check the last part");
  await open("axe.run", { source: "bot", runId: 999 });
  await expect(view("bot", 999).getByTestId("run-notice")).toHaveAttribute("data-state", "missing");
  await gallery(app, page, "5-rc-run-and-not-found");
  expect((await rc("do", "workspace.tab.create", "title=task")).ok).toBe(true);
  await open("axe.task", { taskId: 2 });
  const task = page.locator('[data-widget-id="axe.task"]:visible');
  await task.getByRole("tab", { name: /Runs/ }).click();
  await task.getByTestId("task-run-row-2").click();
  await expect(task.getByTestId("run-view-task-2")).toContainText("Reading the task first.");
  await gallery(app, page, "6-task-widget-runs-tab");
  await size(620, 800);
  await gallery(app, page, "7-task-widget-runs-tab-narrow");
  await size(1280, 800);
});

test("a long log opens, scrolls and follows without long stalls", async () => {
  write("long", longLog({ started_at: new Date().toISOString() } as BotRun, 6000));
  axe.cli("bot", "wake", "cos", "--in", "1s", "--note", "Read the long log");
  await expect.poll(async () => (await live("/api/bot-runs?bot=cos"))[0], { timeout: 60_000 }).toEqual([3, true]);
  await page.waitForTimeout(3000);
  expect((await rc("do", "workspace.tab.create", "title=long")).ok).toBe(true);
  await page.evaluate(() => {
    const w = window as unknown as { long: number[] };
    w.long = [];
    new PerformanceObserver((l) => l.getEntries().forEach((e) => w.long.push(e.duration))).observe({ type: "longtask" });
  });
  const longest = () => page.evaluate(() => Math.round(Math.max(0, ...(window as unknown as { long: number[] }).long.splice(0))));
  const frames = async (ms: number, by: number) => {
    const all = await page.getByTestId("run-scroll").locator("visible=true").evaluate(
      (el, a) =>
        new Promise<number[]>((done) => {
          const out: number[] = [];
          const t0 = performance.now();
          let last = t0;
          const tick = (now: number) => {
            out.push(now - last);
            last = now;
            el.scrollTop += a.by;
            if (now - t0 < a.ms) requestAnimationFrame(tick);
            else done(out.sort((x, y) => x - y));
          };
          requestAnimationFrame(tick);
        }),
      { ms, by },
    );
    return { p50: Math.round(all[all.length >> 1]!), p95: Math.round(all[Math.floor(all.length * 0.95)]!), max: Math.round(all.at(-1)!) };
  };
  const t0 = Date.now();
  await open("axe.run", { source: "bot", runId: 3 });
  await expect(view("bot", 3).getByRole("button", { name: /value 5999/ })).toBeInViewport({ timeout: 15_000 });
  const opened = Date.now() - t0;
  const opening = await longest();
  for (let i = 0; i < 3; i++) {
    const n = await view("bot", 3).locator("li").count();
    await view("bot", 3).getByRole("button", { name: "Load earlier steps" }).evaluate((b: HTMLElement) => b.click());
    await expect.poll(() => view("bot", 3).locator("li").count()).not.toBe(n);
  }
  const loading = await longest();
  const rows = await view("bot", 3).locator("li").count();
  const up = await frames(2500, -90);
  const scrolling = await longest();
  await view("bot", 3).getByRole("button", { name: "Jump to latest" }).click();
  let i = 0;
  const timer = setInterval(() => write("long", log().step("Bash", { command: "true", description: `Fresh step ${i++}` }, 0, "line\n".repeat(20))), 100);
  const follow = await frames(5000, 0);
  clearInterval(timer);
  const following = await longest();
  await expect(view("bot", 3).getByText(`Fresh step ${i - 1}`, { exact: true })).toBeInViewport({ timeout: 15_000 });
  const heap = await page.evaluate(() => Math.round((performance as unknown as { memory: { usedJSHeapSize: number } }).memory.usedJSHeapSize / 1e6));
  console.log(`long log ${JSON.stringify({ opened, opening, loading, rows, up, scrolling, follow, following, heapMB: heap })}`);
  await gallery(app, page, "8-long-log-pane");
  // Far above what a busy machine shows (17-33 ms a frame): a slow runner passes, a stall does not.
  expect(rows).toBeLessThan(4100);
  expect(opening).toBeLessThan(3000);
  expect(up.p95).toBeLessThan(250);
  expect(follow.p95).toBeLessThan(250);
});

test("a log that clean-up deleted says so", async () => {
  const [old] = (await axe.api<{ id: number; log_path: string }[]>("GET", "/api/runs")).filter((r) => r.id === 1);
  rmSync(old!.log_path);
  expect((await rc("do", "workspace.tab.create", "title=old")).ok).toBe(true);
  await open("axe.run", { source: "task", runId: 1 });
  await expect(view("task", 1).getByTestId("run-notice")).toHaveAttribute("data-state", "pruned");
  await gallery(app, page, "9-log-deleted");
});
