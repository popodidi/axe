/**
 * The Terminal widget in the built app, with the real `axe pty` and no server
 * at all: a shell opens, outlives a hidden tab, a move and a window of its
 * own, and ends with its pane, the app, or a crash of it.
 *
 * On headless Linux run under `xvfb-run -a`.
 */
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { axeBinary } from "./axe-server";
import { RcApp } from "./rc-app";
import { SystemMenu } from "./system-menu";

const MAC = process.platform === "darwin";
/** The app's modifier: a shell gets every Ctrl key on macOS. */
const MOD = MAC ? "Meta" : "Control";

class Rig {
  dir = mkdtempSync(join(tmpdir(), "axe-terminal-"));
  home = join(this.dir, "home");
  trace = join(this.dir, "trace.jsonl");
  app!: ElectronApplication;
  page!: Page;

  constructor() {
    mkdirSync(this.home);
    writeFileSync(join(this.home, ".profile"), "PS1='demo $ '; unset HISTFILE\n");
  }

  async open() {
    this.app = await electron.launch({
      args: [resolve(import.meta.dirname, "../.."), ...(process.platform === "linux" ? ["--no-sandbox"] : [])],
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: this.home,
        SHELL: "/bin/sh",
        DISPLAY: process.env.DISPLAY ?? "",
        XAUTHORITY: process.env.XAUTHORITY ?? "",
        // Nothing listens there: no server, no network.
        AXE_SERVER: "http://127.0.0.1:9",
        AXE_TOKEN_FILE: join(this.dir, "no-token"),
        AXE_DESKTOP_BUNDLED_AXE: axeBinary(),
        AXE_DESKTOP_USER_DATA: join(this.dir, "user-data"),
        AXE_DESKTOP_IPC_TRACE: this.trace,
        AXE_DESKTOP_TEST_HOOKS: "1",
      },
    });
    this.page = await this.app.firstWindow();
    await expect(this.page.getByTestId("workspace")).toBeVisible({ timeout: 30_000 });
  }

  async openPicker() {
    const { page } = this;
    // The shortcut does nothing until the canvas is loaded.
    await expect(async () => {
      await page.keyboard.press(`${MOD}+k`);
      await expect(page.getByTestId("cmdk")).toBeVisible({ timeout: 1000 });
    }).toPass({ timeout: 20_000 });
    await page.keyboard.type("terminal");
    await page.getByRole("option", { name: /^Terminal/ }).first().click();
    await expect(this.local()).toBeFocused();
  }

  async openTerminal() {
    await this.openPicker();
    await this.page.keyboard.press("Enter");
    await this.until("demo $");
  }

  local = (page = this.page) => page.locator('[data-control="terminal-local"]');
  rows = (page = this.page) => page.locator('[data-terminal] .xterm-rows');
  until = (text: string | RegExp, page = this.page) => expect(this.rows(page)).toContainText(text, { timeout: 15_000 });

  async run(line: string, page = this.page) {
    await page.keyboard.type(line);
    await page.keyboard.press("Enter");
  }

  /** The shell's process id. */
  async pid(page = this.page): Promise<number> {
    await this.run("echo pid=$$.", page);
    await this.until(/pid=\d+\./, page);
    return Number(/pid=(\d+)\./.exec(await this.rows(page).innerText())![1]);
  }
}

const alive = (pid: number) => {
  try {
    return !/^\s*(Z.*)?$/.test(execFileSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }));
  } catch {
    return false;
  }
};
const ends = (pid: number) => expect.poll(() => alive(pid), { timeout: 15_000 }).toBe(false);

/** Every process under the app, but the shells that wait to be collected. */
const helpers = (rig: Rig) =>
  execFileSync("ps", ["-eo", "ppid=,args="], { encoding: "utf8" })
    .split("\n")
    .filter((l) => l.trim().startsWith(`${rig.app.process().pid} `) && l.includes("pty --stdio")).length;

let rig: Rig;
test.beforeEach(async () => {
  rig = new Rig();
  await rig.open();
});
test.afterEach(async () => {
  await rig.app.close().catch(() => {});
});

