/**
 * Speech-to-text model choice in real Chromium, dark and light (store doc
 * harvis/docs/decisions/axe-stt-model-choice.md §3.1): Settings → Voice
 * with a download in progress (a native progress bar, tabular sizes, every
 * row inside the sheet), Settings → Speech-to-Text on a node that reported
 * two models, the voice menu's Model group, and the first-use picker. Each
 * screen is written to the test's output folder (the gallery).
 */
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

    // Settings → Speech-to-Text: a second node reported two models.
    await page.evaluate(() => {
      const api = (window as unknown as SttLab).lab.api;
      api.nodes = [
        { name: "mac", state: "active", connected: true },
        { name: "gpu-1", state: "active", connected: true },
      ];
      const mac = api.nodeStt.get("mac")!;
      api.nodeStt.set("gpu-1", { ...structuredClone(mac), configured: "whisper-small", active: "whisper-small", models: structuredClone(mac.models.slice(0, 2)).map((m) => ({ ...m, status: "installed" })) });
    });
    await dialog.getByRole("navigation", { name: "Settings sections" }).getByRole("button", { name: "Speech-to-Text" }).click();
    await dialog.getByRole("combobox", { name: "Node" }).click();
    await page.getByRole("option", { name: "gpu-1" }).click();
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
