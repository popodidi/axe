// Every fixed Axe icon (desktop/build/ for electron-builder.yml, the
// Portal's favicon and touch icon, the in-app AppMark tiles) is what
// scripts/make_icons.mjs draws from the Graphite sources (desktop/brand/,
// web/app/icon.svg).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { inflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { APPLE_ICON_SIZE, ART, FAVICON_SIZES, ICNS_TYPES, ICO_SIZES, MARK_SIZE, PNG_SIZES, ROOT, decodePng, iconFiles } from "../../scripts/make_icons.mjs";

const files = iconFiles();

/** A PNG's size and its RGBA pixels (8-bit RGBA, filter 0 rows only). */
function decode(png: Buffer) {
  expect(png.subarray(1, 4).toString("ascii")).toBe("PNG");
  const size = png.readUInt32BE(16);
  expect(png.readUInt32BE(20)).toBe(size);
  const idat = png.indexOf("IDAT");
  const raw = inflateSync(png.subarray(idat + 4, idat + 4 + png.readUInt32BE(idat - 4)));
  const at = (x: number, y: number) => raw.subarray(y * (size * 4 + 1) + 1 + x * 4, y * (size * 4 + 1) + 5 + x * 4);
  return { size, at };
}

function icnsEntries(buf: Buffer) {
  expect(buf.toString("ascii", 0, 4)).toBe("icns");
  expect(buf.readUInt32BE(4)).toBe(buf.length);
  const out = new Map<string, Buffer>();
  for (let o = 8; o < buf.length; o += buf.readUInt32BE(o + 4)) out.set(buf.toString("ascii", o, o + 4), buf.subarray(o + 8, o + buf.readUInt32BE(o + 4)));
  return out;
}

/** An .ico's entries as decoded PNGs, checking the directory sizes. */
function icoEntries(ico: Buffer, sizes: number[]) {
  expect(ico.readUInt16LE(2)).toBe(1);
  expect(ico.readUInt16LE(4)).toBe(sizes.length);
  return sizes.map((n, k) => {
    const e = 6 + 16 * k;
    expect(ico[e] || 256).toBe(n);
    const png = decode(ico.subarray(ico.readUInt32LE(e + 12), ico.readUInt32LE(e + 12) + ico.readUInt32LE(e + 8)));
    expect(png.size).toBe(n);
    return png;
  });
}

const rgb = (p: Uint8Array | Buffer) => [...p].slice(0, 3);
const luma = (p: Uint8Array | Buffer) => (p[0] + p[1] + p[2]) / 3;

describe("app icon", () => {
  it("the committed files are the script's output (node desktop/scripts/make_icons.mjs)", () => {
    expect([...files.keys()].sort()).toEqual(
      [
        "desktop/build/icon.icns",
        "desktop/build/icon.ico",
        ...PNG_SIZES.map((n) => `desktop/build/icons/${n}x${n}.png`),
        "packages/ui/src/assets/axe-mark-dark.png",
        "packages/ui/src/assets/axe-mark-light.png",
        "web/app/apple-icon.png",
        "web/app/favicon.ico",
      ].sort(),
    );
    for (const [name, data] of files) expect(readFileSync(join(ROOT, name)).equals(data), name).toBe(true);
  });

  it("icon.icns holds every macOS size, 16 to 1024 px", () => {
    const entries = icnsEntries(files.get("desktop/build/icon.icns")!);
    expect([...entries.keys()]).toEqual(ICNS_TYPES.map(([t]) => t));
    for (const [type, n] of ICNS_TYPES) expect(decode(entries.get(type)!).size, type).toBe(n);
  });

  it("the macOS icon is the Dark Graphite Dock art, unscaled at 1024 px, on Apple's grid", () => {
    const { at } = decode(icnsEntries(files.get("desktop/build/icon.icns")!).get("ic10")!);
    const art = decodePng(readFileSync(ART.dock));
    expect(art.w).toBe(1024);
    for (const [x, y] of [[0, 0], [512, 512], [300, 400], [700, 700], [512, 150]])
      expect([...at(x, y)], `${x},${y}`).toEqual([...art.px.subarray((y * 1024 + x) * 4, (y * 1024 + x) * 4 + 4)]);
    // A transparent margin around an opaque dark body (padded for the Dock).
    expect(at(20, 512)[3]).toBe(0);
    expect(at(512, 150)[3]).toBe(255);
    expect(luma(at(512, 150))).toBeLessThan(0x30);
    // The silver blade between the dark body's corners (upper-left blade).
    expect(luma(at(400, 330))).toBeGreaterThan(0x60);
  });

  it("small macOS sizes are the same art scaled down: dark body, light blades", () => {
    const { at } = decode(icnsEntries(files.get("desktop/build/icon.icns")!).get("icp5")!);
    expect(at(0, 0)[3]).toBeLessThan(20);
    expect(at(16, 5)[3]).toBe(255);
    expect(luma(at(16, 5))).toBeLessThan(0x30);
    expect(luma(at(12, 11))).toBeGreaterThan(luma(at(16, 5)) + 0x30);
  });

  it("icon.ico and icons/ hold the Windows and Linux sizes from the square Dark Graphite art", () => {
    for (const { size, at } of icoEntries(files.get("desktop/build/icon.ico")!, ICO_SIZES)) {
      expect(at(Math.floor(size / 2), Math.floor(size / 10))[3], `${size}`).toBe(255);
      expect(luma(at(Math.floor(size / 2), Math.floor(size / 10))), `${size}`).toBeLessThan(0x30);
    }
    for (const n of PNG_SIZES) expect(decode(files.get(`desktop/build/icons/${n}x${n}.png`)!).size).toBe(n);
  });

  it("the Portal's favicon.ico is the flat dark tile, rounded, with the light blade", () => {
    const tiles = icoEntries(files.get("web/app/favicon.ico")!, FAVICON_SIZES);
    const { at } = tiles[FAVICON_SIZES.indexOf(64)];
    expect(at(0, 0)[3]).toBeLessThan(40);
    expect([...at(32, 4)]).toEqual([0x18, 0x18, 0x18, 255]);
    // (0.3, 0.33) of the 512 px mark is inside the upper blade.
    expect(rgb(at(19, 21))).toEqual([0xed, 0xed, 0xed]);
  });

  it("the Portal's touch icon fills its square (iOS rounds it) with the same tile", () => {
    const { size, at } = decode(files.get("web/app/apple-icon.png")!);
    expect(size).toBe(APPLE_ICON_SIZE);
    expect([...at(0, 0)]).toEqual([0x18, 0x18, 0x18, 255]);
    expect([...at(179, 179)]).toEqual([0x18, 0x18, 0x18, 255]);
    expect(rgb(at(54, 60))).toEqual([0xed, 0xed, 0xed]);
  });

  it("the in-app logo tiles: Dark Graphite and Light Graphite", () => {
    const dark = decode(files.get("packages/ui/src/assets/axe-mark-dark.png")!);
    const light = decode(files.get("packages/ui/src/assets/axe-mark-light.png")!);
    expect(dark.size).toBe(MARK_SIZE);
    expect(light.size).toBe(MARK_SIZE);
    const c = MARK_SIZE / 2;
    expect(luma(dark.at(c, 8))).toBeLessThan(0x30);
    expect(luma(light.at(c, 8))).toBeGreaterThan(0xd0);
    expect(dark.at(c, 8)[3]).toBe(255);
    expect(light.at(c, 8)[3]).toBe(255);
  });
});
