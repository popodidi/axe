// `node desktop/scripts/make_icons.mjs`: Axe Desktop's app icons in
// desktop/build/, drawn from the Axe OS mark the Portal uses
// (web/app/icon.svg: the "axe" wordmark, #181818 on #EDEDED). Each size is
// rasterized from the vectors (anti-aliased by 16 subsamples per pixel
// row, exact along x), never scaled down from a bigger bitmap.
//
// - icon.icns (macOS, 16-1024 px): Apple's app icon grid, an 824 px body
//   in a 1024 px canvas (100 px on every side), a continuous-corner
//   rounded square (a superellipse) with a soft drop shadow below it, so
//   it sits evenly with the other Dock and ⌘Tab icons.
// - icon.ico (Windows, 16-256 px) and icons/<n>x<n>.png (Linux, and the
//   window icon on Linux and Windows, src/main/index.ts): the Portal's
//   own rounded square with a small margin, no shadow.
//
// The body is a light top-to-bottom gradient around #EDEDED with a faint
// dark hairline inside its edge, so it holds its shape on a light Dock and
// reads as the same mark on a dark one. Tests: src/main/app-icon.test.ts
// (the committed files are this script's output).
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";

const HERE = dirname(fileURLToPath(import.meta.url));
export const MARK_SVG = join(HERE, "../../web/app/icon.svg");
export const BUILD_DIR = join(HERE, "../build");

/** The macOS icon's sizes in px (icns type, px). @type {[string, number][]} */
export const ICNS_TYPES = [
  ["icp4", 16],
  ["icp5", 32],
  ["icp6", 64],
  ["ic07", 128],
  ["ic08", 256],
  ["ic09", 512],
  ["ic10", 1024],
  ["ic11", 32],
  ["ic12", 64],
  ["ic13", 256],
  ["ic14", 512],
];
export const ICO_SIZES = [16, 24, 32, 48, 64, 128, 256];
export const PNG_SIZES = [16, 24, 32, 48, 64, 128, 256, 512, 1024];

// ---- The mark -------------------------------------------------------------

/** The wordmark's outline from the SVG: polygons in its 512 px viewBox. */
export function markPolygons(svg) {
  const d = /<path[^>]* d="([^"]+)"/.exec(svg)?.[1];
  if (!d || !/viewBox="0 0 512 512"/.test(svg)) throw new Error("web/app/icon.svg: no 512 px viewBox with one path");
  const tokens = d.match(/[A-Za-z]|-?\d*\.?\d+/g) ?? [];
  const polys = [];
  let poly = null;
  let x = 0;
  let y = 0;
  let i = 0;
  const num = () => Number(tokens[i++]);
  let cmd = "";
  while (i < tokens.length) {
    if (/[A-Za-z]/.test(tokens[i])) cmd = tokens[i++];
    if (cmd === "M") {
      x = num();
      y = num();
      poly = [[x, y]];
      polys.push(poly);
      cmd = "L"; // further pairs are line-tos
    } else if (cmd === "L") {
      x = num();
      y = num();
      poly.push([x, y]);
    } else if (cmd === "Q") {
      const cx = num();
      const cy = num();
      const ex = num();
      const ey = num();
      for (let k = 1; k <= 12; k++) {
        const t = k / 12;
        const u = 1 - t;
        poly.push([u * u * x + 2 * u * t * cx + t * t * ex, u * u * y + 2 * u * t * cy + t * t * ey]);
      }
      x = ex;
      y = ey;
    } else if (cmd === "Z" || cmd === "z") {
      // Subpaths close themselves for filling.
    } else throw new Error(`web/app/icon.svg: path command ${cmd} not supported`);
  }
  return polys;
}

/** A continuous-corner rounded square: the superellipse |x|^5 + |y|^5 = 1. */
function squircle(cx, cy, half) {
  const pts = [];
  const n = 5;
  for (let k = 0; k < 1440; k++) {
    const t = (k / 1440) * 2 * Math.PI;
    const c = Math.cos(t);
    const s = Math.sin(t);
    pts.push([cx + half * Math.sign(c) * Math.abs(c) ** (2 / n), cy + half * Math.sign(s) * Math.abs(s) ** (2 / n)]);
  }
  return pts;
}

