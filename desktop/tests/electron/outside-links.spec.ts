/**
 * What may open an address or connect this Mac, in the built app:
 * - a store widget opens a link only right after a click or key press in it,
 *   in a pane and in a window of its own, one per press; on load, on a timer
 *   or from an event it made itself, nothing opens and nothing is requested;
 * - an `axe-desktop://connect` link always warns, with the full host name and
 *   "Let agents run on this Mac" off, whatever the host.
 *
 * Synthetic local fixtures only. Headless Linux: `xvfb-run -a`.
 */
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { LocalAxe } from "./axe-server";
import { dismissOffer } from "./dismiss-offer";
import { gallery, galleryArgs } from "./gallery";

const axe = new LocalAxe();
let fixture: Server;
let fixtureUrl = "";
const requested: string[] = [];

type Main = {
  __axeDesktop: {
    widgetViews: { inspect(): { views: { blockedEvents: { kind: string }[] }[] } };
  };
};

// `window.tryAll()` asks for addresses in every way that is not a press.
const bundle = `
export default function mount(root, host) {
  const open = (path) => host.openResource({ kind: "browser", resource: { url: ${JSON.stringify("FIXTURE")} + path } });
  root.innerHTML = '<button id="link" style="position:fixed;inset:0;width:100%;height:100%">Release notes</button>';
  const button = root.querySelector("#link");
  let path = "/pressed";
  button.addEventListener("click", () => open(path));
  window.tryAll = async () => {
    path = "/made-up-click";
    open("/direct");
    button.click();
    button.dispatchEvent(new MouseEvent("click", { bubbles: true, metaKey: true, altKey: true }));
    button.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Enter", metaKey: true }));
    await new Promise((done) => setTimeout(() => { open("/timer"); done(); }, 100));
    path = "/pressed";
  };
  open("/load");
  void window.tryAll().then(() => host.setReadiness("ready"));
}
`;

test.beforeAll(async () => {
  await axe.start();
  axe.cli("bot", "add", "cos");
  await axe.api("POST", "/api/chats/pair", { with: "cos" });
  fixture = createServer((req, reply) => {
    requested.push(req.url ?? "");
    reply.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    reply.end("<!doctype html><title>Release notes</title><h1>Release notes</h1>");
  });
  await new Promise<void>((ok) => fixture.listen(0, "127.0.0.1", ok));
  fixtureUrl = `http://127.0.0.1:${(fixture.address() as { port: number }).port}`;

  const blob = await fetch(`${axe.url}/api/blobs`, {
    method: "POST",
    headers: { "content-type": "text/javascript" },
    body: bundle.replace("FIXTURE", fixtureUrl),
  });
  const { sha256 } = (await blob.json()) as { sha256: string };
  const manifest = join(axe.dir, "link-board.json");
  const none = { type: "object", additionalProperties: false, properties: {} };
  writeFileSync(
    manifest,
    JSON.stringify({
      schemaVersion: "canvas.widget.v1",
      id: "link-board",
      version: "1.0.0",
      source: "store",
      title: "Link board",
      entry: { kind: "blob", ref: `blob:${sha256}` },
      sizing: { minWidth: 320, minHeight: 220 },
      requestedCapabilities: [],
      configSchema: none,
      bindingsSchema: none,
      defaults: {},
    }),
  );
  axe.cli("doc", "set", "widgets/link-board/manifest.json", manifest);
});

test.afterAll(() => {
  fixture?.close();
  axe.stop();
});

async function launch(): Promise<{ app: ElectronApplication; page: Page }> {
  const app = await electron.launch({
    args: [resolve(import.meta.dirname, "../.."), ...(process.platform === "linux" ? ["--no-sandbox"] : []), ...galleryArgs],
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: join(axe.dir, "desktop-home"),
      DISPLAY: process.env.DISPLAY ?? "",
      XAUTHORITY: process.env.XAUTHORITY ?? "",
      AXE_SERVER: axe.url,
      AXE_TOKEN_FILE: join(axe.dir, "no-token"),
      AXE_DESKTOP_USER_DATA: mkdtempSync(join(tmpdir(), "axe-outside-links-userdata-")),
      AXE_DESKTOP_TEST_HOOKS: "1",
    },
  });
  const page = await app.firstWindow();
  await expect(page.getByRole("button", { name: "Switch chat (current: cos)" })).toBeVisible({ timeout: 30_000 });
  await dismissOffer(app);
  return { app, page };
}

const SANDBOX = "axe-widget://sandbox/";

/** The widget's page in the window titled `title`, or in the main window: runs `code` there. */
const inWidget = (app: ElectronApplication, title: string | null, code: string) =>
  app.evaluate(
    async ({ BrowserWindow }, [t, js, sandbox]) => {
      const win = BrowserWindow.getAllWindows().find((w) => (t ? w.getTitle() === t : w.getTitle() !== "Link board"))!;
      const view = (win.contentView.children as Electron.WebContentsView[]).find((v) => v.webContents?.getURL().startsWith(sandbox!));
      return view ? ((await view.webContents.executeJavaScript(js!)) as unknown) : null;
    },
    [title, code, SANDBOX] as const,
  );

