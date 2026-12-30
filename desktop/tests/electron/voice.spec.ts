/**
 * Voice input end to end (task 3671): the sandboxed renderer hands a
 * recording to Main over `window.axe.transcribe`, Main runs the bundled
 * `axe transcribe` (here the built axe, as `AXE_DESKTOP_BUNDLED_AXE`) and
 * the text comes back, while nothing reaches the server: the chat has no
 * new message. The audio is a public FLEURS clip from the repo's fixtures.
 *
 * `axe transcribe` never downloads: the test installs SenseVoice-Small first
 * through `window.axe.installLocalStt` (~180 MB on the first run) into
 * `$XDG_CACHE_HOME/axe/stt` (default `~/.cache/axe/stt`): pass the real one
 * to reuse it. Needs a display: under `xvfb-run -a` on headless Linux.
 */
import { _electron as electron, expect, test } from "@playwright/test";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { axeBinary, LocalAxe } from "./axe-server";

const axe = new LocalAxe();
let chat: { id: number };
const clip = readFileSync(resolve(import.meta.dirname, "../../../crates/axe/tests/fixtures/voice/en-fleurs.ogg"));

test.beforeAll(async () => {
  await axe.start();
  axe.cli("bot", "add", "cos");
  chat = await axe.api<{ id: number }>("POST", "/api/chats/pair", { with: "cos" });
});
test.afterAll(() => axe.stop());

test("a recording is transcribed on this machine and nothing is sent", async () => {
  test.setTimeout(15 * 60_000);
  const app = await electron.launch({
    args: [resolve(import.meta.dirname, "../.."), ...(process.platform === "linux" ? ["--no-sandbox"] : [])],
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: join(axe.dir, "desktop-home"),
      XDG_CACHE_HOME: process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache"),
      DISPLAY: process.env.DISPLAY ?? "",
      XAUTHORITY: process.env.XAUTHORITY ?? "",
      AXE_SERVER: axe.url,
      AXE_TOKEN_FILE: join(axe.dir, "no-token"),
      AXE_DESKTOP_USER_DATA: mkdtempSync(join(tmpdir(), "axe-desktop-voice-")),
      AXE_DESKTOP_BUNDLED_AXE: axeBinary(),
    },
  });
  const page = await app.firstWindow();
  await expect(page.getByRole("button", { name: "Start voice input" })).toBeVisible({ timeout: 30_000 });
  type Api = {
    axe: {
      transcribe(a: unknown): Promise<{ ok: boolean; value?: { text: string; lang?: string }; status?: number }>;
      getLocalStt(): Promise<{ ok: boolean; value?: { voiceModel: string; models: { id: string; status: string }[] } }>;
      installLocalStt(m: string): Promise<{ ok: boolean }>;
    };
  };
  const status = () =>
    page.evaluate(async () => {
      const r = await (window as unknown as Api).axe.getLocalStt();
      return r.value?.models.find((m) => m.id === r.value?.voiceModel)?.status;
    });
  if ((await status()) !== "installed") {
    expect(await page.evaluate(() => (window as unknown as Api).axe.installLocalStt("sensevoice-small"))).toMatchObject({ ok: true });
    await expect.poll(status, { timeout: 10 * 60_000, intervals: [1000] }).toBe("installed");
  }
  const heard = await page.evaluate(
    (bytes) => (window as unknown as Api).axe.transcribe({ bytes: new Uint8Array(bytes), mime: "audio/ogg;codecs=opus", language: "auto" }),
    [...clip],
  );
  expect(heard.ok).toBe(true);
  expect(heard.value?.text).toMatch(/satellite/i);
  expect(heard.value?.lang).toBe("en");
  // The validator stands in front of the engine.
  const refused = await page.evaluate(() => (window as unknown as Api).axe.transcribe({ bytes: new Uint8Array([1]), mime: "text/plain", language: "auto" }));
  expect(refused).toMatchObject({ ok: false, status: 400 });
  // Nothing was posted.
  const { messages } = await axe.api<{ messages: { sender: string }[] }>("GET", `/api/chats/${chat.id}/messages`);
  expect(messages.filter((m) => m.sender === "owner")).toEqual([]);
  await app.close();
});