/** A plain rounded square (the Portal's own shape, rx = 22% of its side). */
function roundedSquare(x0, y0, side, r) {
  const pts = [];
  const corners = [
    [x0 + side - r, y0 + r, -Math.PI / 2],
    [x0 + side - r, y0 + side - r, 0],
    [x0 + r, y0 + side - r, Math.PI / 2],
    [x0 + r, y0 + r, Math.PI],
  ];
  for (const [cx, cy, a0] of corners)
    for (let k = 0; k <= 90; k++) {
      const a = a0 + (k / 90) * (Math.PI / 2);
      pts.push([cx + r * Math.cos(a), cy + r * Math.sin(a)]);
    }
  return pts;
}

// ---- Rasterizing ----------------------------------------------------------

/** Coverage (0..1) of the polygons (nonzero winding) on a size x size grid. */
export function rasterize(size, polys) {
  const edges = [];
  for (const p of polys)
    for (let k = 0; k < p.length; k++) {
      const [x0, y0] = p[k];
      const [x1, y1] = p[(k + 1) % p.length];
      if (y0 !== y1) edges.push([x0, y0, x1, y1]);
    }
  const out = new Float32Array(size * size);
  const SUB = 16;
  const xs = [];
  for (let py = 0; py < size; py++) {
    const row = py * size;
    const live = edges.filter(([, y0, , y1]) => Math.max(y0, y1) > py && Math.min(y0, y1) < py + 1);
    for (let s = 0; s < SUB; s++) {
      const y = py + (s + 0.5) / SUB;
      xs.length = 0;
      for (const [x0, y0, x1, y1] of live)
        if ((y >= y0 && y < y1) || (y >= y1 && y < y0)) xs.push([x0 + ((y - y0) * (x1 - x0)) / (y1 - y0), y1 > y0 ? 1 : -1]);
      xs.sort((a, b) => a[0] - b[0]);
      let wind = 0;
      for (let k = 0; k < xs.length - 1; k++) {
        wind += xs[k][1];
        if (wind === 0) continue;
        const a = Math.max(0, xs[k][0]);
        const b = Math.min(size, xs[k + 1][0]);
        if (b <= a) continue;
        const ia = Math.floor(a);
        const ib = Math.floor(b);
        if (ia === ib) out[row + ia] += (b - a) / SUB;
        else {
          out[row + ia] += (ia + 1 - a) / SUB;
          for (let i = ia + 1; i < ib; i++) out[row + i] += 1 / SUB;
          if (ib < size) out[row + ib] += (b - ib) / SUB;
        }
      }
    }
  }
  for (let i = 0; i < out.length; i++) out[i] = Math.min(1, out[i]);
  return out;
}

/** A Gaussian blur (sigma in px) of a coverage map, shifted down by dy px. */
function shadow(cov, size, sigma, dy) {
  const r = Math.ceil(sigma * 3);
  const kernel = Array.from({ length: 2 * r + 1 }, (_, k) => Math.exp(-((k - r) ** 2) / (2 * sigma * sigma)));
  const sum = kernel.reduce((a, b) => a + b, 0);
  const tmp = new Float32Array(size * size);
  const out = new Float32Array(size * size);
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      let v = 0;
      for (let k = -r; k <= r; k++) {
        const xx = x + k;
        if (xx >= 0 && xx < size) v += cov[y * size + xx] * kernel[k + r];
      }
      tmp[y * size + x] = v / sum;
    }
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      let v = 0;
      for (let k = -r; k <= r; k++) {
        const yy = Math.round(y - dy) + k;
        if (yy >= 0 && yy < size) v += tmp[yy * size + x] * kernel[k + r];
      }
      out[y * size + x] = v / sum;
    }
  return out;
}

const INK = [0x18, 0x18, 0x18];
const TOP = [0xf5, 0xf5, 0xf5];
const BOTTOM = [0xe5, 0xe5, 0xe5];

/**
 * One icon as RGBA: `mac` is Apple's grid (824 px body of 1024, shadow);
 * otherwise the Portal's rounded square with a 1/32 margin.
 */
