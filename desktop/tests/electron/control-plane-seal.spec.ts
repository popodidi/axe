/**
 * The Control Plane's runtime sign-in sealed through Desktop (task 4269),
 * end to end: the built app, a real `axe mono` (server and node) in a scratch
 * HOME, and a local provider stand-in for the key check. The server listens
 * on this machine's non-loopback address when it has one, so the Control
 * Plane pane is a plain-http page with no WebCrypto: only Desktop's bridge
 * can seal there. Proves:
 * 1. Another origin in a pane gets no `window.axeDesktop`; the Control Plane does.
 * 2. Adding OpenCode and typing a DeepSeek key in the sign-in dialog seals it
 *    through Desktop; only the sealed reply is sent, and the runtime turns
 *    working once the node's key check passes.
 * 3. The key reaches the node's login store and nothing else: not the
 *    server's database, state or log.
 * Optional light/dark composites with `AXE_SEAL_SHOTS_DIR`. Needs AXE_BIN
 * (an axe with this web embedded) and the OpenCode CLI on PATH (skipped without).
 */
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { createServer as netServer } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { axeBinary } from "./axe-server";

const shotsDir = process.env.AXE_SEAL_SHOTS_DIR || "";

const freePort = () =>
  new Promise<number>((res, rej) => {
    const s = netServer();
    s.listen(0, "0.0.0.0", () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => res(port));
    });
    s.on("error", rej);
  });

/** This machine's first non-loopback IPv4 address: an origin that is not a secure context. */
function plainHttpHost(): string {
  for (const list of Object.values(networkInterfaces())) {
    for (const a of list ?? []) if (a.family === "IPv4" && !a.internal) return a.address;
  }
  return "127.0.0.1";
}

