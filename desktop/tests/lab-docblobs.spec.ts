/**
 * Real-Chromium browser acceptance suite for canonical `blob:<sha256>` image
 * rendering in `axe.doc` canvas documents:
 * - Production `ReactMarkdown` + `canvasMarkdownUrlTransform` + `CanvasMarkdownImage`
 *   renders synthetic canonical `blob:<64-hex>` images with `naturalWidth > 0`
 * - Existing `/api/blobs/<sha>` and `/b/<sha>` paths continue to load with `naturalWidth > 0`
 * - Missing (404) and denied (403) blobs render graceful accessible fallbacks
 *   with usable alt text
 * - Unsupported schemes (`javascript:`, `data:`, `file:`, browser object
 *   `blob:https://...`, malformed `blob:`) render blocked fallbacks and trigger
 *   zero network requests
 * - Zero third-party requests and zero credentials in URLs
 * - Historical versions, click-to-pane (`axe.blob`), focused reading mode,
 *   light/dark themes, and narrow/wide viewports all render cleanly
 */
import { expect, test, type Page } from "@playwright/test";

type BlobLabHandle = {
  api: {
    blobUrl: (sha: string) => string;
    docs: Map<string, { path: string; version: string; kind: string; content: string; size?: number; updated_at?: string }>;
    docLogs: Map<string, Array<{ version: string; at: string; author?: string; message?: string }>>;
    setAppSettings: (p: { theme: "dark" | "light" }) => Promise<unknown>;
  };
  hud: {
    getState: () => { setForm: (f: string) => void };
  };
  workspace: {
    getState: () => {
      panes: Record<string, { paneId: string; widgetId: string; bindings: Record<string, unknown> }>;
      splitPaneManual: (input: Record<string, unknown>) => { ok: boolean; value?: { pane: { paneId: string } } };
      configurePane: (paneId: string, patch: Record<string, unknown>) => void;
    };
  };
};

const SHA_CANONICAL = "1111111111111111111111111111111111111111111111111111111111111111";
const SHA_API_PATH = "2222222222222222222222222222222222222222222222222222222222222222";
const SHA_SHORT_PATH = "3333333333333333333333333333333333333333333333333333333333333333";
const SHA_HISTORICAL = "4444444444444444444444444444444444444444444444444444444444444444";
const SHA_MISSING = "5555555555555555555555555555555555555555555555555555555555555555";
const SHA_DENIED = "6666666666666666666666666666666666666666666666666666666666666666";

