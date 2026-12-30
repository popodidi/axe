/**
 * Speech-to-text model choice in real Chromium, dark and light (store doc
 * harvis/docs/decisions/axe-stt-model-choice.md §3.1): Settings → Voice
 * with a download in progress (a native progress bar, tabular sizes, every
 * row inside the sheet), Settings → Speech-to-Text on a node that reported
 * two models, the voice menu's Model group, and the first-use picker; then
 * Parakeet on a Mac that runs it: the offer, its download, the menu in English
 * and another language, and its credit. Each
 * screen is written to the test's output folder (the gallery).
 */
import { fileURLToPath } from "node:url";
import { expect, test, type Page } from "@playwright/test";

type Model = { id: string; status: string; downloaded?: number; total?: number; sizeBytes: number };
type SttLab = {
  lab: {
    api: {
      localModels: Model[];
      nodes: { name: string; state: string; connected: boolean }[];
      nodeStt: Map<string, { configured: string | null; active: string; default: string; models: Model[] }>;
      sttProgress(id: string, done: number): void;
      sttChanged(): void;
      parakeetMac(...installed: string[]): void;
      sttFinish(id: string): void;
      emit(event: unknown): void;
    };
  };
};

const inside = async (page: Page, sel: string, box: string) => {
  const [outer, rows] = await page.evaluate(
    ([sel, box]) => [document.querySelector(box)!.getBoundingClientRect().toJSON(), [...document.querySelectorAll(sel)].map((e) => e.getBoundingClientRect().toJSON())],
    [sel, box],
  );
  for (const r of rows as DOMRect[]) {
    expect(r.x).toBeGreaterThanOrEqual((outer as DOMRect).x - 0.5);
    expect(r.x + r.width).toBeLessThanOrEqual((outer as DOMRect).x + (outer as DOMRect).width + 0.5);
  }
  return (rows as DOMRect[]).length;
};

