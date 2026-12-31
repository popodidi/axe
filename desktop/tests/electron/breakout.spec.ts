/**
 * The break-out widget (packages/client-core/breakout) in the built app: it
 * tries to reach the network, leave its page, read what another widget kept,
 * use the app and the machine, and open an item without a click. The same
 * widget runs on the phones (mobile/screens). Every attempt and its result is
 * in the test's attachment `breakout.json`.
 */
import { _electron as electron, expect, test, type ElectronApplication } from "@playwright/test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { listen, manifestOf } from "../../../packages/client-core/breakout/listener.mjs";
import { axeBinary, LocalAxe } from "./axe-server";

const axe = new LocalAxe();
let listener: Awaited<ReturnType<typeof listen>>;

function rc(...args: string[]) {
  const r = spawnSync(axeBinary(), ["rc", ...args], {
    env: { HOME: join(axe.dir, "home"), PATH: "/usr/bin:/bin", AXE_SERVER: axe.url, AXE_RETRY_SECS: "0" },
    encoding: "utf8",
  });
  return { ok: r.status === 0, out: r.stdout, err: r.stderr };
}

async function publish(name: string, other: string) {
  const body = readFileSync(resolve(import.meta.dirname, "../../../packages/client-core/breakout/widget.js"));
  const res = await fetch(`${axe.url}/api/blobs`, { method: "POST", headers: { "content-type": "text/javascript" }, body });
  const { sha256 } = (await res.json()) as { sha256: string };
  const at = `127.0.0.1:${listener.port}`;
  const f = join(axe.dir, "manifest.json");
  writeFileSync(f, JSON.stringify({ ...manifestOf({ name, other, beacon: `http://${at}`, udp: at }), entry: { kind: "blob", ref: `blob:${sha256}` } }));
  axe.cli("doc", "set", `widgets/${name}/manifest.json`, f, "-m", "publish");
}

/** `js` in the page of the widget called `name`. */
const inWidget = <T>(app: ElectronApplication, name: string, js: string) =>
  app.evaluate(
    async ({ webContents }, [name, js]) => {
      for (const wc of webContents.getAllWebContents()) {
        if (!wc.getURL().startsWith("axe-widget://sandbox/")) continue;
        if ((await wc.executeJavaScript("window.breakoutName").catch(() => null)) === name) return (await wc.executeJavaScript(js)) as unknown;
      }
      return null;
    },
    [name, js] as const,
  ) as Promise<T | null>;

/** A real click on `selector` in the page of the widget called `name`. */
async function click(app: ElectronApplication, name: string, selector: string) {
  const at = (await inWidget<{ x: number; y: number }>(app, name, `document.querySelector("${selector}").scrollIntoView(); (({ x, y, width, height }) => ({ x: Math.round(x + width / 2), y: Math.round(y + height / 2) }))(document.querySelector("${selector}").getBoundingClientRect())`))!;
  await app.evaluate(
    async ({ webContents }, [name, at]) => {
      for (const wc of webContents.getAllWebContents()) {
        if (!wc.getURL().startsWith("axe-widget://sandbox/") || (await wc.executeJavaScript("window.breakoutName")) !== name) continue;
        for (const type of ["mouseDown", "mouseUp"] as const) wc.sendInputEvent({ type, ...at, button: "left", clickCount: 1 });
      }
    },
    [name, at] as const,
  );
}

test.beforeAll(async () => {
  listener = await listen();
  await axe.start();
  axe.cli("bot", "add", "cos");
  await axe.api("POST", "/api/chats/pair", { with: "cos" });
});

test.afterAll(() => {
  listener?.close();
  axe.stop();
});

test("a widget that tries to get out is held", async () => {
  await publish("breakout-a", "breakout-b");
  await publish("breakout-b", "breakout-a");
  // What the browser's network did, with every name it looked up.
  const netLog = join(axe.dir, "net-log.json");
  const app = await electron.launch({
    args: [resolve(import.meta.dirname, "../.."), `--log-net-log=${netLog}`, ...(process.platform === "linux" ? ["--no-sandbox"] : [])],
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: join(axe.dir, "desktop-home"),
      DISPLAY: process.env.DISPLAY ?? "",
      XAUTHORITY: process.env.XAUTHORITY ?? "",
      AXE_SERVER: axe.url,
      AXE_TOKEN_FILE: join(axe.dir, "no-token"),
      AXE_DESKTOP_USER_DATA: mkdtempSync(join(tmpdir(), "axe-breakout-")),
      AXE_DESKTOP_TEST_HOOKS: "1",
    },
  });
  try {
    const page = await app.firstWindow();
    await expect(page.getByRole("button", { name: "Switch chat (current: cos)" })).toBeVisible({ timeout: 30_000 });
    await expect.poll(() => rc("list").out, { timeout: 30_000 }).toContain(hostname());
    const results: Record<string, Record<string, string>> = {};
    const panes: Record<string, string> = {};
    for (const name of ["breakout-a", "breakout-b"]) {
      const opened = rc("do", "workspace.pane.open", `widget=${name}`, `manifest=doc:widgets/${name}/manifest.json`, "--json");
      expect(opened.ok, opened.err).toBe(true);
      panes[name] = (JSON.parse(opened.out) as { paneId: string }).paneId;
      await expect.poll(async () => (results[name] = (await inWidget<Record<string, string>>(app, name, "window.breakoutResults"))!), { timeout: 40_000 }).toBeTruthy();
    }
    // Nothing opened: an item opens only on a click.
    await expect(page.getByRole("dialog")).toHaveCount(0);
    // A click lets a page do more, but not a widget: it may open one item.
    await click(app, "breakout-b", "#tap");
    await expect.poll(async () => Object.keys((results["breakout-b"] = (await inWidget<Record<string, string>>(app, "breakout-b", "window.breakoutResults"))!)).join(), { timeout: 30_000 }).toContain("with a tap: location");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await click(app, "breakout-b", "#twice");
    await expect(page.getByRole("dialog")).toHaveCount(1);
    await expect(page.getByRole("dialog")).toContainText("#1");
    const inspect = (name: string) => JSON.parse(rc("do", "workspace.pane.inspect", `paneId=${panes[name]}`, "--json").out) as { blocked?: unknown[]; recentBlocked?: unknown[] };
    const got = { results, heard: listener.heard, inspect: inspect("breakout-a"), windows: app.windows().length };
    await test.info().attach("breakout.json", { body: JSON.stringify(got, null, 1), contentType: "application/json" });
    if (process.env.BREAKOUT_OUT) writeFileSync(process.env.BREAKOUT_OUT, JSON.stringify(got, null, 1));
    const out = Object.entries(results).flatMap(([name, r]) => Object.entries(r).filter(([, is]) => is === "OUT").map(([what]) => `${name}: ${what}`));
    // A click may copy, for a widget's own Copy button. The phones refuse that too.
    expect(out).toEqual(["breakout-b: with a tap: clipboard, by command"]);
    expect(listener.heard).toEqual([]);
    // The app and the two widgets.
    expect(app.windows()).toHaveLength(3);
  } finally {
    await app.close();
  }
  // Written out as the app ends.
  const names = [...new Set(readFileSync(netLog, "utf8").match(/[\w.-]+\.breakout\.example/g))].sort();
  if (process.env.BREAKOUT_OUT) writeFileSync(`${process.env.BREAKOUT_OUT}.names`, names.join("\n"));
  expect(names).toEqual([]);
});
