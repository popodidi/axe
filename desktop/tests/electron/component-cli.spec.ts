/**
 * Electron check of the `axe component` CLI (canvas components plan PR 6):
 * `axe component init` writes the starter, `axe component dev` publishes it,
 * opens it in a canvas pane through remote control, and on each save
 * republishes and remounts the same pane; a bundle with imports is refused
 * before upload and the pane keeps the last good one.
 *
 * Synthetic local fixtures only. Needs a display: on headless Linux run under
 * `xvfb-run -a`. With `AXE_LIVE_DEV_SHOTS_DIR`, each step saves a frame: the
 * real X framebuffer (XWD) when `AXE_LIVE_DEV_FBDIR` names an `Xvfb -fbdir`
 * directory, else Desktop's own composite of the window (`workspace.screenshot`).
 */
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { axeBinary, LocalAxe } from "./axe-server";

const axe = new LocalAxe();

function rc(...args: string[]) {
  const r = spawnSync(axeBinary(), ["rc", ...args], {
    env: { HOME: join(axe.dir, "home"), PATH: "/usr/bin:/bin", AXE_SERVER: axe.url, AXE_RETRY_SECS: "0" },
    encoding: "utf8",
  });
  return { ok: r.status === 0, out: r.stdout, err: r.stderr };
}

async function shot(name: string) {
  const out = process.env.AXE_LIVE_DEV_SHOTS_DIR;
  if (!out) return;
  mkdirSync(out, { recursive: true });
  const fb = process.env.AXE_LIVE_DEV_FBDIR;
  if (fb) {
    copyFileSync(join(fb, "Xvfb_screen0"), join(out, `${name}.xwd`));
    return;
  }
  // Without a framebuffer: Desktop's own composite of the window, native
  // component views included (`workspace.screenshot`).
  const r = rc("do", "workspace.screenshot", "target=app", "format=png", "scale=2", "--json");
  expect(r.ok, r.err).toBe(true);
  const sha = (JSON.parse(r.out) as { blob: string }).blob.slice("blob:".length);
  const res = await fetch(`${axe.url}/api/blobs/${sha}`);
  writeFileSync(join(out, `${name}.png`), Buffer.from(await res.arrayBuffer()));
}

async function sandboxText(app: ElectronApplication, selector: string): Promise<string> {
  return app.evaluate(async ({ webContents }, sel) => {
    const wc = webContents.getAllWebContents().find((w) => w.getURL().startsWith("axe-component://sandbox/"));
    if (!wc) return "";
    return String(await wc.executeJavaScript(`document.querySelector(${JSON.stringify(sel)})?.textContent ?? ""`));
  }, selector);
}

/** The test's own RC calls toast ("You (CLI) …"); keep them out of the frames. */
async function hideRcToasts(page: Page) {
  await page.evaluate(() => {
    for (const el of document.querySelectorAll("[role=status]")) {
      if (el.textContent?.startsWith("You (CLI)")) (el as HTMLElement).style.visibility = "hidden";
    }
  });
}

test.beforeAll(async () => {
  await axe.start();
  axe.cli("bot", "add", "cos");
  await axe.api("POST", "/api/chats/pair", { with: "cos" });
  for (const title of ["Ship the component CLI", "Review canvas tokens", "Draft release notes", "Rotate node keys"]) {
    axe.cli("task", "add", "--owner", "bot:cos", "--title", title, "--label", "demo");
  }
});

test.afterAll(() => axe.stop());