for (const scheme of ["dark", "light"] as const) {
  test(`speech models: Settings, node picker, voice menu, first use (${scheme})`, async ({ page }, info) => {
    await page.emulateMedia({ colorScheme: scheme });
    await page.goto("/");
    await expect(page.getByRole("button", { name: "Start voice input" })).toBeVisible();
    const shot = (name: string, target = page.getByRole("dialog", { name: "Settings" })) => target.screenshot({ path: info.outputPath(`${scheme}-stt-${name}.png`) });

    // Settings → Voice, Whisper Small downloading.
    await page.getByRole("button", { name: /^Profile: / }).click();
    await page.getByRole("menuitem", { name: "Settings" }).click();
    const dialog = page.getByRole("dialog", { name: "Settings" });
    await dialog.getByRole("navigation", { name: "Settings sections" }).getByRole("button", { name: "Voice" }).click();
    const list = dialog.getByRole("radiogroup", { name: "Speech model on this Mac" });
    await list.getByRole("button", { name: "Download Whisper Small" }).click();
    await page.evaluate(() => (window as unknown as SttLab).lab.api.sttProgress("whisper-small", 120_000_000));
    const bar = list.getByRole("progressbar", { name: "Downloading Whisper Small" });
    await expect(bar).toHaveAttribute("value", "62");
    // The bar fills: the value pseudo-element is wider than nothing, narrower than the track.
    expect((await bar.boundingBox())!.width).toBeGreaterThan(40);
    expect(await inside(page, '[role="radiogroup"] li', '[data-testid="settings"]')).toBe(3);
    // Sizes line up: tabular figures.
    expect(await list.locator("li").nth(2).evaluate((li) => getComputedStyle(li.children[1]).fontVariantNumeric)).toBe("tabular-nums");
    await shot("1-settings-voice");

    // Settings → Nodes → Speech-to-text: a second node reported two models.
    await page.evaluate(() => {
      const api = (window as unknown as SttLab).lab.api;
      api.nodes = [
        { name: "mac", state: "active", connected: true },
        { name: "gpu-1", state: "active", connected: true },
      ];
      const mac = api.nodeStt.get("mac")!;
      api.nodeStt.set("gpu-1", { ...structuredClone(mac), configured: "whisper-small", active: "whisper-small", models: structuredClone(mac.models.slice(0, 2)).map((m) => ({ ...m, status: "installed" })) });
      // As the server says it: Settings has read the nodes by now.
      api.emit({ type: "topics_changed", seq: 1, topics: ["node"] });
    });
    await dialog.getByRole("navigation", { name: "Settings sections" }).getByRole("button", { name: "Nodes" }).click();
    await dialog.locator('li[data-node="gpu-1"] [data-control=node-open]').click();
    await dialog.locator("[data-part=speech]").click();
    const gpu = dialog.getByRole("radiogroup", { name: "Speech model on gpu-1" });
    await expect(gpu.getByRole("radio")).toHaveCount(2);
    await expect(gpu.getByRole("radio", { checked: true })).toHaveValue("whisper-small");
    await shot("2-settings-node");
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);

    // The voice menu: installed models, then Manage models….
    const card = page.locator('[data-testid="hud-card"]');
    await page.getByRole("button", { name: "Voice input options" }).click();
    const menu = page.getByRole("menu");
    await expect(menu.getByRole("menuitemradio", { name: "SenseVoice Small" })).toHaveAttribute("aria-checked", "true");
    await expect(menu.getByRole("menuitem", { name: "Manage models…" })).toBeVisible();
    const m = (await menu.boundingBox())!;
    expect(m.y).toBeGreaterThanOrEqual(0);
    await shot("3-voice-menu", card);
    await page.keyboard.press("Escape");

    // The first use: nothing on this Mac yet.
    await page.evaluate(() => {
      const api = (window as unknown as SttLab).lab.api;
      for (const m of api.localModels) {
        m.status = "not_installed";
        delete m.downloaded;
      }
      api.sttChanged();
    });
    await page.getByRole("button", { name: "Start voice input" }).click();
    const picker = page.getByRole("dialog", { name: "Choose a speech model" });
    await expect(picker).toBeVisible();
    await shot("4-first-use", card);
    await picker.getByRole("button", { name: "Download & use" }).click();
    await page.evaluate(() => (window as unknown as SttLab).lab.api.sttProgress("sensevoice-small", 60_000_000));
    await expect(picker.getByRole("progressbar")).toHaveAttribute("value", "33");
    await shot("5-first-use-downloading", card);
    const p = (await picker.boundingBox())!;
    const c = (await card.boundingBox())!;
    expect(p.x).toBeGreaterThanOrEqual(c.x);
    expect(p.x + p.width).toBeLessThanOrEqual(c.x + c.width + 0.5);
  });
}

