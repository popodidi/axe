// Every fixed Axe icon (desktop/build/ for electron-builder.yml and
// electron-builder.edge.yml, the Portal's favicon and touch icon, the menu
// bar icon) is what scripts/make_icons.mjs draws from the Graphite source
// (desktop/brand/) and the vector mark (web/app/icon.svg).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { inflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { APPEARANCE_CHANGED, DockIcon, systemDark } from "./app-icon";
import type { AppIcon } from "../shared/profiles";
import { APPLE_ICON_SIZE, APP_ICONS, APP_ICON_PREVIEW_SIZE, APP_ICON_SIZE, ART, FAVICON_SIZES, ICNS_TYPES, ICO_SIZES, PNG_SIZES, ROOT, TILE_BLADE, TILE_BODY, TILE_RIM, TRAY_LOOKS, decodePng, iconFiles } from "../../scripts/make_icons.mjs";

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
        "desktop/build/icon-edge.icns",
        "desktop/build/icon.ico",
        ...PNG_SIZES.map((n) => `desktop/build/icons/${n}x${n}.png`),
        ...APP_ICONS.flatMap((n) => [`desktop/build/app-icons/${n}.png`, `desktop/build/app-icons/${n}-preview.png`]),
        "web/app/apple-icon.png",
        "web/app/favicon.ico",
        ...TRAY_LOOKS.flatMap((l) => [`desktop/src/main/tray/icons/${l}.png`, `desktop/src/main/tray/icons/${l}@2x.png`]),
      ].sort(),
    );
    for (const [name, data] of files) expect(readFileSync(join(ROOT, name)).equals(data), name).toBe(true);
  });

  it("icon.icns (Axe) and icon-edge.icns (Axe Edge) hold every macOS size, 16 to 1024 px", () => {
    for (const name of ["desktop/build/icon.icns", "desktop/build/icon-edge.icns"]) {
      const entries = icnsEntries(files.get(name)!);
      expect([...entries.keys()], name).toEqual(ICNS_TYPES.map(([t]) => t));
      for (const [type, n] of ICNS_TYPES) expect(decode(entries.get(type)!).size, `${name} ${type}`).toBe(n);
    }
  });

  it("Axe is Light Porcelain on Apple's grid: an off-white body, dark graphite blades, the art's soft shadow", () => {
    const { at } = decode(icnsEntries(files.get("desktop/build/icon.icns")!).get("ic10")!);
    const art = decodePng(readFileSync(ART.dock));
    // The margin and the shadow below the body are the art's.
    expect(at(20, 512)[3]).toBe(0);
    expect([...at(512, 950)]).toEqual([...art.px.subarray((950 * 1024 + 512) * 4, (950 * 1024 + 512) * 4 + 4)]);
    expect(at(512, 150)[3]).toBe(255);
    expect(luma(at(512, 150))).toBeGreaterThan(0xf0);
    // Lighter at the top than at the bottom, a darker hairline at the edge.
    expect(luma(at(512, 150))).toBeGreaterThan(luma(at(512, 880)) + 6);
    expect(luma(at(512, 101))).toBeLessThan(luma(at(512, 110)) - 0x10);
    // The upper-left blade, dark, its shading kept.
    expect(luma(at(400, 330))).toBeLessThan(0x50);
    expect(luma(at(320, 420))).not.toBe(luma(at(400, 330)));
  });

  it("Axe Edge is Dark Porcelain: the dark body, the blades smaller and higher, a dark glass EDGE pill", () => {
    const { at } = decode(icnsEntries(files.get("desktop/build/icon-edge.icns")!).get("ic10")!);
    expect(at(20, 512)[3]).toBe(0);
    expect(at(512, 150)[3]).toBe(255);
    expect(luma(at(512, 150))).toBeLessThan(0x30);
    // The art's silver blade at (400, 330) now sits at (411, 304).
    expect(luma(at(411, 304))).toBeGreaterThan(0x60);
    // The lower blade ends above the pill.
    expect(luma(at(512, 790))).toBeLessThan(0x30);
    // The pill: a hairline, the glass, and light letters in the middle.
    expect(rgb(at(392, 836))).toEqual([0x26, 0x26, 0x26]);
    expect(luma(at(370, 836))).toBeLessThan(0x30);
    expect(luma(at(381, 836))).toBeGreaterThan(0x40);
    expect(luma(at(512, 795))).toBeGreaterThan(0x40);
    const row = Array.from({ length: 140 }, (_, k) => rgb(at(442 + k, 836)));
    expect(row.some((c) => c.every((v) => v === 0xed))).toBe(true);
  });

  it("each app has a light and a dark icon to pick, its own one the bundle's art", () => {
    const art = (name: string) => decode(files.get(`desktop/build/app-icons/${name}.png`)!);
    for (const name of APP_ICONS) {
      expect(art(name).size).toBe(APP_ICON_SIZE);
      expect(decode(files.get(`desktop/build/app-icons/${name}-preview.png`)!).size).toBe(APP_ICON_PREVIEW_SIZE);
      expect(art(name).at(10, 256)[3], name).toBe(0);
      expect(art(name).at(256, 75)[3], name).toBe(255);
      const body = luma(art(name).at(256, 75));
      if (name.endsWith("light")) expect(body, name).toBeGreaterThan(0xf0);
      else expect(body, name).toBeLessThan(0x30);
      // The pill's glass left of the letters: Axe Edge only.
      const pill = rgb(art(name).at(196, 418));
      if (name.startsWith("edge")) expect(pill, name).toEqual([0x26, 0x26, 0x26]);
      else expect(pill, name).not.toEqual([0x26, 0x26, 0x26]);
    }
    expect(files.get("desktop/build/app-icons/axe-light.png")!.equals(icnsEntries(files.get("desktop/build/icon.icns")!).get("ic09")!)).toBe(true);
    expect(files.get("desktop/build/app-icons/edge-dark.png")!.equals(icnsEntries(files.get("desktop/build/icon-edge.icns")!).get("ic09")!)).toBe(true);
  });

  it("small macOS sizes are the same art scaled down: Axe light with dark blades, Axe Edge dark", () => {
    const a = decode(icnsEntries(files.get("desktop/build/icon.icns")!).get("icp5")!).at;
    expect(a(0, 0)[3]).toBeLessThan(20);
    expect(a(16, 5)[3]).toBe(255);
    expect(luma(a(16, 5))).toBeGreaterThan(0xe0);
    expect(luma(a(12, 11))).toBeLessThan(luma(a(16, 5)) - 0x60);
    const e = decode(icnsEntries(files.get("desktop/build/icon-edge.icns")!).get("icp5")!).at;
    expect(luma(e(16, 5))).toBeLessThan(0x30);
  });

  it("icon.ico and icons/ hold the Windows and Linux sizes from Axe's Light Porcelain art", () => {
    for (const { size, at } of icoEntries(files.get("desktop/build/icon.ico")!, ICO_SIZES)) {
      expect(at(Math.floor(size / 2), Math.floor(size / 6))[3], `${size}`).toBe(255);
      expect(luma(at(Math.floor(size / 2), Math.floor(size / 6))), `${size}`).toBeGreaterThan(0xd0);
    }
    for (const n of PNG_SIZES) expect(decode(files.get(`desktop/build/icons/${n}x${n}.png`)!).size).toBe(n);
  });

  it("the Portal's favicon.ico is the flat Porcelain tile, rounded, with a hairline rim and the dark blade", () => {
    const tiles = icoEntries(files.get("web/app/favicon.ico")!, FAVICON_SIZES);
    const { at } = tiles[FAVICON_SIZES.indexOf(64)];
    expect(at(0, 0)[3]).toBeLessThan(40);
    expect([...at(32, 4)]).toEqual([...TILE_BODY, 255]);
    expect([...at(32, 0)]).toEqual([...TILE_RIM, 255]);
    // (0.3, 0.33) of the 512 px mark is inside the upper blade.
    expect(rgb(at(19, 21))).toEqual(TILE_BLADE);
  });

  it("the Portal's touch icon fills its square (iOS rounds it) with the same tile, no rim", () => {
    const { size, at } = decode(files.get("web/app/apple-icon.png")!);
    expect(size).toBe(APPLE_ICON_SIZE);
    expect([...at(0, 0)]).toEqual([...TILE_BODY, 255]);
    expect([...at(179, 179)]).toEqual([...TILE_BODY, 255]);
    expect(rgb(at(54, 60))).toEqual(TILE_BLADE);
  });
});

