import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { Originals, fileName, type OriginalsDeps } from "./originals";

const SHA = "a".repeat(64);
const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const bytes = new Uint8Array(300_000).map((_, i) => (i * 7) % 251);

function setup(over: Partial<OriginalsDeps> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "axe-originals-"));
  const names: string[] = [];
  const images: Uint8Array[] = [];
  const pick = { path: join(dir, "out.bin") as string | null };
  const o = new Originals({
    blob: async () => new Response(bytes, { headers: { "content-type": "image/webp" } }),
    blobMeta: async () => ({ ok: true, value: { sha256: SHA, name: "stored.webp", content_type: "image/webp" } }),
    doc: async (path) => ({ ok: true, value: { path, version: "1", kind: "doc", content: "" } }),
    toPng: async (b) => b,
    writeImage: async (png) => void images.push(png),
    pickFile: async (name) => (names.push(name), pick.path),
    ...over,
  });
  return { o, dir, names, images, pick };
}

describe("Save as", () => {
  it("offers the item's own name and writes the original bytes", async () => {
    const t = setup();
    expect(await t.o.save({ from: "blob", sha256: SHA, name: "Holiday photo.webp" }, "image")).toEqual({ ok: true, value: null });
    expect(await t.o.save({ from: "blob", sha256: SHA }, "image")).toEqual({ ok: true, value: null });
    expect(t.names).toEqual(["Holiday photo.webp", "stored.webp"]);
    expect(sha256(readFileSync(t.pick.path!))).toBe(sha256(bytes));
    expect(readdirSync(t.dir)).toEqual(["out.bin"]);
  });

  it("writes nothing when the dialog is cancelled", async () => {
    const t = setup();
    t.pick.path = null;
    expect(await t.o.save({ from: "blob", sha256: SHA }, "file")).toEqual({ ok: true, value: null });
    expect(readdirSync(t.dir)).toEqual([]);
  });

  it("saves an empty file, and a doc's picture as it is stored", async () => {
    const empty = setup({ blob: async (_s, range) => (range ? new Response(null, { status: 416 }) : new Response(null)) });
    expect(await empty.o.save({ from: "blob", sha256: SHA, name: "empty.txt" }, "file")).toMatchObject({ ok: true });
    expect(readFileSync(empty.pick.path!)).toHaveLength(0);
    const svg = '\n<svg xmlns="http://www.w3.org/2000/svg"><text>\u6587</text></svg>\n';
    const t = setup({ doc: async (path, version) => ({ ok: true, value: { path, version: version ?? "2", kind: "doc", content: path.endsWith("svg") ? svg : Buffer.from(bytes).toString("base64") } }) });
    await t.o.save({ from: "doc", path: "art/logo.svg" }, "image");
    expect(readFileSync(t.pick.path!, "utf8")).toBe(svg);
    await t.o.save({ from: "doc", path: "art/photo.png", version: "1" }, "image");
    expect(sha256(readFileSync(t.pick.path!))).toBe(sha256(bytes));
    expect(t.names).toEqual(["logo.svg", "photo.png"]);
  });

  it("keeps the file that was there when the download breaks", async () => {
    const broken = () => new Response(new ReadableStream({ start: (c) => (c.enqueue(bytes), c.error(new Error("reset"))) }));
    const t = setup({ blob: async (_s, range) => (range ? new Response("x") : broken()) });
    writeFileSync(t.pick.path!, "before");
    expect(await t.o.save({ from: "blob", sha256: SHA, name: "a.zip" }, "file")).toMatchObject({ ok: false, error: "The connection broke before the whole file was here." });
    expect(readFileSync(t.pick.path!, "utf8")).toBe("before");
    expect(readdirSync(t.dir)).toEqual(["out.bin"]);
    mkdirSync(join(t.dir, "gone"));
    t.pick.path = join(t.dir, "missing", "a.zip");
    expect(await setup({ pickFile: async () => t.pick.path }).o.save({ from: "blob", sha256: SHA }, "file")).toMatchObject({ ok: false, error: "That folder is no longer there." });
  });

  it("says in plain words that a file is gone, before asking for a place", async () => {
    for (const [res, words] of [
      [async () => new Response("no", { status: 404 }), "It is no longer on the server."],
      [async () => new Response("no", { status: 410 }), "It is no longer on the server."],
      [async () => new Response("no", { status: 403 }), "The server does not allow it."],
      [async () => new Response("no", { status: 500 }), "The server answered with an error (500)."],
      [async () => Promise.reject(new Error("ECONNREFUSED")), "The server cannot be reached."],
    ] as const) {
      const t = setup({ blob: res });
      expect(await t.o.save({ from: "blob", sha256: SHA }, "file")).toEqual({ ok: false, status: 0, error: words });
      expect(await t.o.copyImage({ from: "blob", sha256: SHA })).toEqual({ ok: false, status: 0, error: words });
      expect([t.names, t.images, readdirSync(t.dir)]).toEqual([[], [], []]);
    }
  });
});

