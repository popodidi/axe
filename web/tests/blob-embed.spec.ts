import { test, expect, type Route } from "@playwright/test";

// A doc that embeds blobs by sha (`![alt](blob:<sha256>)`, lib/blob-embed.ts):
// each previews by its stored type from the server's `/api/blobs/<sha>`,
// read with the page's session; missing and unreadable blobs are placeholders.
const sha = (c: string) => c.repeat(64);
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
const blobs: Record<string, { type: string; body: Buffer }> = {
  [sha("1")]: { type: "image/png", body: PNG },
  [sha("2")]: { type: "video/webm", body: Buffer.alloc(4096, 1) },
  [sha("3")]: { type: "audio/mpeg", body: Buffer.alloc(2048, 2) },
  [sha("4")]: { type: "application/pdf", body: Buffer.from("%PDF-1.4\n%%EOF\n") },
  [sha("5")]: { type: "text/csv", body: Buffer.alloc(3 * 1024, 65) },
};
const UNREADABLE = sha("6");
const MISSING = sha("7");
const path = "research/media.md";
const doc = [
  "# Media",
  `![Screenshot](blob:${sha("1")})`,
  `![Demo clip](blob:${sha("2")})`,
  `![Voice note](blob:${sha("3")})`,
  `![Report](blob:${sha("4")})`,
  `![rows.csv](blob:${sha("5")})`,
  `![Gone](blob:${MISSING})`,
  `![Locked](blob:${UNREADABLE})`,
  `<iframe src="https://evil.test"></iframe><video src="https://evil.test/v.webm"></video>`,
].join("\n\n");

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, content-type, range",
  "Access-Control-Expose-Headers": "content-range, content-length, content-type",
};

test("a doc previews embedded blobs by type and quiets missing ones", async ({ page }) => {
  const ranges: Record<string, string[]> = {};
  await page.route("http://axe.test/**", async (route: Route) => {
    const req = route.request();
    const url = new URL(req.url());
    const p = url.pathname;
    if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
    const json = (body: unknown, status = 200) => route.fulfill({ status, json: body, headers: cors });
    if (p === "/api/session") return json({ read: true, expires_at: "2099-01-01T00:00:00Z" });
    if (p === "/api/docs/file")
      return json({ path, version: "c".repeat(40), kind: "doc", content: doc });
    if (p === "/api/docs/log") return json([]);
    if (p === "/api/docs" || p === "/api/docs/attachments") return json([]);
    const m = p.match(/^\/api\/blobs\/([0-9a-f]{64})$/);
    if (m) {
      (ranges[m[1]] ??= []).push(req.headers()["range"] || "");
      if (m[1] === UNREADABLE) return json({ error: "unauthorized" }, 401);
      const b = blobs[m[1]];
      if (!b) return json({ error: `blob ${m[1]} not found` }, 404);
      const headers = {
        ...cors,
        "Content-Type": b.type,
        "Accept-Ranges": "bytes",
        "Content-Security-Policy": "sandbox",
      };
      const r = req.headers()["range"]?.match(/^bytes=(\d+)-(\d*)$/);
      if (!r) return route.fulfill({ status: 200, body: b.body, headers });
      const first = Number(r[1]);
      const last = Math.min(r[2] ? Number(r[2]) : b.body.length - 1, b.body.length - 1);
      return route.fulfill({
        status: 206,
        body: b.body.subarray(first, last + 1),
        headers: { ...headers, "Content-Range": `bytes ${first}-${last}/${b.body.length}` },
      });
    }
    return route.fallback();
  });
  await page.goto(`/d/${path}?server=http://axe.test`);
  const body = page.locator("[data-doc-page]");
  const src = (s: string) => `http://axe.test/api/blobs/${s}`;

  // An image inline, loaded.
  const img = body.locator("[data-blob-embed='image'] img");
  await expect(img).toHaveAttribute("src", src(sha("1")));
  await expect(img).toHaveAttribute("alt", "Screenshot");
  await expect.poll(() => img.evaluate((e: HTMLImageElement) => e.naturalWidth)).toBe(1);

  // Video and audio with native controls; the browser reads them by range.
  const video = body.locator("[data-blob-embed='video'] video");
  await expect(video).toHaveAttribute("src", src(sha("2")));
  await expect(video).toHaveAttribute("controls", "");
  await expect(body.locator("[data-blob-embed='video']")).toContainText("Demo clip · 4.0 KiB");
  const audio = body.locator("[data-blob-embed='audio'] audio");
  await expect(audio).toHaveAttribute("src", src(sha("3")));
  await expect(audio).toHaveAttribute("controls", "");
  await expect(body.locator("[data-blob-embed='audio']")).toContainText("Voice note · 2.0 KiB");
  await expect.poll(() => ranges[sha("2")]?.some((r) => r.startsWith("bytes=0-") && r !== "bytes=0-0")).toBe(true);

  // A PDF in the browser's viewer, unsandboxed by the page (the response is).
  const pdf = body.locator("[data-blob-embed='pdf'] iframe");
  await expect(pdf).toHaveAttribute("src", src(sha("4")));
  await expect(pdf).toHaveAttribute("title", "Report");
  await expect(pdf).not.toHaveAttribute("sandbox", /.*/);

  // Anything else: a download link with its name, size and type.
  const file = body.locator("[data-blob-embed='file']");
  await expect(file).toHaveText("rows.csv · 3.0 KiB · text/csv");
  await expect(file.getByRole("link", { name: "rows.csv" })).toHaveAttribute("download", "rows.csv");
  await expect(file.getByRole("link")).toHaveAttribute("href", src(sha("5")));

  // Missing and unreadable blobs: quiet placeholders, no media.
  const missing = body.locator("[data-blob-embed='missing']");
  await expect(missing).toHaveCount(2);
  await expect(missing.nth(0)).toHaveText("Gone (blob not available)");
  await expect(missing.nth(1)).toHaveText("Locked (blob not available)");

  // Doc HTML never becomes an element; only the embeds above load media.
  await expect(body.locator("iframe")).toHaveCount(1);
  await expect(body.locator("video")).toHaveCount(1);
  await expect(body.locator("audio")).toHaveCount(1);
});
