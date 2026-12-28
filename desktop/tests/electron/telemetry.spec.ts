/**
 * The local activity log in the real app, read with the real `axe telemetry
 * inspect`: a press that does not become a click next to one that does,
 * presses in a web pane and a store widget, and that nothing the user wrote
 * or browsed is in the files.
 *
 * Synthetic local fixtures only. Headless Linux: `xvfb-run -a`.
 */
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { LocalAxe, axeBinary } from "./axe-server";
import { dismissOffer } from "./dismiss-offer";
import { gallery } from "./gallery";
import events from "../../src/shared/telemetry-events.json" with { type: "json" };

const MARK = "zq7marker";
const axe = new LocalAxe();
let fixture: Server;
let fixtureUrl = "";
let chatId = 0;
type Row = Record<string, unknown> & { event: string };

const WIDGET = `export default function mount(root, host) {
  root.innerHTML = '<button data-testid="sidebar-chat" style="position:fixed;inset:0">${MARK}</button>';
  host.setReadiness("ready");
}`;

test.beforeAll(async () => {
  await axe.start();
  axe.cli("bot", "add", "cos");
  chatId = (await axe.api<{ id: number }>("POST", "/api/chats/pair", { with: "cos" })).id;
  const res = await fetch(`${axe.url}/api/blobs`, { method: "POST", headers: { "content-type": "text/javascript" }, body: WIDGET });
  const { sha256 } = (await res.json()) as { sha256: string };
  const manifest = join(axe.dir, "manifest.json");
  const none = { type: "object", additionalProperties: false, properties: {} };
  writeFileSync(
    manifest,
    JSON.stringify({
      schemaVersion: "canvas.widget.v1",
      id: MARK,
      version: "1.0.0",
      source: "store",
      title: `${MARK} widget`,
      entry: { kind: "blob", ref: `blob:${sha256}` },
      sizing: { minWidth: 320, minHeight: 220 },
      requestedCapabilities: [],
      configSchema: none,
      bindingsSchema: none,
      defaults: {},
    }),
  );
  axe.cli("doc", "set", `widgets/${MARK}/manifest.json`, manifest);
  axe.cli("doc", "set", `${MARK}/notes.md`, manifest);
  fixture = createServer((_req, reply) => {
    reply.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    reply.end(`<!doctype html><title>${MARK}</title><button data-control="sidebar-chat" style="position:fixed;inset:0">${MARK}</button>`);
  });
  await new Promise<void>((ok) => fixture.listen(0, "127.0.0.1", ok));
  fixtureUrl = `http://127.0.0.1:${(fixture.address() as { port: number }).port}`;
});

test.afterAll(() => {
  fixture?.close();
  axe.stop();
});

async function launch(home: string, more: Record<string, string> = {}): Promise<{ app: ElectronApplication; page: Page }> {
  const app = await electron.launch({
    args: [resolve(import.meta.dirname, "../.."), ...(process.platform === "linux" ? ["--no-sandbox"] : [])],
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: home,
      DISPLAY: process.env.DISPLAY ?? "",
      XAUTHORITY: process.env.XAUTHORITY ?? "",
      AXE_SERVER: axe.url,
      AXE_TOKEN_FILE: join(axe.dir, "no-token"),
      AXE_DESKTOP_USER_DATA: mkdtempSync(join(tmpdir(), "axe-desktop-log-e2e-")),
      AXE_DESKTOP_TEST_HOOKS: "1",
      ...more,
    },
  });
  const page = await app.firstWindow();
  await expect(page.getByRole("button", { name: "Switch chat (current: cos)" })).toBeVisible({ timeout: 30_000 });
  await dismissOffer(app);
  return { app, page };
}

function inspect(home: string, ...args: string[]): string {
  const r = spawnSync(axeBinary(), ["telemetry", "inspect", ...args], { env: { HOME: home, PATH: "/usr/bin:/bin" }, encoding: "utf8" });
  if (r.status !== 0) throw new Error(r.stderr);
  return r.stdout;
}
const rowsOf = (home: string, ...args: string[]) =>
  inspect(home, "--json", ...args)
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Row);