function makeSvg(label: string, accent: string): string {
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="240" viewBox="0 0 640 240">`,
    `<rect width="640" height="240" rx="12" fill="#18202c"/>`,
    `<rect x="24" y="24" width="592" height="192" rx="8" fill="#232f42" stroke="${accent}" stroke-width="3"/>`,
    `<circle cx="72" cy="84" r="24" fill="${accent}"/>`,
    `<rect x="116" y="66" width="280" height="16" rx="4" fill="#e5edf7"/>`,
    `<rect x="116" y="96" width="200" height="12" rx="4" fill="#8ea0b8"/>`,
    `<text x="48" y="176" fill="#f1f5fb" font-family="sans-serif" font-size="22">${label}</text>`,
    `</svg>`,
  ].join("");
}

async function setupBlobRoutes(page: Page) {
  const requests: string[] = [];
  const thirdPartyRequests: string[] = [];

  page.on("request", (req) => {
    const url = req.url();
    requests.push(url);
    try {
      const parsed = new URL(url);
      if (parsed.hostname !== "127.0.0.1" && parsed.hostname !== "localhost") {
        thirdPartyRequests.push(url);
      }
    } catch {
      /* ignore non-URL schemes */
    }
  });

  await page.route("**/lab-doc-blob/*.svg", async (route) => {
    const url = route.request().url();
    if (url.includes(SHA_MISSING)) {
      await route.fulfill({ status: 404, contentType: "text/plain", body: "Not found" });
      return;
    }
    if (url.includes(SHA_DENIED)) {
      await route.fulfill({ status: 403, contentType: "text/plain", body: "Forbidden" });
      return;
    }
    const label = url.includes(SHA_CANONICAL)
      ? "Synthetic Canonical Blob Image"
      : url.includes(SHA_API_PATH)
        ? "Synthetic /api/blobs Image"
        : url.includes(SHA_SHORT_PATH)
          ? "Synthetic /b/ Image"
          : "Synthetic Historical Version Blob";
    const accent = url.includes(SHA_HISTORICAL) ? "#f59e0b" : "#38bdf8";
    await route.fulfill({
      status: 200,
      contentType: "image/svg+xml",
      body: makeSvg(label, accent),
    });
  });

  return { requests, thirdPartyRequests };
}

test("renders canonical blob:<sha256>, /api/blobs, and /b images with naturalWidth > 0, handles missing/denied/unsafe sources, versions, focused mode, and themes", async ({
  page,
}) => {
  const { requests, thirdPartyRequests } = await setupBlobRoutes(page);

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/?state=canvas");
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await expect(page.getByTestId("workspace")).toBeVisible();

  const paneId = await page.evaluate(
    ({ canonical, apiPath, shortPath, historical, missing, denied }) => {
      const lab = (window as unknown as { lab: BlobLabHandle }).lab;
      lab.hud.getState().setForm("side");
      lab.api.blobUrl = (sha: string) => `/lab-doc-blob/${sha}.svg`;

      const v2Content = [
        "# Synthetic Blob Image Gallery",
        "",
        "## Canonical Store Blob",
        `![Canonical synthetic figure](blob:${canonical})`,
        "",
        "## Legacy Store Paths",
        `![API path figure](/api/blobs/${apiPath})`,
        `![Short path figure](/b/${shortPath}/diagram.svg)`,
        "",
        "## Unavailable Blobs",
        `![Missing screenshot](blob:${missing})`,
        `![Denied screenshot](blob:${denied})`,
        "",
        "## Blocked Schemes",
        "![Blocked JS](javascript:alert(1))",
        "![Blocked Data](data:image/svg+xml,<svg/>)",
        "![Blocked File](file:///etc/passwd)",
        "![Blocked Object URL](blob:https://evil.test/550e8400-e29b-41d4-a716-446655440000)",
        "![Malformed Blob](blob:not-a-sha)",
      ].join("\n\n");

      const v1Content = [
        "# Synthetic Blob Image Gallery",
        "",
        "## Historical Version Figure",
        `![Historical synthetic figure](blob:${historical})`,
      ].join("\n\n");

      lab.api.docs.set("guides/blob-gallery.md", {
        path: "guides/blob-gallery.md",
        version: "v2-gallery",
        kind: "file",
        content: v2Content,
        size: v2Content.length,
        updated_at: "2026-12-19T12:00:00Z",
      });
      lab.api.docs.set("guides/blob-gallery.md@v1-gallery", {
        path: "guides/blob-gallery.md",
        version: "v1-gallery",
        kind: "file",
        content: v1Content,
        size: v1Content.length,
        updated_at: "2026-12-18T12:00:00Z",
      });
      lab.api.docLogs.set("guides/blob-gallery.md", [
        { version: "v2-gallery", at: "2026-12-19T12:00:00Z", author: "bot:axe-os", message: "Current gallery" },
        { version: "v1-gallery", at: "2026-12-18T12:00:00Z", author: "bot:axe-os", message: "Initial gallery" },
      ]);

      const res = lab.workspace.getState().splitPaneManual({
        widgetId: "axe.doc",
        bindings: { path: "guides/blob-gallery.md" },
        position: "replace",
        focus: true,
      });
      return res.value!.pane.paneId;
    },
    {
      canonical: SHA_CANONICAL,
      apiPath: SHA_API_PATH,
      shortPath: SHA_SHORT_PATH,
      historical: SHA_HISTORICAL,
      missing: SHA_MISSING,
      denied: SHA_DENIED,
    },
  );

  const docPane = page.getByTestId(`doc-preset-${paneId}`);
  await expect(docPane.locator('[data-doc-kind="markdown"]')).toBeVisible();

  // Verify real decoded dimensions (naturalWidth > 0) for canonical, /api/blobs, and /b images.
  for (const alt of ["Canonical synthetic figure", "API path figure", "Short path figure"]) {
    const img = docPane.locator(`img[alt="${alt}"]`);
    await expect(img).toBeVisible();
    await expect
      .poll(async () =>
        img.evaluate((el: HTMLImageElement) => ({ complete: el.complete, width: el.naturalWidth, height: el.naturalHeight })),
      )
      .toEqual({ complete: true, width: 640, height: 240 });
  }

  // Missing (404) and denied (403) blobs degrade gracefully with usable alt text.
  for (const [sha, alt] of [
    [SHA_MISSING, "Missing screenshot"],
    [SHA_DENIED, "Denied screenshot"],
  ] as const) {
    const fallback = docPane.locator(`[data-blob-image="missing"][data-sha256="${sha}"]`);
    await expect(fallback).toBeVisible();
    await expect(fallback).toHaveAttribute("aria-label", alt);
    await expect(fallback).toContainText(alt);
    await expect(fallback).toContainText("Image unavailable");
  }

  // Unsupported/malformed schemes never render <img> and preserve usable alt text.
  for (const alt of ["Blocked JS", "Blocked Data", "Blocked File", "Blocked Object URL", "Malformed Blob"]) {
    await expect(docPane.locator(`img[alt="${alt}"]`)).toHaveCount(0);
    const blocked = docPane.locator(`[data-blob-image="invalid"][aria-label="${alt}"]`);
    await expect(blocked).toBeVisible();
    await expect(blocked).toContainText(alt);
  }

  // Check light/dark themes, narrow/wide viewports, and focused reading mode.
  for (const theme of ["dark", "light"] as const) {
    await page.evaluate((t) => (window as unknown as { lab: BlobLabHandle }).lab.api.setAppSettings({ theme: t }), theme);
    await expect(docPane.locator('img[alt="Canonical synthetic figure"]')).toBeVisible();
  }

  await page.evaluate(
    (id) => (window as unknown as { lab: BlobLabHandle }).lab.workspace.getState().configurePane(id, { mode: "patch", config: { readingMode: true } }),
    paneId,
  );
  await expect(docPane.locator('img[alt="Canonical synthetic figure"]')).toBeVisible();

  await page.setViewportSize({ width: 900, height: 720 });
  const imgWidthNarrow = await docPane
    .locator('img[alt="Canonical synthetic figure"]')
    .evaluate((el: HTMLImageElement) => ({ naturalWidth: el.naturalWidth, renderedWidth: el.getBoundingClientRect().width }));
  expect(imgWidthNarrow.naturalWidth).toBe(640);
  expect(imgWidthNarrow.renderedWidth).toBeGreaterThan(0);

  // Exit reading mode, switch to historical v1, and verify v1's canonical blob image loads.
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.evaluate(
    (id) => (window as unknown as { lab: BlobLabHandle }).lab.workspace.getState().configurePane(id, { mode: "patch", config: { readingMode: false } }),
    paneId,
  );
  await docPane.locator('button[title="v1-gallery"]').click();
  const histImg = docPane.locator('img[alt="Historical synthetic figure"]');
  await expect(histImg).toBeVisible();
  await expect
    .poll(async () =>
      histImg.evaluate((el: HTMLImageElement) => ({ complete: el.complete, width: el.naturalWidth, height: el.naturalHeight })),
    )
    .toEqual({ complete: true, width: 640, height: 240 });

  // Clicking the canonical blob image previews it; Cmd+click routes to an `axe.blob` pane.
  await histImg.click();
  await expect(page.getByTestId("preview-modal")).toHaveAttribute("data-kind", "blob");
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("preview-modal")).toHaveCount(0);
  await histImg.click({ modifiers: ["Meta"] });
  await expect
    .poll(async () =>
      page.evaluate((sha) => {
        const panes = Object.values((window as unknown as { lab: BlobLabHandle }).lab.workspace.getState().panes);
        return panes.some((p) => p.widgetId === "axe.blob" && p.bindings.sha256 === sha);
      }, SHA_HISTORICAL),
    )
    .toBe(true);

  // Confirm zero third-party requests and zero credentials/tokens in URLs.
  expect(thirdPartyRequests).toEqual([]);
  for (const url of requests) {
    expect(url).not.toMatch(/token=|bearer|password|secret/i);
  }
});