export function iconPixels(size, glyph, mac) {
  const k = size / 1024;
  let body;
  let inner;
  let top;
  let side;
  // The hairline: 2 px at 1024, never under half a pixel.
  const line = Math.max(2 * k, 0.5);
  if (mac) {
    side = 824 * k;
    top = 100 * k;
    body = rasterize(size, [squircle(size / 2, size / 2, side / 2)]);
    inner = rasterize(size, [squircle(size / 2, size / 2, side / 2 - line)]);
  } else {
    side = (size * 30) / 32;
    top = size / 32;
    body = rasterize(size, [roundedSquare(top, top, side, side * 0.22)]);
    inner = rasterize(size, [roundedSquare(top + line, top + line, side - 2 * line, side * 0.22 - line)]);
  }
  // The wordmark keeps its place and size relative to the body.
  const s = side / 512;
  const mark = rasterize(
    size,
    glyph.map((p) => p.map(([x, y]) => [top + x * s, top + y * s])),
  );
  const drop = mac ? shadow(body, size, 10 * k, 10 * k) : null;
  const rgba = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    const t = Math.min(1, Math.max(0, (y + 0.5 - top) / side));
    const fill = TOP.map((c, i) => c + (BOTTOM[i] - c) * t);
    for (let x = 0; x < size; x++) {
      const i = y * size + x;
      // Premultiplied "over", bottom to top: shadow, body, hairline, mark.
      let a = drop ? drop[i] * 0.3 : 0;
      let c = [0, 0, 0];
      const over = (col, alpha) => {
        c = c.map((v, j) => (col[j] / 255) * alpha + v * (1 - alpha));
        a = alpha + a * (1 - alpha);
      };
      over(fill, body[i]);
      over([0, 0, 0], Math.max(0, body[i] - inner[i]) * 0.12);
      over(INK, Math.min(mark[i], body[i]));
      const o = i * 4;
      if (a > 0) for (let j = 0; j < 3; j++) rgba[o + j] = Math.round((255 * c[j]) / a);
      rgba[o + 3] = Math.round(255 * a);
    }
  }
  return rgba;
}

// ---- Files ----------------------------------------------------------------

const CRC = new Int32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c;
});

function chunk(type, data) {
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  let c = -1;
  for (const b of body) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8);
  const head = Buffer.alloc(4);
  head.writeUInt32BE(data.length);
  const tail = Buffer.alloc(4);
  tail.writeUInt32BE((c ^ -1) >>> 0);
  return Buffer.concat([head, body, tail]);
}

/** RGBA pixels as a PNG. */
export function png(size, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const rows = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) Buffer.from(rgba.buffer, y * size * 4, size * 4).copy(rows, y * (size * 4 + 1) + 1);
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return Buffer.concat([sig, chunk("IHDR", ihdr), chunk("IDAT", deflateSync(rows, { level: 9 })), chunk("IEND", Buffer.alloc(0))]);
}

/** An .icns of PNG entries. */
export function icns(entries) {
  const parts = entries.map(([type, data]) => {
    const head = Buffer.alloc(8);
    head.write(type, 0, "ascii");
    head.writeUInt32BE(data.length + 8, 4);
    return Buffer.concat([head, data]);
  });
  const head = Buffer.alloc(8);
  head.write("icns", 0, "ascii");
  head.writeUInt32BE(8 + parts.reduce((n, p) => n + p.length, 0), 4);
  return Buffer.concat([head, ...parts]);
}

/** An .ico of PNG entries (Windows Vista and later). */
export function ico(entries) {
  const dir = Buffer.alloc(6 + 16 * entries.length);
  dir.writeUInt16LE(1, 2);
  dir.writeUInt16LE(entries.length, 4);
  let offset = dir.length;
  entries.forEach(([size, data], k) => {
    const e = 6 + 16 * k;
    dir[e] = size >= 256 ? 0 : size;
    dir[e + 1] = size >= 256 ? 0 : size;
    dir.writeUInt16LE(1, e + 4);
    dir.writeUInt16LE(32, e + 6);
    dir.writeUInt32LE(data.length, e + 8);
    dir.writeUInt32LE(offset, e + 12);
    offset += data.length;
  });
  return Buffer.concat([dir, ...entries.map(([, data]) => data)]);
}

/** Every icon file, by path relative to desktop/build/. */
export function iconFiles(svg = readFileSync(MARK_SVG, "utf8")) {
  const glyph = markPolygons(svg);
  const mac = new Map();
  const flat = new Map();
  const macPng = (n) => mac.get(n) ?? mac.set(n, png(n, iconPixels(n, glyph, true))).get(n);
  const flatPng = (n) => flat.get(n) ?? flat.set(n, png(n, iconPixels(n, glyph, false))).get(n);
  const files = new Map();
  files.set("icon.icns", icns(ICNS_TYPES.map(([type, n]) => [type, macPng(n)])));
  files.set("icon.ico", ico(ICO_SIZES.map((n) => [n, flatPng(n)])));
  for (const n of PNG_SIZES) files.set(`icons/${n}x${n}.png`, flatPng(n));
  return files;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  for (const [name, data] of iconFiles()) {
    const path = join(BUILD_DIR, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, data);
    console.log(`${name}: ${data.length} bytes`);
  }
}
