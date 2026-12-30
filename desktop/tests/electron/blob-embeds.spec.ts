/**
 * Stored files embedded in a doc and a task (`![name](blob:<sha256>)`) in the
 * real app, through Main's `axe-blob:` protocol and the renderer's CSP: a video
 * and an audio file play and seek, pictures show, any other file opens its
 * preview, and a missing one says so.
 *
 * Synthetic local fixtures only. Headless Linux: `xvfb-run -a`.
 */
import { _electron as electron, expect, test, type ElectronApplication, type Locator, type Page } from "@playwright/test";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { LocalAxe } from "./axe-server";
import { dismissOffer } from "./dismiss-offer";
import { gallery, galleryArgs } from "./gallery";

const axe = new LocalAxe();
let app: ElectronApplication;
let page: Page;

const file = (name: string, data: Buffer | string) => (writeFileSync(join(axe.dir, name), data), join(axe.dir, name));
const fixture = (name: string) => file(name, readFileSync(join(import.meta.dirname, "fixtures", name)));
const stored = (path: string, ...type: string[]) => axe.cli("blob", "add", path, ...type).trim().split(/\s/)[0]!;

/** Four seconds of a quiet tone. */
function tone(): Buffer {
  const rate = 8000;
  const wav = Buffer.alloc(44 + rate * 4 * 2);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(rate, 24);
  wav.writeUInt32LE(rate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(wav.length - 44, 40);
  for (let i = 0; i < rate * 4; i++) wav.writeInt16LE(Math.round(2000 * Math.sin((i * 2 * Math.PI * 440) / rate)), 44 + i * 2);
  return wav;
}
const PICTURE = `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="80"><rect width="320" height="80" rx="8" fill="#38bdf8"/></svg>`;

test.beforeAll(async () => {
  await axe.start();
  axe.cli("bot", "add", "cos");
  const clip = stored(fixture("clip.mp4"));
  const body = [
    "# Launch media",
    `![Launch clip](blob:${clip})`,
    `![Voice over](blob:${stored(file("voice.wav", tone()), "--type", "audio/wav")})`,
    `![Banner](blob:${stored(file("banner.svg", PICTURE))})`,
    `![Spinner](blob:${stored(fixture("anim.webp"))})`,
    `![rows.csv](blob:${stored(file("rows.csv", "day,visits\n1,20\n"))})`,
    `![Old cut](blob:${"5".repeat(64)})`,
  ].join("\n\n");
  axe.cli("doc", "set", "plans/media.md", file("media.md", body));
  axe.cli("task", "add", "--title", "Cut the launch clip", "--detail-file", file("spec.md", `## Outcome\n\n![Launch clip](blob:${clip})\n`), "--owner", "bot:cos");
  const chat = await axe.api<{ id: number }>("POST", "/api/chats/pair", { with: "cos" });
  await axe.api("POST", `/api/chats/${chat.id}/messages`, { text: `See [the media](doc:plans/media.md), [the task](task:1) and [the clip](blob:${clip}).`, client: "test" });
  app = await electron.launch({
    args: [resolve(import.meta.dirname, "../.."), ...(process.platform === "linux" ? ["--no-sandbox"] : []), ...galleryArgs],
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: join(axe.dir, "desktop-home"),
      DISPLAY: process.env.DISPLAY ?? "",
      XAUTHORITY: process.env.XAUTHORITY ?? "",
      AXE_SERVER: axe.url,
      AXE_TOKEN_FILE: join(axe.dir, "no-token"),
      AXE_DESKTOP_USER_DATA: join(axe.dir, "user-data"),
      AXE_DESKTOP_TEST_HOOKS: "1",
    },
  });
  page = await app.firstWindow();
  page.setDefaultTimeout(10_000);
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setBounds({ x: 0, y: 0, width: 1440, height: 1000 }));
  await dismissOffer(app);
});

test.afterAll(async () => {
  await app?.close();
  axe.stop();
});

const preview = () => page.getByTestId("preview-modal");
const open = async (name: string) => {
  await page.getByRole("link", { name }).click();
  await expect(preview()).toBeVisible();
};
const close = async () => {
  await page.getByTestId("preview-close").click();
  await expect(preview()).toHaveCount(0);
};
const at = (media: Locator) => media.evaluate((m: HTMLMediaElement) => m.currentTime);
/** Waits for its length, checks that nothing plays by itself, then plays it and seeks. */
async function plays(media: Locator, seconds: number, to: number) {
  await expect.poll(() => media.evaluate((m: HTMLMediaElement) => Math.round(m.duration)), { timeout: 15_000 }).toBe(seconds);
  expect(await media.evaluate((m: HTMLMediaElement) => [m.paused, m.controls, m.autoplay])).toEqual([true, true, false]);
  await media.evaluate((m: HTMLMediaElement) => ((m.muted = true), m.play()));
  await expect.poll(() => at(media)).toBeGreaterThan(0.2);
  await media.evaluate(
    (m: HTMLMediaElement, t) =>
      new Promise((ok) => {
        m.addEventListener("seeked", ok, { once: true });
        m.currentTime = t;
      }),
    to,
  );
  expect(await at(media)).toBeGreaterThanOrEqual(to);
  await expect.poll(() => at(media)).toBeGreaterThan(to + 0.2);
}
/** Pictures of a video that still plays, slowed down to last through both themes. */
async function pictures(name: string) {
  const video = preview().locator("video");
  await video.evaluate((v: HTMLVideoElement) => (v.playbackRate = 0.1));
  await video.scrollIntoViewIfNeeded();
  await video.hover();
  await gallery(app, page, name);
  expect(await video.evaluate((v: HTMLVideoElement) => v.paused)).toBe(false);
}

test("a doc's embeds show by their stored type, and its video and audio play and seek", async () => {
  await open("the media");
  const video = preview().locator("video");
  await plays(video, 8, 5);
  expect(await video.evaluate((v: HTMLVideoElement) => [v.videoWidth, v.videoHeight])).toEqual([640, 360]);
  await pictures("doc-video-after-seek");
  await plays(preview().locator("audio"), 4, 2);
  for (const [name, width] of [["Banner", 320], ["Spinner", 96]] as const)
    await expect.poll(() => preview().getByAltText(name).evaluate((i: HTMLImageElement) => i.naturalWidth)).toBe(width);
  await expect(preview().getByRole("img", { name: "Old cut" })).toHaveText("Old cutFile not found");
  await preview().getByRole("img", { name: "Old cut" }).scrollIntoViewIfNeeded();
  await gallery(app, page, "doc-other-embeds");
  const row = preview().getByRole("button", { name: "Open file rows.csv" });
  await expect(row).toContainText("text/csv · 16 B");
  await row.click();
  await expect(preview()).toContainText("day,visits");
  await close();
});

test("a task's video plays", async () => {
  await open("the task");
  await plays(preview().locator("video"), 8, 5);
  await pictures("task-video");
  await close();
});

test("the preview of a video plays it", async () => {
  await open("the clip");
  await plays(preview().locator("video"), 8, 5);
  await pictures("preview-video");
  await close();
});
