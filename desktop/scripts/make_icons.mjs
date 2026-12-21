// `node desktop/scripts/make_icons.mjs`: every fixed Axe icon, drawn from
// the Graphite brand sources (popodidi/axe task 4161).
//
// Sources:
// - desktop/brand/graphite-dark-dock.png: Dark Graphite on Apple's icon
//   grid (the padded Dock art, its body inset with a soft shadow, 1024 px).
// - desktop/brand/graphite-dark.png: the square Dark Graphite art (1024 px).
// - web/app/icon.svg: the double blade as a vector (the Portal's favicon;
//   it follows the browser's colour scheme on its own).
//
// Outputs (paths from the repo root):
// - desktop/build/icon.icns (macOS, 16-1024 px) from the Dock art.
// - desktop/build/icon.ico (Windows, 16-256 px) and icons/<n>x<n>.png
//   (Linux, and the window icon on Linux and Windows, src/main/index.ts)
//   from the square Dark art.
// - web/app/favicon.ico and apple-icon.png: the flat dark tile drawn from
//   the vector (anti-aliased by 16 subsamples per pixel row, exact along
//   x), crisp at 16 px; the touch icon fills its square (iOS rounds it).
// - desktop/src/main/tray/icons/<look>.png and <look>@2x.png: the menu bar
//   icon (16 and 32 px) from the vector, a macOS Template image (black,
//   alpha only; macOS tints it for a light or dark menu bar, so it can
//   carry no texture). The mark spans 14/16 of the square, its extremes on
//   pixel edges; "ok" is the solid mark, "offline" the mark dimmed, and
//   "failed" the dimmed mark with a solid dot in its empty top-right corner.
//
// The art is scaled down by area averaging (premultiplied alpha), never
// scaled up. Tests: desktop/src/main/app-icon.test.ts (the committed
// files are this script's output).
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync, inflateSync } from "node:zlib";

const HERE = dirname(fileURLToPath(import.meta.url));
export const ROOT = join(HERE, "../..");
export const MARK_SVG = join(ROOT, "web/app/icon.svg");
export const ART = {
  dock: join(ROOT, "desktop/brand/graphite-dark-dock.png"),
  dark: join(ROOT, "desktop/brand/graphite-dark.png"),
};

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
export const FAVICON_SIZES = [16, 24, 32, 48, 64];
export const APPLE_ICON_SIZE = 180;
/** The flat tile (brand marks/favicon-dark.svg): blade on body, rx 112/512. */
const TILE_BODY = [0x18, 0x18, 0x18];
const TILE_BLADE = [0xed, 0xed, 0xed];

// ---- The mark -------------------------------------------------------------

/** The double blade's outline from the SVG: polygons in its 512 px viewBox. */
export function markPolygons(svg) {
  const d = /<path[^>]* d="([^"]+)"/.exec(svg)?.[1];
  if (!d || !/viewBox="0 0 512 512"/.test(svg)) throw new Error("web/app/icon.svg: no 512 px viewBox with a path");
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

/** A plain rounded square. */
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

/** A circle as a polygon. */
function circle(cx, cy, r) {
  return Array.from({ length: 64 }, (_, k) => [cx + r * Math.cos((k * Math.PI) / 32), cy + r * Math.sin((k * Math.PI) / 32)]);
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

// ---- The art -------------------------------------------------------------

/** An 8-bit RGBA, non-interlaced PNG's size and pixels. */
export function decodePng(buf) {
  if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error("not a PNG");
  let o = 8;
  let w = 0;
  let h = 0;
  const idat = [];
  while (o < buf.length) {
    const n = buf.readUInt32BE(o);
    const type = buf.toString("ascii", o + 4, o + 8);
    const data = buf.subarray(o + 8, o + 8 + n);
    if (type === "IHDR") {
      w = data.readUInt32BE(0);
      h = data.readUInt32BE(4);
      if (data[8] !== 8 || data[9] !== 6 || data[12] !== 0) throw new Error("PNG: 8-bit RGBA, non-interlaced only");
    } else if (type === "IDAT") idat.push(data);
    o += n + 12;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const stride = w * 4;
  const px = new Uint8Array(stride * h);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)];
    const src = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const row = y * stride;
    for (let x = 0; x < stride; x++) {
      const a = x >= 4 ? px[row + x - 4] : 0;
      const b = y > 0 ? px[row - stride + x] : 0;
      const c = x >= 4 && y > 0 ? px[row - stride + x - 4] : 0;
      let v = src[x];
      if (f === 1) v += a;
      else if (f === 2) v += b;
      else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      } else if (f !== 0) throw new Error(`PNG: filter ${f}`);
      px[row + x] = v & 0xff;
    }
  }
  return { w, h, px };
}

/** For each output pixel along one axis: the source pixels it covers, with weights. */
function spans(from, to) {
  const k = from / to;
  return Array.from({ length: to }, (_, i) => {
    const a = i * k;
    const b = (i + 1) * k;
    const out = [];
    for (let s = Math.floor(a); s < Math.ceil(b); s++) out.push([s, (Math.min(b, s + 1) - Math.max(a, s)) / k]);
    return out;
  });
}

