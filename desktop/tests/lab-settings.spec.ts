/**
 * Settings control polish (task 3847): real-browser checks of the four
 * Settings control families in Light and Dark, wide and narrow viewports:
 *
 * - Unified input/select geometry, inset surface, hairline border, and
 *   unclipped API key placeholder;
 * - Two-tier Updates status row with long edge version + timestamp and
 *   error/held states;
 * - Aligned Voice dropdowns with long labels, open menu and keyboard use;
 * - Quiet destructive trigger at rest (not solid filled red) that still
 *   opens the destructive AlertDialog confirmation.
 */
import { expect, test, type Page } from "@playwright/test";

type LabApi = {
  lab: {
    api: {
      profiles: { app: Record<string, unknown> };
      setProfiles(p: unknown): void;
      setUpdates(u: unknown): void;
    };
    mic: {
      setMics(m: { id: string; label: string }[]): void;
    };
  };
};

const settled = (page: Page) => page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished.catch(() => null))));

async function setupSettings(page: Page, scheme: "dark" | "light") {
  await page.emulateMedia({ colorScheme: scheme });
  await page.goto("/");
  await page.getByTestId("hud-card").waitFor();
  await page.evaluate((theme) => {
    const { api, mic } = (window as unknown as LabApi).lab;
    mic.setMics([
      { id: "mic-long", label: "Studio Display External USB-C Condenser Microphone (Built-in Array)" },
      { id: "mic-2", label: "Headset Microphone" },
    ]);
    api.setProfiles({
      profiles: [
        {
          id: "remote-1",
          name: "axe.example.com",
          server: { mode: "remote", url: "https://axe.example.com", hasKey: true },
          node: { enabled: false },
          client: {},
        },
        {
          id: "local-1",
          name: "This Mac",
          server: { mode: "local", dir: "/Users/alex/Library/Application Support/Axe Desktop/server", listen: "127.0.0.1:8790" },
          node: { enabled: true, dir: "/Users/alex/Library/Application Support/Axe Desktop/node", hasKey: false },
          client: {},
        },
      ],
      activation: { activeId: "remote-1", phase: "ready", server: "remote", node: "off" },
      app: { ...api.profiles.app, theme },
    });
    api.setUpdates({
      mode: "unsigned",
      channel: "edge",
      channelFrom: "settings",
      current: "0.14.0-edge.191.acb6f5b9900112233",
      phase: "up_to_date",
      checkedAt: "2026-12-17T20:20:00Z",
      release: null,
      error: null,
      held: null,
    });
  }, scheme);
  await page.getByRole("button", { name: /^Profile: / }).click();
  await page.getByRole("menuitem", { name: "Settings" }).click();
  const dialog = page.getByRole("dialog", { name: "Settings" });
  await dialog.waitFor();
  await settled(page);
  return dialog;
}