test("a shell opens without a server and lives as long as its pane", async () => {
  await rig.openTerminal();
  const { page, app } = rig;
  const first = await rig.pid();
  // Room for two panes on a small display too.
  await page.getByTestId("chrome-chat-hide").click();

  // Beside it, a second one: every pane has a shell of its own.
  await page.locator('[data-control="pane-split-right"]').click();
  await page.keyboard.type("terminal");
  await page.getByRole("option", { name: /^Terminal/ }).first().click();
  await expect(rig.local()).toBeFocused();
  await page.keyboard.press("Enter");
  const panes = page.locator('[data-widget-id="axe.terminal"]');
  const second = panes.nth(1);
  await expect(second.locator(".xterm-rows")).toContainText("demo $");
  await page.keyboard.type("echo other=$$.");
  await page.keyboard.press("Enter");
  await expect(second.locator(".xterm-rows")).toContainText(/other=\d+\./);
  const other = Number(/other=(\d+)\./.exec(await second.locator(".xterm-rows").innerText())![1]);
  expect(other).not.toBe(first);

  // Moved to the other side, it is still the same one.
  const paneId = await second.getAttribute("data-pane-id");
  await second.locator("header").dragTo(panes.nth(0).locator("[data-pane-body]"));
  await expect(panes.nth(0)).toHaveAttribute("data-pane-id", paneId!);
  await expect(panes.nth(0).locator(".xterm-rows")).toContainText(`other=${other}.`);

  // Hidden behind another tab.
  await page.locator(`[data-pane-id="${paneId}"] [data-terminal]`).click();
  await page.keyboard.type("(sleep 1; echo late$((1+1))) &");
  await page.keyboard.press("Enter");
  if (!MAC) await page.keyboard.press("Control+Shift+X");
  await page.keyboard.press(`${MOD}+t`);
  await page.keyboard.type("tasks");
  await page.getByRole("option", { name: /^Tasks/ }).first().click();
  await expect(panes.first()).toBeHidden();
  await page.waitForTimeout(1500);
  await page.locator('[role="tab"][data-tab-id]').first().click();
  const moved = page.locator(`[data-pane-id="${paneId}"]`);
  await expect(moved.locator(".xterm-rows")).toContainText("late2");

  // In a window of its own as well: the same shell, typed into from either.
  const opening = app.waitForEvent("window");
  await moved.locator('[data-control="pane-window"]').click();
  const popped = await opening;
  await rig.until(`other=${other}.`, popped);
  await popped.locator("[data-terminal]").click();
  await rig.run("echo window=$$.", popped);
  await rig.until(`window=${other}.`, popped);
  await expect(moved.locator(".xterm-rows")).toContainText(`window=${other}.`);
  // It names another pane and still gets its own.
  const seen = await popped.evaluate(
    (id) =>
      new Promise<string>((done) => {
        const axe = (window as unknown as { axe: { onTerminal(cb: (e: { type: string; screen?: { data: Uint8Array } }) => void): void; terminal(id: string, c: object): void } }).axe;
        axe.onTerminal((e) => e.type === "screen" && done(new TextDecoder().decode(e.screen!.data)));
        axe.terminal(id, { op: "attach", size: null });
      }),
    (await panes.nth(1).getAttribute("data-pane-id"))!,
  );
  expect(seen).toContain(`window=${other}.`);
  expect(seen).not.toContain(`pid=${first}.`);
  await popped.close();
  expect(alive(other)).toBe(true);

  // Closing a pane ends its shell, and no other.
  await moved.locator('[data-control="pane-close"]').click();
  await ends(other);
  expect(alive(first)).toBe(true);
  expect(helpers(rig)).toBe(1);

  await app.close();
  await ends(first);

  // Nothing of it was written down.
  for (const file of execFileSync("grep", ["-rlE", "demo \\$|pid=|other=|late2", rig.dir, "--include=*"], { encoding: "utf8" }).split("\n").filter(Boolean)) {
    expect(file).toBe(join(rig.home, ".profile"));
  }
});