for (const scheme of ["dark", "light"] as const) {
  test(`Parakeet: the offer, Settings and the languages (${scheme})`, async ({ page }, info) => {
    await page.emulateMedia({ colorScheme: scheme });
    await page.goto("/");
    const card = page.locator('[data-testid="hud-card"]');
    const shot = (name: string, target = card) => target.screenshot({ path: info.outputPath(`${scheme}-parakeet-${name}.png`) });
    await expect(page.getByRole("button", { name: "Start voice input" })).toBeVisible();
    const id = "parakeet-tdt-0.6b-v2";
    await page.evaluate(() => {
      const { api } = (window as unknown as SttLab).lab;
      api.parakeetMac("sensevoice-small");
      api.sttChanged();
    });
    await page.getByRole("button", { name: "Start voice input" }).click();
    const offer = page.getByRole("dialog", { name: "Use Parakeet v2 for English?" });
    await expect(offer).toBeVisible();
    expect(await inside(page, '[data-testid="stt-offer"] button', '[data-testid="stt-offer"]')).toBe(2);
    await shot("1-offer");
    await offer.getByRole("button", { name: /^Download/ }).click();
    await expect(page.getByText(/^Downloading Parakeet v2/)).toBeVisible();

    await page.getByRole("button", { name: /^Profile: / }).click();
    await page.getByRole("menuitem", { name: "Settings" }).click();
    const dialog = page.getByRole("dialog", { name: "Settings" });
    await dialog.getByRole("navigation", { name: "Settings sections" }).getByRole("button", { name: "Voice" }).click();
    await page.evaluate((id) => (window as unknown as SttLab).lab.api.sttProgress(id, 200_000_000), id);
    await expect(dialog.getByRole("progressbar", { name: "Downloading Parakeet v2" })).toHaveAttribute("value", "43");
    expect(await inside(page, '[role="radiogroup"] li', '[data-testid="settings"]')).toBe(4);
    await shot("2-settings-downloading", dialog);
    await page.evaluate((id) => (window as unknown as SttLab).lab.api.sttFinish(id), id);
    await expect(dialog.getByText("Parakeet v2 understands English only")).toBeVisible();
    await dialog.getByRole("link", { name: "CC BY 4.0" }).scrollIntoViewIfNeeded();
    await shot("3-settings-in-use", dialog);
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);

    const menu = page.getByRole("menu");
    await page.getByRole("button", { name: "Voice input options" }).click();
    await expect(menu.getByRole("menuitemradio", { name: "Parakeet v2" })).toHaveAttribute("aria-checked", "true");
    await expect(menu.getByRole("menuitemradio", { name: "English" })).toHaveAttribute("aria-checked", "true");
    await shot("4-menu-english");
    await menu.getByRole("menuitemradio", { name: "日本語" }).click();
    await page.getByRole("button", { name: "Voice input options" }).click();
    await expect(menu.getByRole("menuitemradio", { name: "SenseVoice Small" })).toHaveAttribute("aria-checked", "true");
    await shot("5-menu-japanese");
  });
}

test("a recording becomes the 16 kHz mono audio Parakeet takes", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("button", { name: "Start voice input" })).toBeVisible();
  // Needs a click: Chromium starts no sound without one.
  await page.getByRole("button", { name: "Voice input options" }).click();
  const heard = await page.evaluate(async (src) => {
    const { microphone, VOICE_MIME } = await import(/* @vite-ignore */ src);
    const ctx = new AudioContext();
    const tone = new OscillatorNode(ctx, { frequency: 440 });
    const out = ctx.createMediaStreamDestination();
    tone.connect(out);
    tone.start();
    const rec = new MediaRecorder(out.stream, { mimeType: VOICE_MIME });
    const chunks: Blob[] = [];
    rec.ondataavailable = (e) => chunks.push(e.data);
    const done = new Promise((r) => (rec.onstop = r));
    rec.start();
    await new Promise((r) => setTimeout(r, 1500));
    rec.stop();
    await done;
    const pcm: Uint8Array = await microphone.pcm(new Uint8Array(await new Blob(chunks).arrayBuffer()));
    const v = new Int16Array(pcm.buffer);
    // The middle: past the encoder's start.
    const mid = v.slice(v.length / 4, (v.length * 3) / 4);
    let rises = 0;
    for (let i = 1; i < mid.length; i++) if (mid[i - 1] < 0 && mid[i] >= 0) rises++;
    return { seconds: v.length / 16_000, hz: (rises * 16_000) / mid.length, peak: mid.reduce((a, b) => Math.max(a, Math.abs(b)), 0) };
  }, "/@fs" + fileURLToPath(new URL("../src/renderer/recorder.ts", import.meta.url)));
  expect(heard.seconds).toBeGreaterThan(0.8);
  expect(heard.hz).toBeGreaterThan(420);
  expect(heard.hz).toBeLessThan(460);
  expect(heard.peak).toBeGreaterThan(10_000);
});
