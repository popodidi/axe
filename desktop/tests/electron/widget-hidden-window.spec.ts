/**
 * Electron check of a store widget mounted while the window is hidden: it gets
 * no data, `workspace.pane.inspect` says so (`dataPaused`), and it gets ready
 * once the window shows, without a reload. Then `workspace.pane.configure`
 * with only a `version` mounts that version's bundle, or refuses.
 *
 * Synthetic local fixtures only. On headless Linux run under `xvfb-run -a`.
 */
import { _electron as electron, expect, test } from "@playwright/test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { axeBinary, LocalAxe } from "./axe-server";
import { sandboxEval } from "./sandbox";

const axe = new LocalAxe();
const MANIFEST_PATH = "widgets/first-data/manifest.json";
const MANIFEST_REF = `doc:${MANIFEST_PATH}`;

function rc(...args: string[]) {
  const r = spawnSync(axeBinary(), ["rc", ...args], {
    env: { HOME: join(axe.dir, "home"), PATH: "/usr/bin:/bin", AXE_SERVER: axe.url, AXE_RETRY_SECS: "0" },
    encoding: "utf8",
  });
  return { ok: r.status === 0, out: r.stdout, err: r.stderr };
}

/** A widget that is ready on its first data. */
const bundle = (version: string) => `
export default function mount(root, host) {
  window.mountedAt = performance.now();
  root.innerHTML = '<div id="v">${version}</div>';
  host.hub.subscribe({ kind: "stats.cost", since: "7d" }, (snap) => {
    if (snap.status === "ready") host.setReadiness("ready");
  });
}
`;

/** Publishes `version` and returns its bundle's ref. */
async function publish(version: string): Promise<string> {
  const res = await fetch(`${axe.url}/api/blobs`, { method: "POST", headers: { "content-type": "text/javascript" }, body: Buffer.from(bundle(version), "utf8") });
  expect(res.ok).toBe(true);
  const ref = `blob:${((await res.json()) as { sha256: string }).sha256}`;
  const f = join(axe.dir, "manifest.json");
  const none = { type: "object", additionalProperties: false, properties: {} };
  writeFileSync(
    f,
    JSON.stringify({
      schemaVersion: "canvas.widget.v1",
      id: "first-data",
      version,
      source: "store",
      title: "First Data",
      entry: { kind: "blob", ref },
      sizing: { minWidth: 320, minHeight: 220 },
      requestedCapabilities: [{ view: "stats.cost", access: "read" }],
      configSchema: none,
      bindingsSchema: none,
      defaults: {},
    }),
  );
  axe.cli("doc", "set", MANIFEST_PATH, f, "-m", "publish");
  return ref;
}

test.beforeAll(async () => {
  await axe.start();
  axe.cli("bot", "add", "cos");
  await axe.api("POST", "/api/chats/pair", { with: "cos" });
});

test.afterAll(() => axe.stop());

test("a widget mounted in a hidden window says its data is paused, and version= moves the bundle too", async () => {
  const first = await publish("1.0.0");
  const app = await electron.launch({
    args: [resolve(import.meta.dirname, "../.."), ...(process.platform === "linux" ? ["--no-sandbox"] : [])],
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: join(axe.dir, "desktop-home"),
      DISPLAY: process.env.DISPLAY ?? "",
      XAUTHORITY: process.env.XAUTHORITY ?? "",
      AXE_SERVER: axe.url,
      AXE_TOKEN_FILE: join(axe.dir, "no-token"),
      AXE_DESKTOP_USER_DATA: mkdtempSync(join(tmpdir(), "axe-hidden-widget-")),
      AXE_DESKTOP_TEST_HOOKS: "1",
    },
  });
  try {
    const page = await app.firstWindow();
    await expect(page.getByRole("button", { name: "Switch chat (current: cos)" })).toBeVisible({ timeout: 30_000 });
    await expect.poll(() => rc("list").out, { timeout: 30_000 }).toContain(hostname());
    const window = (how: "hide" | "show") => app.evaluate(({ BrowserWindow }, h) => BrowserWindow.getAllWindows()[0][h](), how);

    await window("hide");
    const opened = rc("do", "workspace.pane.open", "widget=first-data", `manifest=${MANIFEST_REF}`, "--json");
    expect(opened.ok, opened.err).toBe(true);
    const { paneId } = JSON.parse(opened.out) as { paneId: string };
    const inspect = () => JSON.parse(rc("do", "workspace.pane.inspect", `paneId=${paneId}`, "--json").out) as Record<string, unknown>;
    const bundleShown = () => sandboxEval<string>(app, `document.getElementById("v")?.textContent ?? ""`);
    await expect.poll(bundleShown, { timeout: 15_000 }).toBe("1.0.0");
    await page.waitForTimeout(1500);
    expect(inspect()).toMatchObject({ status: "loading", error: null, dataPaused: "window_hidden" });
    const mountedAt = await sandboxEval<number>(app, "window.mountedAt");

    await window("show");
    await expect.poll(() => inspect().status, { timeout: 15_000 }).toBe("ready");
    expect(inspect()).toMatchObject({ dataPaused: null, entryRef: first });
    expect(await sandboxEval<number>(app, "window.mountedAt")).toBe(mountedAt);

    const second = await publish("1.1.0");
    const refused = rc("do", "workspace.pane.configure", `paneId=${paneId}`, "version=1.2.0");
    expect(refused.ok).toBe(false);
    expect(refused.err).toContain("the store has first-data 1.1.0, not 1.2.0");
    expect(inspect()).toMatchObject({ version: "1.0.0", entryRef: first });

    const moved = rc("do", "workspace.pane.configure", `paneId=${paneId}`, "version=1.1.0", "--json");
    expect(moved.ok, moved.err).toBe(true);
    expect(JSON.parse(moved.out)).toMatchObject({ version: "1.1.0", entryRef: second, applied: "remount" });
    await expect.poll(bundleShown, { timeout: 15_000 }).toBe("1.1.0");
    await expect.poll(() => inspect().status, { timeout: 15_000 }).toBe("ready");
    expect(inspect()).toMatchObject({ version: "1.1.0", entryRef: second, dataPaused: null });
  } finally {
    await app.close();
  }
});