describe("a web page's picture and video", () => {
  const page = (res: () => Response, url = "https://x.example/img/photo?size=2") => ({ from: "page" as const, url, fetch: vi.fn(async () => res()) });
  const typed = (type: string) => () => new Response(bytes, { headers: { "content-type": type } });

  it("is saved whole, with an ending of what it is", async () => {
    const t = setup();
    expect(await t.o.save(page(typed("image/jpeg")), "image")).toMatchObject({ ok: true });
    expect(await t.o.save(page(typed("image/png"), "https://x.example/run.command"), "image")).toMatchObject({ ok: true });
    expect(await t.o.save(page(typed("video/mp4"), "https://x.example/clip.mp4"), "file")).toMatchObject({ ok: true });
    expect(await t.o.save(page(typed("x"), `data:image/gif;base64,${Buffer.from(bytes).toString("base64")}`), "image")).toMatchObject({ ok: true });
    expect(t.names).toEqual(["photo.jpg", "run.command.png", "clip.mp4", "image.gif"]);
    expect(sha256(readFileSync(t.pick.path!))).toBe(sha256(bytes));
  });

  it("is refused in plain words when the site sends another thing or nothing", async () => {
    const t = setup();
    expect(await t.o.save(page(typed("text/html; charset=utf-8")), "image")).toMatchObject({ error: "The site sent something else than the picture." });
    expect(await t.o.copyImage(page(() => new Response("", { status: 404 })))).toMatchObject({ error: "It is no longer on the site." });
    expect(await t.o.copyImage(page(() => new Response("", { status: 403 })))).toMatchObject({ error: "The site does not give it to Axe." });
    expect([t.names, t.images]).toEqual([[], []]);
  });
});

describe("Copy image", () => {
  it("puts the whole picture on the clipboard", async () => {
    const t = setup();
    expect(await t.o.copyImage({ from: "blob", sha256: SHA })).toEqual({ ok: true, value: null });
    expect(sha256(t.images[0]!)).toBe(sha256(bytes));
    const bad = setup({ toPng: async () => Promise.reject(new Error("not a picture")) });
    expect(await bad.o.copyImage({ from: "blob", sha256: SHA })).toMatchObject({ ok: false, error: "Axe cannot read it as a picture. You can still save it." });
    expect(bad.images).toEqual([]);
  });
});

it("a name never leaves its folder, hides nothing and has an ending", () => {
  expect(fileName("../../etc/passwd", "text/plain")).toBe("-..-etc-passwd.txt");
  expect(fileName(".bashrc", "")).toBe("bashrc");
  expect(fileName("photo\u202egnp.exe", "image/png", true)).toBe("photognp.exe.png");
  expect(fileName("photo.JPEG", "image/jpeg", true)).toBe("photo.JPEG");
  expect(fileName("report v1.2", "application/pdf")).toBe("report v1.2");
  expect(fileName(" \n", "image/png")).toBe("file.png");
});