test("what is typed while a shell is still starting is not lost", async () => {
  const { page, app } = rig;
  // A login that takes its time, in an app too busy to answer at once.
  writeFileSync(join(rig.home, ".profile"), "sleep 1; PS1='demo $ '; unset HISTFILE\n");
  await app.evaluate(({ ipcMain }) => {
    const [handle] = ipcMain.listeners("axe:terminal") as ((...args: unknown[]) => void)[];
    ipcMain.removeAllListeners("axe:terminal");
    ipcMain.on("axe:terminal", (...args) => void setTimeout(() => handle(...args), 500));
  });
  /** In one go with the start, as nobody can type sooner. */
  const type = async (start: string, line: string) => {
    await page.locator(`[data-control="${start}"]`).focus();
    await rig.run(`\n${line}`);
  };

  await rig.openPicker();
  await type("terminal-local", "echo first-$((40+2))");
  await rig.until("first-42");

  // In place of one that runs: the new shell gets it, the old one does not.
  await rig.run("n=old");
  await page.locator('[data-control="terminal-source"]').click();
  await type("terminal-local", "echo second-$((40+2))-$n.");
  await rig.until("second-42-.");

  await rig.run("exit");
  await expect(page.getByText("Session ended")).toBeVisible();
  await type("terminal-reconnect", "echo third-$((40+2))");
  await rig.until("third-42");
});

test("after a crash and a restart the pane waits for a click", async () => {
  await rig.openTerminal();
  const pid = await rig.pid();
  await rig.page.waitForTimeout(500);
  const gone = new Promise((r) => rig.app.process().once("exit", r));
  rig.app.process().kill("SIGKILL");
  await gone;
  await ends(pid);

  await rig.open();
  const { page } = rig;
  await expect(page.getByText("Session ended")).toBeVisible();
  await page.waitForTimeout(1000);
  expect(helpers(rig)).toBe(0);
  await page.getByRole("button", { name: "Reconnect" }).click();
  await rig.until("demo $");
  expect(helpers(rig)).toBe(1);

  await rig.run("echo last; exit 3");
  await expect(page.getByText("The shell exited with code 3.")).toBeVisible();
  await rig.until("last");
  expect(helpers(rig)).toBe(0);
});

test("keys, the clipboard, links and wide text", async () => {
  await rig.openTerminal();
  const { page, app } = rig;
  await rig.run("PS1='sh> ' bash --norc --noprofile");
  await rig.until("sh>");

  // Ctrl keys are the shell's: stop, delete a word, search the history.
  await rig.run("sleep 600");
  await page.keyboard.press("Control+c");
  await page.keyboard.type("echo one two");
  await page.keyboard.press("Control+w");
  await rig.run("three");
  await rig.until("one three");
  await page.keyboard.press("Control+r");
  await rig.until("reverse-i-search");
  await page.keyboard.press("Control+c");
  await expect(page.locator('[data-widget-id="axe.terminal"]')).toHaveCount(1);
  await expect(page.getByTestId("cmdk")).toHaveCount(0);
  await page.keyboard.press("Control+k");
  await page.keyboard.press("Control+b");
  await expect(page.getByTestId("cmdk")).toHaveCount(0);
  await expect(page.locator("[data-form]").first()).toHaveAttribute("data-form", "side");

  // The app's own keys are still there.
  if (!MAC) await page.keyboard.press("Control+Shift+X");
  await page.keyboard.press(`${MOD}+d`);
  await expect(page.getByTestId("cmdk")).toBeVisible();
  await page.keyboard.press("Escape");
  await page.locator("[data-terminal]").click();

  // Several lines pasted come in one piece, not as commands.
  if (MAC) {
    // Its bash is too old to know them; zsh is the shell there.
    await rig.run("exec zsh -f");
    await rig.run("PS1='sh> '");
  }
  await rig.run(`clear; ${MAC ? "" : "bind 'set enable-bracketed-paste on'; "}echo ready`);
  await expect.poll(() => rig.rows().innerText()).toMatch(/^ready\s+sh>/m);
  await app.evaluate(({ clipboard }) => clipboard.writeText("echo first\necho 你好，世界"));
  await page.keyboard.press(MAC ? "Meta+v" : "Control+Shift+V");
  await rig.until("echo 你好，世界");
  expect((await rig.rows().innerText()).match(/^first/m)).toBeNull();
  await page.keyboard.press("Enter");
  await expect.poll(() => rig.rows().innerText()).toMatch(/^first/m);
  await expect.poll(() => rig.rows().innerText()).toMatch(/^你好，世界/m);
  // An input method's text.
  const cdp = await page.context().newCDPSession(page);
  await page.keyboard.type("echo ");
  await cdp.send("Input.imeSetComposition", { text: "zhong", selectionStart: 5, selectionEnd: 5 });
  await cdp.send("Input.insertText", { text: "中文" });
  await rig.until("echo 中文");
  await page.keyboard.press("Enter");
  await expect.poll(() => rig.rows().innerText()).toMatch(/^中文/m);

  // Copy what is selected.
  await rig.run("clear; echo copy-me");
  await expect.poll(() => rig.rows().innerText()).toMatch(/^copy-me/m);
  const at = async (line: RegExp) => (await page.locator(".xterm-rows > div", { hasText: line }).boundingBox())!;
  const word = await at(/^copy-me/);
  await page.mouse.dblclick(word.x + 20, word.y + 8);
  await page.keyboard.press(MAC ? "Meta+c" : "Control+Shift+C");
  await expect.poll(() => app.evaluate(({ clipboard }) => clipboard.readText())).toBe("copy-me");

  // The right-click menu does the same, also from outside the shell; what is a text field's alone is not there.
  const sys = new SystemMenu(app, page);
  await sys.standIn();
  await app.evaluate(({ clipboard }) => clipboard.writeText("before"));
  await page.mouse.dblclick(word.x + 20, word.y + 8);
  await page.locator("[data-composer-input], [data-control=pane-zoom]").first().focus();
  await sys.menu(() => page.mouse.click(word.x + 20, word.y + 8, { button: "right" }), ["Copy", "Paste"], "Copy");
  await expect.poll(sys.text).toBe("copy-me");
  await page.keyboard.type("echo from-");
  await sys.menu(() => page.mouse.click(word.x + 20, word.y + 8, { button: "right" }), [MAC ? "Copy" : "(Copy)", "Paste"], "Paste");
  await rig.until("echo from-copy-me");
  await sys.screenshot("menu-terminal", () => page.mouse.click(word.x + 20, word.y + 8, { button: "right" }), [word.x + 20, word.y + 8]);
  await page.keyboard.press("Enter");

  // A link opens by the app's click rule.
  await rig.run("clear; echo http://127.0.0.1:8/page");
  await expect.poll(() => rig.rows().innerText()).toMatch(/^http/m);
  const link = await at(/^http/);
  // From another line: the emulator looks for links once per visit.
  await page.mouse.move(link.x + 60, link.y + 200);
  await page.mouse.move(link.x + 60, link.y + 8);
  await page.waitForTimeout(300);
  await page.mouse.click(link.x + 40, link.y + 8);
  await expect(page.getByTestId("preview-modal")).toBeVisible();
});