describe("DockIcon", () => {
  /** A Mac whose own appearance is `dark`; `shouldUseDarkColors` is Axe's forced theme and must not count. */
  function mac(kind: "stable" | "edge", choice: AppIcon, dark = false) {
    const m = { choice, dark, shown: [] as (string | null)[] };
    const prefs = { getUserDefault: (key: string) => (key === "AppleInterfaceStyle" && m.dark ? "Dark" : "") };
    const icon = new DockIcon({ kind, choice: () => m.choice, systemDark: () => systemDark(prefs), show: (t) => m.shown.push(t) });
    return Object.assign(m, { icon });
  }

  it("leaves the bundle's icon alone until another one is chosen: Axe light, Axe Edge dark", () => {
    for (const [kind, own] of [["stable", "light"], ["edge", "dark"]] as const)
      for (const dark of [false, true]) {
        const m = mac(kind, own, dark);
        m.icon.sync();
        expect(m.shown).toEqual([]);
      }
  });

  it("shows each choice once, and the bundle's own again when it is chosen back", () => {
    const axe = mac("stable", "dark");
    axe.icon.sync();
    axe.icon.sync();
    axe.choice = "light";
    axe.icon.sync();
    expect(axe.shown).toEqual(["dark", null]);
    const edge = mac("edge", "light");
    edge.icon.sync();
    edge.choice = "dark";
    edge.icon.sync();
    expect(edge.shown).toEqual(["light", null]);
  });

  it("Auto follows macOS's appearance as it changes", () => {
    expect(APPEARANCE_CHANGED).toBe("AppleInterfaceThemeChangedNotification");
    const m = mac("stable", "auto", true);
    m.icon.sync();
    m.dark = false;
    m.icon.sync();
    m.dark = true;
    m.icon.sync();
    expect(m.shown).toEqual(["dark", null, "dark"]);
  });
});