test("the composer records from a (fake) microphone, transcribes, and sends only on Enter", async () => {
  test.setTimeout(15 * 60_000);
  // Chromium's fake capture device: a beeping tone, allowed without a prompt.
  const app = await electron.launch({
    args: [
      resolve(import.meta.dirname, "../.."),
      "--use-fake-device-for-media-stream",
      "--use-fake-ui-for-media-stream",
      ...(process.platform === "linux" ? ["--no-sandbox"] : []),
    ],
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: join(axe.dir, "desktop-home"),
      XDG_CACHE_HOME: process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache"),
      DISPLAY: process.env.DISPLAY ?? "",
      XAUTHORITY: process.env.XAUTHORITY ?? "",
      AXE_SERVER: axe.url,
      AXE_TOKEN_FILE: join(axe.dir, "no-token"),
      AXE_DESKTOP_USER_DATA: mkdtempSync(join(tmpdir(), "axe-desktop-voice-")),
      AXE_DESKTOP_BUNDLED_AXE: axeBinary(),
    },
  });
  const page = await app.firstWindow();
  const composer = page.getByLabel("Message", { exact: true });
  await composer.fill("Beep test:");
  await page.getByRole("button", { name: "Start voice input" }).click();
  const strip = page.getByTestId("voice-strip");
  await expect(strip).toHaveAttribute("data-voice", "recording", { timeout: 15_000 });
  await expect(strip.getByRole("status")).toHaveText("Listening…");
  await page.waitForTimeout(2_000);
  await strip.getByRole("button", { name: "Stop and edit" }).click();
  // The tone is not speech: the WebM decodes and the engine runs, but adds
  // no words (or a few); either way the field keeps the draft and nothing
  // is sent.
  await expect(strip).toHaveCount(0, { timeout: 120_000 });
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect(composer).toHaveText(/^Beep test:/);
  let { messages } = await axe.api<{ messages: { sender: string; text: string }[] }>("GET", `/api/chats/${chat.id}/messages`);
  expect(messages.filter((m) => m.sender === "owner")).toEqual([]);
  const draft = (await composer.textContent()) ?? "";
  await composer.press("Enter");
  await expect
    .poll(async () => (await axe.api<{ messages: { sender: string; text: string }[] }>("GET", `/api/chats/${chat.id}/messages`)).messages.filter((m) => m.sender === "owner").map((m) => m.text))
    .toEqual([draft]);
  ({ messages } = await axe.api<{ messages: { sender: string; text: string }[] }>("GET", `/api/chats/${chat.id}/messages`));
  expect(messages.filter((m) => m.sender === "owner").length).toBe(1);
  await app.close();
});

test("live text: the microphone's audio reaches the helper while it is recorded", async () => {
  // Stand-ins for the two programs beside the app's axe: one lists Parakeet as
  // installed, the other says how much audio it heard so far.
  const bin = mkdtempSync(join(tmpdir(), "axe-desktop-bin-"));
  const program = (name: string, js: string) => {
    writeFileSync(join(bin, name), `#!${process.execPath}\n${js}`);
    chmodSync(join(bin, name), 0o755);
    return join(bin, name);
  };
  const id = "parakeet-tdt-0.6b-v2";
  const model = { id, label: "Parakeet v2", blurb: "", size_bytes: 1, languages: ["en"], status: "installed", dir: bin };
  const stand = program("axe", `console.log(${JSON.stringify(JSON.stringify({ configured: null, active: id, default: id, voice_default: id, models: [model] }))});`);
  program(
    "axe-parakeet",
    `let bytes = 0;
const say = (e) => console.log(JSON.stringify(e));
say({ event: "ready", ms: 1 });
require("node:readline").createInterface({ input: process.stdin }).on("line", (l) => {
  const { op, id, pcm } = JSON.parse(l);
  if (op === "start") bytes = 0;
  if (op === "audio") { bytes += Buffer.from(pcm, "base64").length; say({ event: "partial", id, fixed: "", text: "heard " + Math.floor(bytes / 32000) }); }
  if (op === "end") say({ event: "final", id, text: "heard " + (bytes / 32000).toFixed(1) + " seconds", whole: true });
}).on("close", () => process.exit(0));
`,
  );
  const app = await electron.launch({
    args: [resolve(import.meta.dirname, "../.."), "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", ...(process.platform === "linux" ? ["--no-sandbox"] : [])],
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: join(axe.dir, "desktop-home"),
      DISPLAY: process.env.DISPLAY ?? "",
      XAUTHORITY: process.env.XAUTHORITY ?? "",
      AXE_SERVER: axe.url,
      AXE_TOKEN_FILE: join(axe.dir, "no-token"),
      AXE_DESKTOP_USER_DATA: mkdtempSync(join(tmpdir(), "axe-desktop-voice-")),
      AXE_DESKTOP_BUNDLED_AXE: stand,
    },
  });
  const page = await app.firstWindow();
  const composer = page.getByLabel("Message", { exact: true });
  await page.getByRole("button", { name: "Start voice input" }).click({ timeout: 30_000 });
  const live = composer.locator("[data-live-text]");
  await expect(live).toHaveText(/heard 1/, { timeout: 15_000 });
  await expect(live).toHaveText(/heard 2/);
  await page.getByRole("button", { name: "Stop and edit" }).click();
  await expect(composer).toHaveText(/^heard [2-5]\.\d seconds$/);

  // Closing the window stops the microphone, also when the app stays.
  await composer.fill("");
  await page.getByRole("button", { name: "Start voice input" }).click();
  await expect(live).toHaveText(/heard 1/, { timeout: 15_000 });
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send("axe:window-closed"));
  await expect(page.getByTestId("voice-strip")).toHaveCount(0);
  await expect(composer).toHaveText("");
  await app.close();
});