/** A provider's key check: a model list for `key`, 401 for anything else. */
async function keyMock(key: string): Promise<{ server: Server; url: string }> {
  const server = createServer((req, res) => {
    const ok = req.headers.authorization === `Bearer ${key}`;
    res.writeHead(ok ? 200 : 401, { "content-type": "application/json" });
    res.end(JSON.stringify(ok ? { object: "list", data: [{ id: "m-1", object: "model" }] } : { error: "invalid key" }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  return { server, url: `http://127.0.0.1:${(server.address() as { port: number }).port}` };
}

/** A plain page on another origin. */
async function otherSite(): Promise<{ server: Server; url: string }> {
  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<!doctype html><title>Other site</title><h1>Other site</h1>");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  return { server, url: `http://127.0.0.1:${(server.address() as { port: number }).port}/` };
}

/** Every file under `dir` that contains `needle`. */
function filesContaining(dir: string, needle: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) out.push(...filesContaining(p, needle));
    else if (st.size < 256 * 1024 * 1024 && readFileSync(p).includes(needle)) out.push(p);
  }
  return out;
}

type Pane = { webContents: { id: number; getURL(): string; executeJavaScript(code: string): Promise<unknown>; focus(): void; sendInputEvent(ev: Record<string, unknown>): void } };

/** Runs `code` in the Control Plane pane (the window's only child view). */
const inPane = (app: ElectronApplication, code: string) =>
  app.evaluate(async ({ BrowserWindow }, code) => {
    const win = BrowserWindow.getAllWindows()[0];
    const pane = (win.contentView.children as unknown as Pane[]).find((c) => c.webContents && c.webContents.id !== win.webContents.id);
    if (!pane) return null;
    return pane.webContents.executeJavaScript(code);
  }, code);

/** Types `text` into the pane's focused field as key presses. */
const typeInPane = (app: ElectronApplication, text: string) =>
  app.evaluate(({ BrowserWindow }, text) => {
    const win = BrowserWindow.getAllWindows()[0];
    const pane = (win.contentView.children as unknown as Pane[]).find((c) => c.webContents && c.webContents.id !== win.webContents.id)!;
    pane.webContents.focus();
    for (const ch of text) pane.webContents.sendInputEvent({ type: "char", keyCode: ch });
  }, text);

async function captureComposite(app: ElectronApplication, page: Page, name: string): Promise<void> {
  if (!shotsDir) return;
  mkdirSync(shotsDir, { recursive: true });
  const captured = await app.evaluate(async ({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0];
    const mainImg = await win.webContents.capturePage();
    const children: { bounds: { x: number; y: number; width: number; height: number }; dataUrl: string }[] = [];
    for (const c of win.contentView.children as unknown as { getBounds(): { x: number; y: number; width: number; height: number }; webContents?: Electron.WebContents }[]) {
      if (!c.webContents || c.webContents.id === win.webContents.id) continue;
      const bounds = c.getBounds();
      if (bounds.width > 0 && bounds.height > 0) children.push({ bounds, dataUrl: (await c.webContents.capturePage()).toDataURL() });
    }
    return { mainDataUrl: mainImg.toDataURL(), mainSize: mainImg.getSize(), children };
  });
  const png = await page.evaluate(async ({ mainDataUrl, mainSize, children }) => {
    const load = (src: string) =>
      new Promise<HTMLImageElement>((res, rej) => {
        const i = new Image();
        i.onload = () => res(i);
        i.onerror = rej;
        i.src = src;
      });
    const canvas = document.createElement("canvas");
    canvas.width = mainSize.width;
    canvas.height = mainSize.height;
    const ctx = canvas.getContext("2d")!;
    ctx.drawImage(await load(mainDataUrl), 0, 0);
    const dpr = mainSize.width / Math.max(1, window.innerWidth);
    for (const ch of children) ctx.drawImage(await load(ch.dataUrl), ch.bounds.x * dpr, ch.bounds.y * dpr, ch.bounds.width * dpr, ch.bounds.height * dpr);
    return canvas.toDataURL("image/png").replace(/^data:image\/png;base64,/, "");
  }, captured);
  writeFileSync(join(shotsDir, `${name}.png`), Buffer.from(png, "base64"));
}

/** Whether `bin` is on PATH: the node runs OpenCode's own CLI to add it. */
const onPath = (bin: string) => (process.env.PATH ?? "").split(delimiter).some((d) => d && existsSync(join(d, bin)));

test("Control Plane runtime sign-in seals through Desktop on a plain-http server", async () => {
  test.skip(!onPath("opencode"), "needs the OpenCode CLI on PATH");
  test.setTimeout(240_000);
  const key = `sk-e2e-${randomBytes(12).toString("hex")}`;
  const mock = await keyMock(key);
  const other = await otherSite();
  const dir = mkdtempSync(join(tmpdir(), "axe-seal-e2e-"));
  const home = join(dir, "home");
  mkdirSync(join(home, ".config/axe"), { recursive: true });
  mkdirSync(join(home, "runtimes"));
  writeFileSync(join(home, ".config/axe/config.toml"), `[runtimes]\ndir = "${join(home, "runtimes")}"\n`);
  const port = await freePort();
  const host = plainHttpHost();
  const serverUrl = `http://${host}:${port}`;
  const log = join(dir, "mono.log");
  const fd = openSync(log, "a");
  const mono: ChildProcess = spawn(axeBinary(), ["mono", "--listen", `0.0.0.0:${port}`], {
    env: { HOME: home, PATH: process.env.PATH ?? "/usr/bin:/bin", TMPDIR: tmpdir(), AXE_KEY_CHECK_BASE: mock.url, DO_NOT_TRACK: "1" },
    stdio: ["ignore", fd, fd],
  });
  let app: ElectronApplication | null = null;
  try {
    await expect.poll(async () => (await fetch(`http://127.0.0.1:${port}/healthz`).catch(() => null))?.ok ?? false, { timeout: 30_000 }).toBe(true);
    const token = readFileSync(join(home, ".config/axe/token"), "utf8").trim();
    const userData = join(dir, "user-data");
    mkdirSync(userData);
    app = await electron.launch({
      args: [resolve(import.meta.dirname, "../.."), ...(process.platform === "linux" ? ["--no-sandbox"] : [])],
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: join(dir, "app-home"),
        DISPLAY: process.env.DISPLAY ?? "",
        XAUTHORITY: process.env.XAUTHORITY ?? "",
        AXE_SERVER: serverUrl,
        AXE_TOKEN: token,
        AXE_DESKTOP_USER_DATA: userData,
        AXE_DESKTOP_TEST_HOOKS: "1",
      },
    });
    const page = await app.firstWindow();
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1360, 900));
    await expect(page.getByTestId("chrome-search")).toBeVisible({ timeout: 30_000 });
    await page.getByTestId("chrome-search").click();
    await page.getByRole("combobox").fill("Control Plane");
    await page.getByRole("option", { name: /Control Plane/i }).click();
    await expect.poll(() => inPane(app!, "location.origin"), { timeout: 30_000 }).toBe(serverUrl);

    // 1. The bridge: none for another origin, one for the Control Plane.
    await inPane(app, `location.href = ${JSON.stringify(other.url)}`);
    await expect.poll(() => inPane(app!, "document.title"), { timeout: 15_000 }).toBe("Other site");
    expect(await inPane(app, "typeof window.axeDesktop")).toBe("undefined");
    await inPane(app, `location.href = ${JSON.stringify(`${serverUrl}/settings`)}`);
    await expect.poll(() => inPane(app!, "typeof window.axeDesktop?.seal"), { timeout: 30_000 }).toBe("function");
    if (host !== "127.0.0.1") expect(await inPane(app, "window.isSecureContext")).toBe(false);

    // 2. Add OpenCode, pick DeepSeek, type the key in the dialog.
    // A real click (mouse events at the element's centre), as the owner makes it.
    const click = async (selector: string, text = "") => {
      const at = (await inPane(
        app!,
        `(() => { const b = [...document.querySelectorAll(${JSON.stringify(selector)})].find((e) => e.textContent.trim().startsWith(${JSON.stringify(text)}) && e.getClientRects().length); if (!b) return null; b.scrollIntoView({ block: "center" }); const r = b.getBoundingClientRect(); return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }; })()`,
      )) as { x: number; y: number } | null;
      if (!at) return false;
      await app!.evaluate(({ BrowserWindow }, at) => {
        const win = BrowserWindow.getAllWindows()[0];
        const pane = (win.contentView.children as unknown as Pane[]).find((c) => c.webContents && c.webContents.id !== win.webContents.id)!;
        pane.webContents.focus();
        for (const type of ["mouseMove", "mouseDown", "mouseUp"]) pane.webContents.sendInputEvent({ type, x: at.x, y: at.y, button: "left", clickCount: 1 });
      }, at);
      return true;
    };
    // Until the page has hydrated, a click does nothing: press until the dialog is up.
    const dialogUp = () => inPane(app!, `document.querySelectorAll('[role="dialog"][data-axe-layer]').length > 0`);
    await expect
      .poll(async () => (await dialogUp()) || ((await click('section[aria-label="Runtimes"] button', "Add runtime")) && false), { timeout: 30_000, intervals: [1000] })
      .toBe(true);
    await expect.poll(() => click('[role="dialog"] label:has(input[value="opencode"])'), { timeout: 30_000 }).toBe(true);
    await expect.poll(() => click('[role="dialog"] button', "Add OpenCode"), { timeout: 10_000 }).toBe(true);
    await expect.poll(() => click('[role="dialog"] button', "DeepSeek"), { timeout: 90_000 }).toBe(true);
    await expect.poll(() => inPane(app!, `document.activeElement?.type ?? ""`), { timeout: 30_000 }).toBe("password");
    const text = String(await inPane(app, `document.querySelector('[role="dialog"]').innerText`));
    expect(text).toContain("Axe Desktop encrypts it to the node's key");
    expect(text).not.toContain("Sealed reply");
    await typeInPane(app, key);
    for (const theme of ["light", "dark"]) {
      await page.evaluate((theme) => (window as unknown as { axe: { setAppSettings(p: unknown): Promise<unknown> } }).axe.setAppSettings({ theme }), theme);
      // The portal keeps its own theme (dark by default): match the app's.
      await inPane(app, `(() => { const r = document.documentElement; if (${JSON.stringify(theme)} === "light") r.dataset.theme = "light"; else delete r.dataset.theme; window.dispatchEvent(new Event("axe-theme")); })()`);
      await page.waitForTimeout(400);
      await captureComposite(app, page, `control-plane-seal-desktop-${theme}`);
    }
    await expect.poll(() => click('[role="dialog"] button', "Send to node"), { timeout: 10_000 }).toBe(true);
    await expect.poll(() => inPane(app!, `document.querySelector('[role="dialog"][data-axe-layer]') === null`), { timeout: 30_000 }).toBe(true);
    await expect
      .poll(() => inPane(app!, `[...document.querySelectorAll('[data-runtime]')].map((r) => r.innerText).join(" | ")`), { timeout: 90_000 })
      .toMatch(/Opencode 1[\s\S]*working/);
    if (shotsDir) await captureComposite(app, page, "control-plane-seal-desktop-done");

    // 3. The key reached only the node's login store (`axe mono` runs the
    // node in the same HOME): not the server's database, state or log.
    const runtimes = join(home, "runtimes");
    expect(filesContaining(home, key).filter((f) => !f.startsWith(`${runtimes}/`))).toEqual([]);
    expect(filesContaining(runtimes, key)).toEqual([join(runtimes, "opencode-1/login/DEEPSEEK_API_KEY")]);
    expect(readFileSync(log, "utf8")).not.toContain(key);
  } finally {
    await app?.close().catch(() => {});
    mono.kill("SIGINT");
    mock.server.close();
    other.server.close();
  }
});
