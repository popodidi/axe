/**
 * A screenshot the owner allows in the permission dialog, end to end: it works
 * at once, though the dialog was over the pane a moment before, and shows what
 * the pane shows, never the dialog. Animations are on.
 */
import { expect, test } from "@playwright/test";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { RcApp } from "./rc-app";

const ROUNDS = 10;
/** The page's one color, as a bitmap holds it (BGRA). */
const TEAL = [0x88, 0x99, 0x11];

const rc = new RcApp();
const { bot } = rc;
let site: Server;

/** Asks for a picture of `target`; the owner allows this one in the dialog. */
async function allowed(target: string) {
  const asked = rc.start("do", "workspace.screenshot", `target=${target}`, "format=png", "scale=1", "--json");
  await rc.page.getByTestId("rc-consent-once").click({ timeout: 10_000 });
  return asked.done;
}

/** A blob's picture, or what the window's page shows now. */
const bitmap = (png: Buffer | null) =>
  rc.app.evaluate(
    async ({ BrowserWindow, nativeImage }, b64) => {
      const image = b64 ? nativeImage.createFromBuffer(Buffer.from(b64, "base64")) : await BrowserWindow.getAllWindows()[0].webContents.capturePage();
      return { ...image.getSize(), b64: image.toBitmap().toString("base64") };
    },
    png && png.toString("base64"),
  );
type Bitmap = Awaited<ReturnType<typeof bitmap>>;
type Box = { x: number; y: number; width: number; height: number };

/** The share of `box` in which a picture has the color `want` gives for that place. */
function share({ b64, width }: Bitmap, box: Box, want: (x: number, y: number) => ArrayLike<number>) {
  const px = Buffer.from(b64, "base64");
  let same = 0;
  for (let y = 0; y < box.height; y++)
    for (let x = 0; x < box.width; x++) {
      const at = ((box.y + y) * width + box.x + x) * 4;
      const w = want(x, y);
      if ([0, 1, 2].every((c) => Math.abs(px[at + c] - w[c]) <= 3)) same++;
    }
  return same / (box.width * box.height);
}

const paneBox = (id: string) =>
  rc.page.getByTestId(`canvas-pane-${id}`).evaluate((el) => {
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) };
  });
let pane = "";
const open = async (...args: string[]) => {
  pane = (await bot("do", "workspace.pane.open", ...args, "--json")).match(/pane_\d+/)![0];
};

/** Opens a pane; its place and what it shows. */
async function shownPane() {
  await open("widget=axe.goals");
  await expect(rc.page.getByTestId(`canvas-pane-${pane}`)).toBeVisible();
  const box = await paneBox(pane);
  await rc.page.waitForTimeout(1500); // the change's flash
  const now = await bitmap(null);
  const px = Buffer.from(now.b64, "base64");
  return { box, shows: (x: number, y: number) => px.subarray(((box.y + y) * now.width + box.x + x) * 4) };
}

/** Allows `ROUNDS` pictures; each has to come at once and to pass `check`. */
async function allRounds(target: string, check: (picture: Bitmap) => Promise<number>) {
  const failed: string[] = [];
  for (let i = 0; i < ROUNDS; i++) {
    const r = await allowed(target);
    if (!r.ok) {
      failed.push(`${i}: ${r.err.trim()}`);
      continue;
    }
    const right = await check(await bitmap(Buffer.from(await rc.rig.apiBlob(/[0-9a-f]{64}/.exec(r.out)![0]))));
    if (right < 0.98) failed.push(`${i}: ${Math.round(right * 100)}% of the picture is right`);
  }
  expect(failed, `${failed.length} of ${ROUNDS} failed`).toEqual([]);
}

test.beforeAll(async () => {
  site = createServer((_req, r) => r.writeHead(200, { "content-type": "text/html" }).end('<!doctype html><title>Teal</title><body style="background:#119988">'));
  await new Promise<void>((done) => site.listen(0, "127.0.0.1", done));
  await rc.launch("Can you show me my window?");
  expect(await rc.page.evaluate(() => matchMedia("(prefers-reduced-motion: reduce)").matches)).toBe(false);
});
test.afterEach(() => bot("do", "workspace.pane.close", `paneId=${pane}`));
test.afterAll(async () => {
  await rc.close();
  site.close();
});

test("a pane, right after the owner allows it", async () => {
  const { box, shows } = await shownPane();
  await allRounds(`pane:${pane}`, async (p) => share(p, { ...box, x: 0, y: 0 }, shows));
});

test("the whole window, without the dialog", async () => {
  const { box, shows } = await shownPane();
  await allRounds("app", async (p) => share(p, box, shows));
});

test("a covered pane is refused, also after the owner allows it", async () => {
  await open("widget=axe.goals");
  await bot("do", "search.open");
  await expect(rc.page.getByTestId("cmdk-panel")).toBeVisible();
  const r = await allowed(`pane:${pane}`);
  expect(r.ok).toBe(false);
  expect(r.err).toContain("rc_occluded");
  await expect(rc.page.getByTestId("cmdk-panel")).toBeVisible();
  await bot("do", "ui.back");
});

test("a web page, which the window hides under a dialog", async () => {
  await open("widget=axe.browser", `bindings=${JSON.stringify({ url: `http://127.0.0.1:${(site.address() as AddressInfo).port}/` })}`);
  await expect.poll(async () => (await rc.find("title", "Teal"))?.native, { timeout: 15_000 }).toBe(true);
  // Below its toolbar and inside its round corners.
  const area = await paneBox(pane);
  await allRounds(`pane:${pane}`, async (p) => share(p, { x: 20, y: 120, width: area.width - 40, height: area.height - 140 }, () => TEAL));
});