test("axe component dev opens a store component and remounts it on save", async () => {
  test.setTimeout(180_000);
  const work = mkdtempSync(join(tmpdir(), "axe-component-cli-"));
  const comp = join(work, "ops-pulse");
  axe.cli("component", "init", comp, "--title", "Active tasks");

  const userData = mkdtempSync(join(tmpdir(), "axe-component-cli-userdata-"));
  const scale = process.env.AXE_LIVE_DEV_SCALE;
  const app = await electron.launch({
    args: [
      resolve(import.meta.dirname, "../.."),
      ...(process.platform === "linux" ? ["--no-sandbox"] : []),
      ...(scale ? [`--force-device-scale-factor=${scale}`] : []),
    ],
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: join(axe.dir, "desktop-home"),
      DISPLAY: process.env.DISPLAY ?? "",
      XAUTHORITY: process.env.XAUTHORITY ?? "",
      AXE_SERVER: axe.url,
      AXE_TOKEN_FILE: join(axe.dir, "no-token"),
      AXE_DESKTOP_USER_DATA: userData,
      AXE_DESKTOP_TEST_HOOKS: "1",
    },
  });

  let dev: ChildProcess | undefined;
  try {
    const page = await app.firstWindow();
    await expect(page.getByRole("button", { name: "Switch chat (current: cos)" })).toBeVisible({ timeout: 30_000 });
    await expect.poll(() => rc("list").out, { timeout: 30_000 }).toContain(hostname());
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setBounds({ x: 0, y: 0, width: 1280, height: 800 }));
    expect(rc("set", "companion.form=hidden", "settings.theme=dark").ok).toBe(true);
    const notNow = page.getByRole("button", { name: "Not now" });
    if (await notNow.isVisible().catch(() => false)) await notNow.click();

    let log = "";
    dev = spawn(axeBinary(), ["component", "dev", comp, "--interval", "200"], {
      env: { HOME: join(axe.dir, "home"), PATH: "/usr/bin:/bin", AXE_SERVER: axe.url, AXE_RETRY_SECS: "0" },
    });
    dev.stdout?.on("data", (d) => (log += String(d)));
    dev.stderr?.on("data", (d) => (log += String(d)));
    await expect.poll(() => log, { timeout: 30_000 }).toMatch(/pane (\S+): watching/);
    const paneId = /pane (\S+): watching/.exec(log)![1];
    expect(log).toContain("doc:components/ops-pulse/manifest.json");

    // The starter: the store's active tasks, live, in Quiet tokens.
    await expect.poll(() => sandboxText(app, "#meta"), { timeout: 15_000 }).toBe("4 active");
    expect(await sandboxText(app, "#rows")).toContain("Ship the component CLI");
    await expect(page.getByTestId(`pane-header-${paneId}`)).toContainText("Active tasks");
    await hideRcToasts(page);
    await page.waitForTimeout(400);
    await shot("01-dark-starter");

    // Save: dev republishes and remounts the same pane.
    const src = readFileSync(join(comp, "index.js"), "utf8");
    writeFileSync(join(comp, "index.js"), src.replace("${tasks.length} active", "${tasks.length} open"));
    await expect.poll(() => sandboxText(app, "#meta"), { timeout: 20_000 }).toBe("4 open");
    await expect.poll(() => log, { timeout: 10_000 }).toContain(`pane ${paneId}: remount`);
    const inspected = JSON.parse(rc("do", "workspace.pane.inspect", `paneId=${paneId}`, "--json").out) as Record<string, unknown>;
    expect(inspected).toMatchObject({ componentId: "ops-pulse", status: "ready", manifestRef: "doc:components/ops-pulse/manifest.json" });
    const listed = JSON.parse(axe.cli("component", "list", "--json")) as { id: string; entry: string }[];
    expect(listed.map((c) => c.id)).toEqual(["ops-pulse"]);
    expect(inspected.entryRef).toBe(listed[0].entry);

    // A bundle with an import is refused before upload; the pane keeps the last good one.
    writeFileSync(join(comp, "index.js"), `import x from "./x.js";\nexport default x;\n`);
    await expect.poll(() => log, { timeout: 10_000 }).toContain("pack failed");
    expect(await sandboxText(app, "#meta")).toBe("4 open");
    writeFileSync(join(comp, "index.js"), src);
    await expect.poll(() => sandboxText(app, "#meta"), { timeout: 20_000 }).toBe("4 active");

    // Light theme.
    expect(rc("set", "settings.theme=light").ok).toBe(true);
    await expect.poll(() => app.evaluate(async ({ webContents }) => {
      const wc = webContents.getAllWebContents().find((w) => w.getURL().startsWith("axe-component://sandbox/"));
      return wc ? String(await wc.executeJavaScript(`document.documentElement.dataset.theme`)) : "";
    }), { timeout: 10_000 }).toBe("light");
    await hideRcToasts(page);
    await page.waitForTimeout(400);
    await shot("02-light-starter");
  } finally {
    dev?.kill("SIGINT");
    await app.close();
  }
});
