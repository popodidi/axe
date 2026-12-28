import { test, expect, type Page, type Route } from "@playwright/test";
import { scriptedFeed } from "./feed";
import { mockDesk } from "./fixtures";
import { settlePage } from "./portal-mbt-fixture";

// A doc that embeds blobs by sha (`![alt](blob:<sha256>)`, lib/blob-embed.ts):
// each previews by its stored type from the server's `/api/blobs/<sha>`,
// read with the page's session; missing and unreadable blobs are placeholders.
const sha = (c: string) => c.repeat(64);
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
// A minute of a 16x16 video, a key frame every 10 s: it plays.
const CLIP = Buffer.from(
  "GkXfo0AmQoZAAQFC90ABAULyQAEEQvNAAQhCgkAEd2VibUKHQAECQoVAAQIYU4BnQakVSalmQB4q17FAAw9CQESJQAhA7UwAAAAAAE2AQAF0V0FAAXQWVK5rQCOuQCDXQAEBc8VAAQGDQAEBhkAFVl9WUDjgQAiwQAEQukABEB9DtnVANedAAwAAAKNALIEAAIBwAQCdASoQABAABABoJaACdAFAAAD+5AF1xc2RFH/xDn8uX8QV/AAAH0O2dUAz50ADACcQo0AqgQAAgHABAJ0BKhAAEAAEAGgloAJ0AUAAAP7rt6/8Wh/Rh/K1kz7HtcAAH0O2dUAz50ADAE4go0AqgQAAgJABAJ0BKhAAEAAEAGgloAJ0ugADmAD+pNfxvN5rWt/8Buvi1fwAH0O2dUA150ADAHUwo0AsgQAAgHABAJ0BKhAAEAAEAGgloAJ0AUAAAP7e1i6T9T/Rf/Fof0YfytYvAAAfQ7Z1QDPnQAMAnECjQCqBAACAcAEAnQEqEAAQAAQAaCWgAnQBQAAA/uy9j/xDn8uX8QWGmD4r4AAfQ7Z1QDXnQAMAw1CjQCyBAACAkAEAnQEqEAAQAAQAaCWgAnS6AAOYAP7Lt/tTBJGQB/3BmfV1AAAAAA==",
  "base64",
);
const blobs: Record<string, { type: string; body: Buffer }> = {
  [sha("1")]: { type: "image/png", body: PNG },
  [sha("2")]: { type: "video/webm", body: Buffer.alloc(4096, 1) },
  [sha("3")]: { type: "audio/mpeg", body: Buffer.alloc(2048, 2) },
  [sha("4")]: { type: "application/pdf", body: Buffer.from("%PDF-1.4\n%%EOF\n") },
  [sha("5")]: { type: "text/csv", body: Buffer.alloc(3 * 1024, 65) },
  [sha("8")]: { type: "video/webm", body: CLIP },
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

/** A server with the doc `content` at `path`; returns each blob's reads, as their `Range` headers. */
async function mockDoc(page: Page, content: string) {
  const ranges: Record<string, string[]> = {};
  await page.route("http://axe.test/**", async (route: Route) => {
    const req = route.request();
    const url = new URL(req.url());
    const p = url.pathname;
    if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
    const json = (body: unknown, status = 200) => route.fulfill({ status, json: body, headers: cors });
    if (p === "/api/session") return json({ read: true, expires_at: "2099-01-01T00:00:00Z" });
    if (p === "/api/docs/file")
      return json({ path, version: "c".repeat(40), kind: "doc", content });
    if (p === "/api/docs/log") return json([]);
    if (p === "/api/docs" || p === "/api/docs/attachments" || p === "/api/blobs") return json([]);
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
  return ranges;
}

test("a doc previews embedded blobs by type and quiets missing ones", async ({ page }) => {
  const ranges = await mockDoc(page, doc);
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

// The portal redraws every second (its clock) and with each change of the
// store. An embed stays the element it was: its image is not read again and
// its video plays on.
test("an embedded image loads once and a video plays on while the page redraws", async ({ page }) => {
  await page.clock.install({ time: Date.parse("2026-12-12T09:00:00Z") });
  await mockDesk(page);
  const ranges = await mockDoc(page, `![Shot](blob:${sha("1")})\n\n![Clip](blob:${sha("8")})`);
  const feed = await scriptedFeed(page);
  await page.goto(`/store?server=http://axe.test&kind=docs&doc=${path}`);
  await expect.poll(() => feed.stream.connected).toBe(1);
  const img = page.locator("[data-blob-embed='image'] img");
  await expect.poll(() => img.evaluate((e: HTMLImageElement) => e.naturalWidth)).toBe(1);
  // Muted: a page may start it without a click.
  const video = page.locator("[data-blob-embed='video'] video");
  const at = () => video.evaluate((e: HTMLVideoElement) => ({ at: e.currentTime, paused: e.paused }));
  await video.evaluate((e: HTMLVideoElement) => ((e.muted = true), e.play()));
  await expect.poll(async () => (await at()).at).toBeGreaterThan(0);
  const [shot, clip] = [await img.elementHandle(), await video.elementHandle()];
  const before = await at();

  for (let i = 0; i < 10; i++) {
    await page.clock.runFor(1000);
    feed.change("tasks", "docs", "blobs");
    await settlePage(page);
  }

  expect(ranges[sha("1")], "one probe and one load").toEqual(["bytes=0-0", ""]);
  expect(ranges[sha("8")].filter((r) => r === "bytes=0-0"), "one probe of the video").toHaveLength(1);
  expect(await img.evaluate((e, old) => e === old, shot)).toBe(true);
  expect(await video.evaluate((e, old) => e === old, clip)).toBe(true);
  const after = await at();
  expect(after.paused).toBe(false);
  expect(after.at).toBeGreaterThan(before.at);
});