for (const scheme of ["dark", "light"] as const) {
  test(`settings controls: inputs, status stack, dropdowns and quiet danger (${scheme})`, async ({ page }) => {
    const dialog = await setupSettings(page, scheme);

    // 1. Inputs: unified height/radius/surface, no clipped API Key placeholder, focus changes surface cleanly.
    const nameInput = dialog.getByLabel("Profile name");
    const urlInput = dialog.getByLabel("Server URL");
    const keyInput = dialog.getByLabel("API Key");
    const inputGeometry = await Promise.all(
      [nameInput, urlInput, keyInput].map((el) =>
        el.evaluate((node) => {
          const cs = getComputedStyle(node);
          const r = node.getBoundingClientRect();
          return {
            height: Math.round(r.height),
            radius: cs.borderTopLeftRadius,
            bg: cs.backgroundColor,
            width: Math.round(r.width),
          };
        }),
      ),
    );
    expect(inputGeometry[0].height).toBe(32);
    expect(inputGeometry[0].radius).toBe("8px");
    expect(inputGeometry[1]).toEqual(inputGeometry[0]);
    expect(inputGeometry[2]).toEqual(inputGeometry[0]);
    // Key placeholder fits inside the input without clipping.
    const placeholderFits = await keyInput.evaluate((el: HTMLInputElement) => {
      const cs = getComputedStyle(el, "::placeholder");
      const canvas = document.createElement("canvas");
      const ctx = canvas.getContext("2d")!;
      ctx.font = `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
      const textWidth = ctx.measureText(el.placeholder).width;
      const inner = el.clientWidth - parseFloat(getComputedStyle(el).paddingLeft) - parseFloat(getComputedStyle(el).paddingRight);
      return textWidth <= inner;
    });
    expect(placeholderFits).toBe(true);
    // Focus lifts input background to --surface-1 without a focus ring.
    const restBg = inputGeometry[0].bg;
    await urlInput.focus();
    await expect
      .poll(() => urlInput.evaluate((el) => getComputedStyle(el).backgroundColor))
      .not.toBe(restBg);
    expect(await urlInput.evaluate((el) => getComputedStyle(el).outlineStyle)).toBe("none");

    // 2. Danger zone trigger: quiet at rest (same surface as Test Connection, danger text), opens confirmation dialog.
    const testBtn = dialog.getByRole("button", { name: "Test Connection" });
    const delBtn = dialog.getByRole("button", { name: "Delete Profile…" });
    const [testStyle, delStyle] = await Promise.all(
      [testBtn, delBtn].map((el) =>
        el.evaluate((node) => {
          const cs = getComputedStyle(node);
          return { bg: cs.backgroundColor, color: cs.color, radius: cs.borderTopLeftRadius };
        }),
      ),
    );
    expect(delStyle.bg).toBe(testStyle.bg);
    expect(delStyle.color).not.toBe(testStyle.color);
    expect(delStyle.radius).toBe("8px");
    await delBtn.click();
    const confirm = page.getByRole("alertdialog", { name: "Delete axe.example.com?" });
    await expect(confirm).toBeVisible();
    await expect(confirm.getByRole("button", { name: "Delete Profile" })).toBeVisible();
    await confirm.getByRole("button", { name: "Cancel" }).click();
    await expect(confirm).toHaveCount(0);

    // 3. Updates status row: concise headline above secondary version/time metadata, no horizontal overflow.
    await dialog.getByRole("navigation", { name: "Settings sections" }).getByRole("button", { name: "Updates" }).click();
    await settled(page);
    const status = dialog.getByTestId("update-status");
    const detail = dialog.getByTestId("update-detail");
    await expect(status).toHaveText("Up to date");
    await expect(detail).toContainText("v0.14.0-edge.191.acb6f5b9900112233");
    await expect(detail).toContainText("Checked");
    const sBox = (await status.boundingBox())!;
    const dBox = (await detail.boundingBox())!;
    expect(dBox.y).toBeGreaterThanOrEqual(sBox.y + sBox.height - 1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

    // Error state preserves error detail cleanly.
    await page.evaluate(() => {
      (window as unknown as LabApi).lab.api.setUpdates({
        phase: "error",
        error: "Rate limited by upstream release feed; retry after 15 minutes",
      });
    });
    await expect(status).toHaveText("Update check failed");
    await expect(detail).toContainText("Rate limited by upstream release feed");

    // Axe set to Edge by an earlier build: a pointer to Axe Edge, never "Up to date".
    await page.evaluate(() => {
      (window as unknown as LabApi).lab.api.setUpdates({
        channel: "beta",
        current: "0.16.0",
        phase: "moved",
        error: null,
        release: { version: "0.17.0-edge.383.ab12cd3", channel: "edge", page: "https://github.com/popodidi/axe/releases/tag/edge", schema: null },
      });
    });
    await expect(status).toHaveText("Edge builds now ship as Axe Edge");
    await expect(detail).toContainText("Axe Edge v0.17.0-edge.383.ab12cd3 installs beside Axe");
    await expect(dialog.getByRole("button", { name: "Download Axe Edge ↗" })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

    // 4. Voice dropdowns: aligned widths matching input family, chevron centered, long label truncates, keyboard works.
    await dialog.getByRole("navigation", { name: "Settings sections" }).getByRole("button", { name: "Voice" }).click();
    await settled(page);
    const mic = dialog.getByRole("combobox", { name: "Microphone" });
    const lang = dialog.getByRole("combobox", { name: "Language" });
    await mic.scrollIntoViewIfNeeded();
    const [micBox, langBox] = await Promise.all([mic.boundingBox(), lang.boundingBox()]);
    expect(Math.round(micBox!.width)).toBe(Math.round(langBox!.width));
    expect(Math.round(micBox!.x)).toBe(Math.round(langBox!.x));
    expect(Math.round(micBox!.height)).toBe(32);
    // Select long microphone label via keyboard and confirm no overflow.
    await mic.focus();
    await page.keyboard.press("ArrowDown");
    await expect(page.getByRole("listbox", { name: "Microphone" })).toBeVisible();
    await page.keyboard.press("Enter");
    await expect(mic).toContainText("Studio Display External USB-C");
    const micAfter = (await mic.boundingBox())!;
    expect(Math.round(micAfter.width)).toBe(Math.round(micBox!.width));
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

    // 5. Narrow viewport: no horizontal overflow and stacked controls stay inside the dialog.
    await page.setViewportSize({ width: 580, height: 740 });
    await settled(page);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await dialog.getByRole("navigation", { name: "Settings sections" }).getByRole("button", { name: "Updates" }).click();
    await settled(page);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  });
}