/** A square image scaled down to size x size by area averaging. */
export function resample({ w, h, px }, size) {
  if (w !== h || size > w) throw new Error(`art: ${w}x${h} cannot make ${size} px`);
  if (size === w) return px;
  const pre = new Float64Array(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    const a = px[i * 4 + 3] / 255;
    for (let j = 0; j < 3; j++) pre[i * 4 + j] = px[i * 4 + j] * a;
    pre[i * 4 + 3] = a;
  }
  const cols = spans(w, size);
  const tmp = new Float64Array(size * h * 4);
  for (let y = 0; y < h; y++)
    cols.forEach((span, x) => {
      for (const [s, wt] of span) for (let j = 0; j < 4; j++) tmp[(y * size + x) * 4 + j] += pre[(y * w + s) * 4 + j] * wt;
    });
  const out = new Uint8Array(size * size * 4);
  cols.forEach((span, y) => {
    for (let x = 0; x < size; x++) {
      const v = [0, 0, 0, 0];
      for (const [s, wt] of span) for (let j = 0; j < 4; j++) v[j] += tmp[(s * size + x) * 4 + j] * wt;
      const o = (y * size + x) * 4;
      if (v[3] > 0) for (let j = 0; j < 3; j++) out[o + j] = Math.min(255, Math.round(v[j] / v[3]));
      out[o + 3] = Math.round(v[3] * 255);
    }
  });
  return out;
}

/** The flat tile: the blade on a rounded (or, for iOS, full) square body. */
export function tilePixels(size, glyph, rounded) {
  const body = rounded ? rasterize(size, [roundedSquare(0, 0, size, (size * 112) / 512)]) : null;
  const s = size / 512;
  const blade = rasterize(
    size,
    glyph.map((p) => p.map(([x, y]) => [x * s, y * s])),
  );
  const rgba = new Uint8Array(size * size * 4);
  for (let i = 0; i < size * size; i++) {
    const a = body ? body[i] : 1;
    const m = Math.min(blade[i], a);
    // Blade over body; the colour is unpremultiplied by the body's alpha.
    for (let j = 0; j < 3; j++) rgba[i * 4 + j] = a > 0 ? Math.round(TILE_BODY[j] + (TILE_BLADE[j] - TILE_BODY[j]) * (m / a)) : 0;
    rgba[i * 4 + 3] = Math.round(255 * a);
  }
  return rgba;
}

/** The menu bar icon's looks (src/main/tray/tray-menu.ts `TrayLook`) and sizes. */
export const TRAY_LOOKS = ["ok", "offline", "failed"];
export const TRAY_SIZES = [16, 32];
/** The mark's opacity when not connected (and behind the failed dot). */
export const TRAY_DIM = 0.4;

/** The menu bar icon at `size` px: black RGBA, the look in its alpha. */
export function trayPixels(look, size, glyph) {
  let lo = Infinity;
  let hi = -Infinity;
  for (const p of glyph)
    for (const [x, y] of p) {
      lo = Math.min(lo, x, y);
      hi = Math.max(hi, x, y);
    }
  // In 1/16ths of the square: the mark spans 1..15, the dot (radius 2,
  // cleared 1 around) spans 11..15 x 1..5, every extreme on a pixel edge.
  const u = size / 16;
  const s = (14 * u) / (hi - lo);
  const mark = rasterize(
    size,
    glyph.map((p) => p.map(([x, y]) => [u + (x - lo) * s, u + (y - lo) * s])),
  );
  const failed = look === "failed";
  const dot = failed ? rasterize(size, [circle(13 * u, 3 * u, 2 * u)]) : null;
  const clear = failed ? rasterize(size, [circle(13 * u, 3 * u, 3 * u)]) : null;
  const rgba = new Uint8Array(size * size * 4);
  for (let i = 0; i < size * size; i++) {
    let a = mark[i] * (look === "ok" ? 1 : TRAY_DIM);
    if (failed) a = Math.max(a * (1 - clear[i]), dot[i]);
    rgba[i * 4 + 3] = Math.round(255 * a);
  }
  return rgba;
}

/** Every icon file, by path from the repo root. */
export function iconFiles(svg = readFileSync(MARK_SVG, "utf8"), art = ART) {
  const glyph = markPolygons(svg);
  const src = Object.fromEntries(Object.entries(art).map(([k, path]) => [k, decodePng(readFileSync(path))]));
  const cache = new Map();
  const artPng = (k, n) => cache.get(`${k}${n}`) ?? cache.set(`${k}${n}`, png(n, resample(src[k], n))).get(`${k}${n}`);
  const files = new Map();
  files.set("desktop/build/icon.icns", icns(ICNS_TYPES.map(([type, n]) => [type, artPng("dock", n)])));
  files.set("desktop/build/icon.ico", ico(ICO_SIZES.map((n) => [n, artPng("dark", n)])));
  for (const n of PNG_SIZES) files.set(`desktop/build/icons/${n}x${n}.png`, artPng("dark", n));
  files.set("web/app/favicon.ico", ico(FAVICON_SIZES.map((n) => [n, png(n, tilePixels(n, glyph, true))])));
  files.set("web/app/apple-icon.png", png(APPLE_ICON_SIZE, tilePixels(APPLE_ICON_SIZE, glyph, false)));
  for (const look of TRAY_LOOKS)
    for (const n of TRAY_SIZES) files.set(`desktop/src/main/tray/icons/${look}${n === 16 ? "" : "@2x"}.png`, png(n, trayPixels(look, n, glyph)));
  return files;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  for (const [name, data] of iconFiles()) {
    const path = join(ROOT, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, data);
    console.log(`${name}: ${data.length} bytes`);
  }
}