/** A press at the middle of a native child view, as the system sends it. */
const pressView = (app: ElectronApplication, url: string) =>
  app.evaluate(({ webContents }, start) => {
    const wc = webContents.getAllWebContents().find((w) => w.getURL().startsWith(start))!;
    for (const type of ["mouseDown", "mouseUp"] as const) wc.sendInputEvent({ type, x: 60, y: 60, button: "left", clickCount: 1 });
  }, url);

test("a press that was lost shows apart from one that clicked, and nothing the user wrote is kept", async () => {
  const home = mkdtempSync(join(tmpdir(), "axe-log-home-"));
  const dir = join(home, ".local", "state", "axe", "telemetry");
  const { app, page } = await launch(home);
  let closed = false;
  try {
    const mod = process.platform === "darwin" ? "Meta" : "Control";
    // Text everywhere: a draft, a message, a chat title, a link, a doc.
    const editor = page.getByRole("textbox", { name: "Message" }).first();
    await editor.click();
    await page.keyboard.type(`${MARK} sent`);
    await page.keyboard.press("Enter");
    await expect(page.getByText(`${MARK} sent`).first()).toBeVisible();
    await page.keyboard.type(`${MARK} draft`);
    await axe.api("POST", `/api/chats/${chatId}/messages`, { text: `# ${MARK}\n[${MARK} page](${fixtureUrl}/${MARK}?q=${MARK}) doc:${MARK}/notes.md`, client: "test", actor: "bot:cos" });

    // The search button: a whole click, then a press that is let go elsewhere.
    const search = page.getByTestId("chrome-search");
    const box = (await search.boundingBox())!;
    const on = [box.x + box.width / 2, box.y + box.height / 2] as const;
    await search.click();
    await expect(page.getByTestId("cmdk")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("cmdk")).toBeHidden();
    await page.mouse.move(...on);
    await page.mouse.down();
    await page.mouse.move(on[0], on[1] + 300, { steps: 3 });
    await page.mouse.up();

    await page.getByRole("link", { name: `${MARK} page` }).click({ modifiers: [mod] });
    await expect.poll(() => app.evaluate(({ webContents }, u) => webContents.getAllWebContents().some((w) => w.getURL().startsWith(u) && !w.isLoading()), fixtureUrl), { timeout: 20_000 }).toBe(true);
    await pressView(app, fixtureUrl);
    await page.keyboard.press(`${mod}+K`);
    await page.getByRole("combobox").fill(`widget:${MARK}`);
    await expect(page.locator('#cmdk-list [role="option"] [data-label]')).toHaveText([`${MARK} widget`], { timeout: 15_000 });
    await page.keyboard.press("Enter");
    await expect.poll(() => app.evaluate(({ webContents }) => webContents.getAllWebContents().some((w) => w.getURL().startsWith("axe-widget://sandbox/") && !w.isLoading())), { timeout: 20_000 }).toBe(true);
    await pressView(app, "axe-widget://sandbox/");
    // An error nothing handles, its message with the marker in it.
    await page.evaluate((m) => void setTimeout(() => { throw new Error(m); }), MARK);
    await app.evaluate((_e, m) => void Promise.reject(new Error(m)), MARK);
    await page.waitForTimeout(300);

    await app.close();
    closed = true;

    const rows = rowsOf(home).filter((r) => r.process === "desktop");
    const presses = rows.filter((r) => r.event === "press_single");
    const stages = (press: unknown) => presses.filter((r) => r.press === press).map((r) => r.stage);
    const downs = presses.filter((r) => r.stage === "pointer_down" && r.control === "chrome-search");
    expect(downs).toHaveLength(2);
    expect(stages(downs[0].press)).toEqual(["received", "pointer_down", "pointer_up", "click"]);
    expect(presses.filter((r) => r.press === downs[0].press && r.stage === "click")[0].control).toBe("chrome-search");
    // Let go elsewhere: no click on the button.
    expect(presses.filter((r) => r.press === downs[1].press && r.stage === "click" && r.control === "chrome-search")).toEqual([]);
    expect(stages(downs[1].press).slice(0, 3)).toEqual(["received", "pointer_down", "pointer_up"]);
    for (const r of presses) {
      expect(typeof r.app_active).toBe("boolean");
      expect(typeof r.window_focused).toBe("boolean");
    }
    // The presses in order, by their number.
    const received = presses.filter((r) => r.stage === "received").map((r) => r.press as number);
    expect(received).toEqual([...received].sort((a, b) => a - b));
    // A page's and a widget's press: that kind of view got it, and no more.
    for (const view of ["browser", "widget"]) {
      const of = presses.filter((r) => r.view === view);
      expect(of.map((r) => [r.stage, r.control])).toEqual([["received", "none"]]);
      expect(stages(of[0].press)).toEqual(["received"]);
    }
    const has = (want: Record<string, unknown>) => expect(rows).toContainEqual(expect.objectContaining(want));
    has({ event: "ipc", channel: "get-state", outcome: "ok" });
    has({ event: "hub_action_single", action: "sendMessage", outcome: "ok" });
    has({ event: "shortcut_single", shortcut: "search" });
    has({ event: "pane_single", pane: "browser", change: "opened" });
    has({ event: "pane_single", pane: "custom", change: "opened" });
    has({ event: "pane_single", pane: "custom", change: "hidden" });
    has({ event: "window_single", change: "show" });
    has({ event: "error_single", part: "window", error: "error" });
    has({ event: "error_single", part: "main", error: "rejection" });
    has({ event: "process", after_crash: false });

    // Text and the time range, as a person reads it.
    const clicked = presses.find((r) => r.press === downs[0].press && r.stage === "click")!;
    const at = new Date((clicked.at as number) * 1000 + (clicked.at_ms as number)).toISOString();
    expect(inspect(home, "--since", at)).toContain(`${at} desktop press_single app_active=`);
    expect(rowsOf(home, "--until", at).filter((r) => r.event === "press_single").every((r) => (r.press as number) <= (clicked.press as number))).toBe(true);

    // Only listed fields, and text only from the lists.
    const defs = events.events as Record<string, { fields: Record<string, string> }>;
    const lists = events.names as Record<string, string[]>;
    for (const r of rows)
      for (const [k, v] of Object.entries(r)) {
        if (["at", "at_ms", "seq", "run", "event", "process"].includes(k)) continue;
        const kind = defs[r.event].fields[k];
        expect(kind, `${r.event}.${k}`).toBeDefined();
        if (typeof v === "string") expect([...(lists[kind.replace("name:", "")] ?? []), "other", "none"], `${r.event}.${k}`).toContain(v);
      }
    const files = readdirSync(dir);
    expect(files.some((f) => f.endsWith(".recent"))).toBe(true);
    for (const f of files) expect((f + readFileSync(join(dir, f), "utf8")).toLowerCase()).not.toContain(MARK);
  } finally {
    if (!closed) await app.close();
  }
});

