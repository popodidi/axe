// The app icon files in build/ (electron-builder.yml) are what
// scripts/make_icons.mjs draws from the Axe OS mark (web/app/icon.svg).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { inflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { BUILD_DIR, ICNS_TYPES, ICO_SIZES, PNG_SIZES, iconFiles } from "../../scripts/make_icons.mjs";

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

describe("app icon", () => {
  it("the committed files are the script's output (node scripts/make_icons.mjs)", () => {
    expect([...files.keys()].sort()).toEqual(["icon.icns", "icon.ico", ...PNG_SIZES.map((n) => `icons/${n}x${n}.png`)].sort());
    for (const [name, data] of files) expect(readFileSync(join(BUILD_DIR, name)).equals(data), name).toBe(true);
  });

  it("icon.icns holds every macOS size, 16 to 1024 px", () => {
    const entries = icnsEntries(files.get("icon.icns")!);
    expect([...entries.keys()]).toEqual(ICNS_TYPES.map(([t]) => t));
    for (const [type, n] of ICNS_TYPES) expect(decode(entries.get(type)!).size, type).toBe(n);
  });

  it("the macOS icon follows Apple's grid: an 824 px body centred in 1024, a shadow below", () => {
    const { at } = decode(icnsEntries(files.get("icon.icns")!).get("ic10")!);
    // Transparent margin (but the faint shadow), opaque body from 100 to 924 px.
    expect(at(50, 512)[3]).toBe(0);
    expect(at(98, 512)[3]).toBeLessThan(60);
    expect(at(102, 512)[3]).toBe(255);
    expect(at(921, 512)[3]).toBe(255);
    expect(at(926, 512)[3]).toBeLessThan(60);
    expect(at(974, 512)[3]).toBe(0);
    // Continuous corners: the corner of the square is outside the body.
    expect(at(110, 110)[3]).toBeLessThan(40);
    // The soft shadow falls below the body, not above it.
    expect(at(512, 935)[3]).toBeGreaterThan(at(512, 89)[3]);
    expect(at(512, 935)[3]).toBeGreaterThan(0);
    // Light body, dark wordmark (#181818) at the "x".
    expect([...at(512, 160)].slice(0, 3).every((c) => c > 0xe0)).toBe(true);
    // (256, 254) in the 512 px mark: 824/512 scale, 100 px margin.
    expect([...at(512, 509)]).toEqual([0x18, 0x18, 0x18, 255]);
  });

  it("icon.ico holds the Windows sizes as PNG entries", () => {
    const ico = files.get("icon.ico")!;
    expect(ico.readUInt16LE(2)).toBe(1);
    expect(ico.readUInt16LE(4)).toBe(ICO_SIZES.length);
    ICO_SIZES.forEach((n, k) => {
      const e = 6 + 16 * k;
      expect(ico[e] || 256).toBe(n);
      const data = ico.subarray(ico.readUInt32LE(e + 12), ico.readUInt32LE(e + 12) + ico.readUInt32LE(e + 8));
      expect(decode(data).size).toBe(n);
    });
  });
});