/** A press as the system delivers it: through Main, into the widget's view. */
const press = (app: ElectronApplication, title: string | null, how: "mouse" | "Enter") =>
  app.evaluate(
    ({ BrowserWindow }, [t, key, sandbox]) => {
      const win = BrowserWindow.getAllWindows().find((w) => (t ? w.getTitle() === t : w.getTitle() !== "Link board"))!;
      const wc = (win.contentView.children as Electron.WebContentsView[]).find((v) => v.webContents?.getURL().startsWith(sandbox!))!.webContents;
      if (key === "mouse") {
        for (const type of ["mouseDown", "mouseUp"] as const) wc.sendInputEvent({ type, x: 60, y: 60, button: "left", clickCount: 1 });
      } else {
        wc.focus();
        wc.sendInputEvent({ type: "keyDown", keyCode: "Enter" });
        wc.sendInputEvent({ type: "char", keyCode: "Enter" });
        wc.sendInputEvent({ type: "keyUp", keyCode: "Enter" });
      }
    },
    [title, how, SANDBOX] as const,
  );

const refused = (app: ElectronApplication) =>
  app.evaluate(() => (globalThis as unknown as Main).__axeDesktop.widgetViews.inspect().views.flatMap((v) => v.blockedEvents.filter((e) => e.kind === "link")).length);

test("a widget opens a link only on a press in it, in a pane and in its own window", async () => {
  test.setTimeout(120_000);
  const { app, page } = await launch();
  const modal = page.getByTestId("preview-modal");
  const ready = `typeof window.tryAll === "function"`;
  const quiet = async () => {
    // Long enough for a refused link to have shown, had it been let through.
    await page.waitForTimeout(700);
    await expect(modal).toHaveCount(0);
    await expect(page.locator('[data-widget-id="axe.browser"]')).toHaveCount(0);
    expect(requested).toEqual([]);
  };
  const opensOnce = async (title: string | null, how: "mouse" | "Enter") => {
    await press(app, title, how);
    await expect(modal).toHaveAttribute("data-kind", "browser");
    await expect.poll(() => requested.filter((p) => p !== "/favicon.ico"), { timeout: 15_000 }).toEqual(["/pressed"]);
    await page.getByTestId("preview-modal").getByRole("button", { name: "Close" }).first().click();
    await expect(modal).toHaveCount(0);
    requested.length = 0;
  };
  try {
    const opened = await page.evaluate(() => (window as unknown as { axe: { widgetLoadManifest(r: string): Promise<{ ok: boolean }> } }).axe.widgetLoadManifest("doc:widgets/link-board/manifest.json"));
    expect(opened.ok).toBe(true);
    await page.keyboard.press(process.platform === "darwin" ? "Meta+K" : "Control+K");
    await page.getByRole("combobox").fill("widget:link");
    await expect(page.locator('#cmdk-list [role="option"][data-kind="widget"]')).toHaveCount(1, { timeout: 15_000 });
    await page.getByRole("combobox").press("Enter");

    // In a pane: on load, then in every way that is not a press.
    await expect.poll(() => inWidget(app, null, ready), { timeout: 20_000 }).toBe(true);
    await quiet();
    await inWidget(app, null, "window.tryAll()");
    await quiet();
    expect(await refused(app)).toBeGreaterThan(0);
    await opensOnce(null, "mouse");
    await opensOnce(null, "Enter");
    // The press is used up.
    await inWidget(app, null, "window.tryAll()");
    await quiet();

    // In a window of its own; the link opens in the main window.
    const next = app.waitForEvent("window", { timeout: 15_000 });
    const action = page.locator('[data-widget-id="link-board"]').getByRole("button", { name: "Open in new window" });
    await action.focus();
    await action.press("Enter");
    await next;
    await expect.poll(() => inWidget(app, "Link board", ready).catch(() => null), { timeout: 20_000 }).toBe(true);
    await quiet();
    await inWidget(app, "Link board", "window.tryAll()");
    await quiet();
    await opensOnce("Link board", "mouse");
    await inWidget(app, "Link board", "window.tryAll()");
    await quiet();
  } finally {
    await app.close();
  }
});

test("a pairing link warns with the full host and leaves this Mac's agents off, for any host", async () => {
  const { app, page } = await launch();
  try {
    const code = `axe_p_${"k".repeat(43)}`;
    for (const [name, server, cloud] of [
      ["instance", "https://ab12cd34.axe-os.app", true],
      ["tunnel", "https://t-web1-ab12cd34.axe-os.app", false],
      ["blobs", "https://b-ab12cd34.axe-os.app", false],
      ["other", "https://axe.example.com", false],
    ] as const) {
      const host = new URL(server).host;
      await app.evaluate(({ app: a }, url) => void a.emit("open-url", { preventDefault() {} }, url), `axe-desktop://connect?server=${encodeURIComponent(server)}&pair=${code}`);
      const dialog = page.getByRole("dialog", { name: `Connect to ${host}?` });
      await expect(dialog).toBeVisible();
      await gallery(app, page, `pairing-${name}`);
      await expect(dialog.getByRole("note")).toContainText(`Connect only if you know and trust ${host}`);
      await expect(dialog.getByRole("checkbox", { name: "Let agents run on this Mac" })).not.toBeChecked();
      await expect(dialog).toContainText(cloud ? "to an Axe Cloud instance." : "to this server.");
      if (cloud) await expect(dialog).not.toContainText("Not the address of an Axe Cloud instance");
      else await expect(dialog).toContainText("Not the address of an Axe Cloud instance");
      await expect(dialog).not.toContainText(/\byour\b/i);
      await dialog.getByRole("button", { name: "Cancel" }).click();
      await expect(dialog).toHaveCount(0);
    }
  } finally {
    await app.close();
  }
});