test("either switch turns it off, and the limits are the ones of axe itself", async () => {
  const core = JSON.parse(readFileSync(resolve(import.meta.dirname, "../../../crates/axe-core/src/telemetry/events.json"), "utf8")) as { limits: unknown };
  expect(events.limits).toEqual(core.limits);
  for (const how of ["config", "env"] as const) {
    const home = mkdtempSync(join(tmpdir(), "axe-log-off-"));
    if (how === "config") {
      mkdirSync(join(home, ".config", "axe"), { recursive: true });
      writeFileSync(join(home, ".config", "axe", "config.toml"), "[telemetry]\nenabled = false\n");
    }
    const { app, page } = await launch(home, how === "env" ? { DO_NOT_TRACK: "1" } : {});
    await page.getByTestId("chrome-search").click();
    // Past the first write, a second after the first event.
    await page.waitForTimeout(2500);
    await app.close();
    expect(readdirSync(home, { recursive: true, encoding: "utf8" }).filter((f) => f.includes("telemetry"))).toEqual([]);
  }
});

test("a problem report opens a filled-in GitHub issue and goes nowhere else", async () => {
  const asked: string[] = [];
  const host = createServer((req, res) => {
    const parts: Buffer[] = [];
    req.on("data", (d: Buffer) => parts.push(d)).on("end", () => (asked.push(`${req.method} ${req.url} ${Buffer.concat(parts).toString("latin1")}`), res.end("{}")));
  });
  await new Promise<void>((ok) => host.listen(0, "127.0.0.1", ok));
  const home = mkdtempSync(join(tmpdir(), "axe-report-home-"));
  mkdirSync(join(home, ".config", "axe"), { recursive: true });
  writeFileSync(join(home, ".config", "axe", "config.toml"), `[telemetry]\nendpoint = "http://127.0.0.1:${(host.address() as { port: number }).port}"\n`);
  const { app, page } = await launch(home, { AXE_DESKTOP_APP_MENU: "1" });
  try {
    // What leaves for the browser and the file manager: recorded, not opened.
    await app.evaluate(({ shell }) => {
      const g = globalThis as { __opened?: string[]; __folders?: string[] };
      [g.__opened, g.__folders] = [[], []];
      shell.openExternal = async (url: string) => void g.__opened!.push(url);
      shell.openPath = async (path: string) => (g.__folders!.push(path), "");
    });
    const opened = () => app.evaluate(() => (globalThis as { __opened?: string[] }).__opened!);
    const report = async () => {
      expect(await app.evaluate(() => (globalThis as unknown as { __axeDesktop: { appMenu: { click(id: string): boolean } } }).__axeDesktop.appMenu.click("report-problem"))).toBe(true);
      return page.getByRole("dialog", { name: "Report a problem" });
    };
    const words = `${MARK}: 停住了 & then #7\nsecond line`;
    let dialog = await report();
    await dialog.getByLabel("What happened?").fill(words);
    await gallery(app, page, "app-dialog");
    await dialog.getByRole("button", { name: "Open GitHub issue" }).click();
    await expect(page.getByRole("dialog", { name: "Finish on GitHub" })).toBeVisible();
    const [url, ...more] = (await opened()).map((u) => new URL(u));
    expect(more).toEqual([]);
    expect(url.origin + url.pathname).toBe("https://github.com/popodidi/axe/issues/new");
    expect(url.searchParams.get("title")).toBe(`${MARK}: 停住了 & then #7`);
    // Only what was ticked at first: the words, the version and the system.
    expect(url.searchParams.get("body")).toMatch(new RegExp(`^### What happened\\?\n\n${words}\n\n### Version and system\n\n[^\n]+$`));
    expect(await app.evaluate(() => (globalThis as { __folders?: string[] }).__folders)).toEqual([]);
    await page.getByRole("button", { name: "Done" }).click();

    dialog = await report();
    await dialog.getByLabel("What happened?").fill(words);
    await dialog.getByRole("checkbox", { name: /^Screenshot of this window/ }).check();
    await dialog.getByRole("button", { name: "Open GitHub issue" }).click();
    await expect(page.getByTestId("report-opened")).toContainText(/screenshot\.(jpg|png)/);
    await gallery(app, page, "app-opened");
    const [folder] = await app.evaluate(() => (globalThis as { __folders?: string[] }).__folders!);
    expect(readdirSync(folder)).toEqual([expect.stringMatching(/^screenshot\.(jpg|png)$/)]);
    await page.getByRole("button", { name: "Done" }).click();
    await page.waitForTimeout(1500);
    // The telemetry host hears of updates and usage, never of a report.
    expect(asked.filter((a) => a.includes("report") || a.includes(MARK))).toEqual([]);
  } finally {
    await app.close();
    await new Promise<void>((ok) => host.close(() => ok()));
  }
});