test("a full-screen program draws, follows the size and gives the screen back", async () => {
  await rig.openTerminal();
  const { page, app } = rig;
  await rig.run("vi -u NONE -c 'set ruler' notes.txt");
  // Its own screen, not the command: `~` marks the lines past the file's end.
  await rig.until("~");
  await page.keyboard.type("ihello from vi");
  await page.keyboard.press("Escape");
  await rig.until("hello from vi");
  const rows = await page.locator(".xterm-rows > div").count();
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1100, 600));
  await expect.poll(() => page.locator(".xterm-rows > div").count()).toBeLessThan(rows);
  await rig.run(":wq");
  await rig.until("demo $");
  await rig.run("stty size; cat notes.txt");
  await rig.until("hello from vi");
  const now = await page.locator(".xterm-rows > div").count();
  await rig.until(new RegExp(`${now} \\d+`));
});

test("a flood of output leaves the window usable", async () => {
  await rig.openTerminal();
  const { page } = rig;
  await rig.run("head -c 38000000 /dev/zero | base64 > big.txt; echo made");
  await expect.poll(() => rig.rows().innerText(), { timeout: 30_000 }).toMatch(/^made/m);
  /** The longest the page went without a frame, while `during` ran. */
  const longest = async (during: () => Promise<void>) => {
    await page.evaluate(() => {
      const w = window as unknown as { gap: number; stop: boolean };
      Object.assign(w, { gap: 0, stop: false });
      let last = performance.now();
      const tick = () => {
        const now = performance.now();
        w.gap = Math.max(w.gap, now - last);
        last = now;
        if (!w.stop) requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });
    await during();
    return page.evaluate(() => {
      const w = window as unknown as { gap: number; stop: boolean };
      w.stop = true;
      return w.gap;
    });
  };
  const started = Date.now();
  const cat = await longest(async () => {
    await rig.run("cat big.txt; echo all-of-it");
    await expect.poll(() => rig.rows().innerText(), { timeout: 60_000 }).toMatch(/^all-of-it/m);
  });
  console.log(`cat of 50 MB: ${Date.now() - started} ms, longest frame ${Math.round(cat)} ms`);
  const yes = await longest(async () => {
    await rig.run("yes");
    await page.waitForTimeout(2000);
    await page.keyboard.press("Control+c");
    await rig.run("echo stopped");
    await expect.poll(() => rig.rows().innerText(), { timeout: 10_000 }).toMatch(/^stopped/m);
  });
  console.log(`yes: longest frame ${Math.round(yes)} ms`);
  expect(Math.max(cat, yes)).toBeLessThan(1000);
});

test("a bot sees a terminal only in a screenshot it was allowed, and never types", async () => {
  // This one needs a server: a bot reaches the window through it.
  await rig.app.close();
  const rc = new RcApp();
  try {
    await rc.launch("Can you look at my terminal?", { AXE_DESKTOP_BUNDLED_AXE: axeBinary(), SHELL: "/bin/sh" });
    const pane = ((await rc.bot("do", "workspace.pane.open", "widget=axe.terminal", "--json")).match(/pane_\d+/) ?? [])[0]!;
    const local = rc.page.locator('[data-control="terminal-local"]');
    await expect(local).toBeVisible();
    // Bindings say where a shell runs, never what it runs.
    expect(await rc.refused("do", "workspace.pane.open", "widget=axe.terminal", `bindings=${JSON.stringify({ source: "local", command: "id" })}`)).toContain("rc_invalid");
    expect(await rc.refused("do", "workspace.pane.configure", `paneId=${pane}`, `bindings=${JSON.stringify({ command: "id" })}`)).toContain("rc_invalid");
    await rc.refused("do", "ui.click", "command=terminal.start");
    await rc.bot("do", "workspace.pane.configure", `paneId=${pane}`, `bindings=${JSON.stringify({ source: "local" })}`);
    await expect(local).toBeVisible();

    // The keyboard is the terminal's at once: nothing typed before the shell is there gets lost.
    expect(await local.evaluate((b: HTMLElement) => (b.click(), !!document.activeElement?.closest("[data-terminal]")))).toBe(true);
    await rc.page.keyboard.type("echo secret-$((40+2))");
    await rc.page.keyboard.press("Enter");
    await expect(rc.page.locator("[data-terminal] .xterm-rows")).toContainText("secret-42");
    // Nothing a bot reads names what is in it.
    for (const args of [["do", "workspace.pane.inspect", `paneId=${pane}`, "--json"], ["show", "--json"]]) expect(await rc.bot(...args)).not.toContain("secret-42");

    // May control the window, but was not shown it: the owner is asked, as for any pane.
    const asked = rc.start("do", "workspace.screenshot", `target=pane:${pane}`, "format=png", "scale=1", "--json");
    await expect(rc.page.getByTestId("rc-consent-dialog")).toBeVisible({ timeout: 10_000 });
    await rc.page.getByTestId("rc-consent-deny").click();
    expect((await asked.done).err).toContain("rc_denied");
    const again = rc.start("do", "workspace.screenshot", `target=pane:${pane}`, "format=png", "scale=1", "--json");
    await rc.page.getByTestId("rc-consent-run").click({ timeout: 10_000 });
    const { out: shot } = await again.done;
    const sha = /[0-9a-f]{64}/.exec(shot)![0];
    const png = await rc.rig.apiBlob(sha);
    const text = await rc.page.evaluate(async (bytes) => {
      const image = await createImageBitmap(new Blob([new Uint8Array(bytes)], { type: "image/png" }));
      const g = new OffscreenCanvas(image.width, image.height).getContext("2d")!;
      g.drawImage(image, 0, 0);
      // The first lines, right of the margin: any dark or light marks on the pane's one color.
      const { data } = g.getImageData(16, 40, 200, 40);
      const base = data[0];
      return [...data].filter((v, i) => i % 4 === 0 && Math.abs(v - base) > 60).length;
    }, [...png]);
    expect(text).toBeGreaterThan(50);
  } finally {
    await rc.close();
  }
});
