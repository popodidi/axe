// `node desktop/scripts/make_icons.mjs`: every fixed Axe icon, drawn from
// the Graphite brand source and the vector mark (popodidi/axe tasks 4161,
// 4217).
//
// Sources:
// - desktop/brand/graphite-dark-dock.png: Dark Graphite on Apple's icon
//   grid (the padded Dock art, its body inset with a soft shadow, 1024 px).
// - web/app/icon.svg: the double blade as a vector (the Portal's favicon).
//
// From them, at 1024 px (`porcelainArt`): Light and Dark Porcelain Dock art
// for Axe and, with its EDGE pill, for Axe Edge. Each app is built with one
// of them (Axe light, Axe Edge dark); the user can pick the other.
//
// Outputs (paths from the repo root):
// - desktop/build/icon.icns (Axe, macOS, 16-1024 px), icon.ico (Windows,
//   16-256 px) and icons/<n>x<n>.png (Linux, and the window icon on Linux
//   and Windows, src/main/index.ts) from the Light Porcelain art.
// - desktop/build/icon-edge.icns (Axe Edge, electron-builder.edge.yml) from
//   the Dark Porcelain art.
// - desktop/build/app-icons/<app>-<light|dark>.png (512 px), the running
//   app's Dock icon (src/main/app-icon.ts), and -preview.png (64 px), its
//   picture in Settings.
// - web/app/favicon.ico and apple-icon.png: the flat Porcelain tile drawn
//   from the vector (anti-aliased by 16 subsamples per pixel row, exact
//   along x), crisp at 16 px, a hairline rim on the rounded favicon; the
//   touch icon fills its square (iOS rounds it).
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
/** The icons the user picks from (Settings → Appearance): each app in light and dark. */
export const APP_ICONS = ["axe-light", "axe-dark", "edge-light", "edge-dark"];
/** The running app's Dock icon (at most 128 pt), and its picture in Settings. */
export const APP_ICON_SIZE = 512;
export const APP_ICON_PREVIEW_SIZE = 64;
export const FAVICON_SIZES = [16, 24, 32, 48, 64];
export const APPLE_ICON_SIZE = 180;
/** The flat Porcelain tile (web/app/icon.svg): blade on body, rx 112/512, a hairline rim. */
export const TILE_BODY = [0xf4, 0xf4, 0xf4];
export const TILE_BLADE = [0x20, 0x20, 0x20];
export const TILE_RIM = [0xd8, 0xd8, 0xd8];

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

/** A rounded rectangle (w x h, corner radius r). */
function roundedSquareRect(x0, y0, w, h, r) {
  const pts = [];
  const corners = [
    [x0 + w - r, y0 + r, -Math.PI / 2],
    [x0 + w - r, y0 + h - r, 0],
    [x0 + r, y0 + h - r, Math.PI / 2],
    [x0 + r, y0 + r, Math.PI],
  ];
  for (const [cx, cy, a0] of corners)
    for (let k = 0; k <= 90; k++) {
      const a = a0 + (k / 90) * (Math.PI / 2);
      pts.push([cx + r * Math.cos(a), cy + r * Math.sin(a)]);
    }
  return pts;
}

/** A superellipse |x - cx|^n + |y - cy|^n = a^n as a polygon. */
function superellipse(cx, cy, a, n) {
  return Array.from({ length: 1024 }, (_, k) => {
    const t = (k * Math.PI) / 512;
    const c = Math.cos(t);
    const s = Math.sin(t);
    return [cx + a * Math.sign(c) * Math.abs(c) ** (2 / n), cy + a * Math.sign(s) * Math.abs(s) ** (2 / n)];
  });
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

/** The flat tile: the blade on a rounded (with a hairline rim) or, for iOS, full square body. */
export function tilePixels(size, glyph, rounded) {
  const body = rounded ? rasterize(size, [roundedSquare(0, 0, size, (size * 112) / 512)]) : null;
  // The rim: 8/512 of the side, at least 3/4 px so it shows at 16 px.
  const w = Math.max(0.75, size / 64);
  const inner = rounded ? rasterize(size, [roundedSquare(w, w, size - 2 * w, (size * 112) / 512 - w)]) : null;
  const s = size / 512;
  const blade = rasterize(
    size,
    glyph.map((p) => p.map(([x, y]) => [x * s, y * s])),
  );
  const rgba = new Uint8Array(size * size * 4);
  for (let i = 0; i < size * size; i++) {
    const a = body ? body[i] : 1;
    const r = body ? Math.max(0, a - inner[i]) : 0;
    const m = Math.min(blade[i], a);
    // Rim, then blade, over the body; the colour unpremultiplied by the body's alpha.
    for (let j = 0; j < 3; j++) {
      const under = a > 0 ? TILE_BODY[j] + (TILE_RIM[j] - TILE_BODY[j]) * (r / a) : 0;
      rgba[i * 4 + j] = a > 0 ? Math.round(under + (TILE_BLADE[j] - under) * (m / a)) : 0;
    }
    rgba[i * 4 + 3] = Math.round(255 * a);
  }
  return rgba;
}

// ---- Porcelain (task 4217) -----------------------------------------------
//
// Both apps' Dock art comes from the Dark Graphite Dock art and the vector
// mark, at 1024 px. The blade layer is the art's own sculpted silver blades,
// cut out by the vector mark (mapped onto the art, widened to keep the rim);
// the body is the art's with the blades filled in from around them.
// - Light Porcelain (Axe as built). An off-white body (light at the top, a little
//   darker at the bottom, a fine grain), a hairline rim, and the blades
//   turned dark graphite (their shading kept) over a soft shadow.
// - Dark Porcelain (Axe Edge as built). The dark body with the same grain.
// - Axe Edge, in both: the blades a little smaller and higher, and a dark
//   glass EDGE pill below.

/** The art's 1024 px canvas, and where the 512 px mark sits on it. */
const ART_SIZE = 1024;
const MARK_SCALE = 602 / (443.5845 - 68.4155);
/** Axe Edge: the blades' scale and lift, and the pill (px at 1024). */
const EDGE_BLADES = { scale: 0.9, lift: 44 };
/** The art's body: a superellipse (|x|^n + |y|^n = a^n) about its centre. */
const ART_BODY = { a: 412, n: 4.8 };
const EDGE_PILL = { cx: 512, cy: 836, w: 264, h: 84, border: 3, cap: 32, track: 0.55 };
const PILL_FILL = [0x26, 0x26, 0x26];
const PILL_LINE = [0x52, 0x52, 0x52];
const PILL_TEXT = [0xed, 0xed, 0xed];

/** A deterministic grain in -0.5..0.5 (an integer hash of the pixel). */
function grain(x, y) {
  let h = (Math.imul(x, 374761393) + Math.imul(y, 668265263)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return (((h ^ (h >>> 16)) >>> 0) % 1024) / 1023 - 0.5;
}

/** A box blur (radius r, three passes: close to a Gaussian) of a size x size plane. */
function blur(size, plane, r) {
  let a = Float64Array.from(plane);
  let b = new Float64Array(a.length);
  const pass = (src, dst, horizontal) => {
    for (let line = 0; line < size; line++) {
      let sum = 0;
      const at = (i) => src[horizontal ? line * size + Math.min(size - 1, Math.max(0, i)) : Math.min(size - 1, Math.max(0, i)) * size + line];
      for (let i = -r; i <= r; i++) sum += at(i);
      for (let i = 0; i < size; i++) {
        dst[horizontal ? line * size + i : i * size + line] = sum / (2 * r + 1);
        sum += at(i + r + 1) - at(i - r);
      }
    }
  };
  for (let k = 0; k < 3; k++) {
    pass(a, b, true);
    pass(b, a, false);
  }
  return a;
}

/** The largest value within r px (a square window) of each pixel. */
function dilate(size, plane, r) {
  const tmp = new Float32Array(plane.length);
  const out = new Float32Array(plane.length);
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      let m = 0;
      for (let i = Math.max(0, x - r); i <= Math.min(size - 1, x + r); i++) m = Math.max(m, plane[y * size + i]);
      tmp[y * size + x] = m;
    }
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      let m = 0;
      for (let i = Math.max(0, y - r); i <= Math.min(size - 1, y + r); i++) m = Math.max(m, tmp[i * size + x]);
      out[y * size + x] = m;
    }
  return out;
}

/** Bilinear sample of a plane (or of channel `c` of RGBA) at (x, y), 0 outside. */
function sample(size, plane, x, y, stride = 1, c = 0) {
  const x0 = Math.floor(x - 0.5);
  const y0 = Math.floor(y - 0.5);
  const fx = x - 0.5 - x0;
  const fy = y - 0.5 - y0;
  const v = (i, j) => (i < 0 || j < 0 || i >= size || j >= size ? 0 : plane[(j * size + i) * stride + c]);
  return (v(x0, y0) * (1 - fx) + v(x0 + 1, y0) * fx) * (1 - fy) + (v(x0, y0 + 1) * (1 - fx) + v(x0 + 1, y0 + 1) * fx) * fy;
}

/** A thick elliptical arc from angle a0 to a1 (radians, y down). */
function arc(cx, cy, rx, ry, w, a0, a1) {
  const n = 48;
  const outer = [];
  const inner = [];
  for (let k = 0; k <= n; k++) {
    const a = a0 + ((a1 - a0) * k) / n;
    outer.push([cx + rx * Math.cos(a), cy + ry * Math.sin(a)]);
    inner.push([cx + (rx - w) * Math.cos(a), cy + (ry - w) * Math.sin(a)]);
  }
  return [...outer, ...inner.reverse()];
}

const rect = (x0, y0, x1, y1) => [
  [x0, y0],
  [x1, y0],
  [x1, y1],
  [x0, y1],
];

/** "EDGE" in tracked caps, as polygons: cap height h, top-left at (x, y); returns [polys, width]. */
export function edgeWord(x, y, h, track) {
  const w = 0.17 * h;
  const polys = [];
  const letter = {
    E: (x0) => {
      const r = x0 + 0.6 * h;
      polys.push(rect(x0, y, x0 + w, y + h), rect(x0 + w, y, r, y + w), rect(x0 + w, y + (h - w) / 2, r - 0.06 * h, y + (h + w) / 2), rect(x0 + w, y + h - w, r, y + h));
      return 0.6 * h;
    },
    D: (x0) => {
      // A stem, straight runs, and a bowl: half an ellipse.
      const width = 0.7 * h;
      const rx = 0.42 * h;
      const cx = x0 + width - rx;
      polys.push(rect(x0, y, x0 + w, y + h), rect(x0 + w, y, cx, y + w), rect(x0 + w, y + h - w, cx, y + h));
      polys.push(arc(cx, y + h / 2, rx, h / 2, w, -Math.PI / 2, Math.PI / 2));
      return width;
    },
    G: (x0) => {
      const width = 0.76 * h;
      const cx = x0 + width / 2;
      const cy = y + h / 2;
      polys.push(arc(cx, cy, width / 2, h / 2, w, 0, (Math.PI * 7) / 4));
      polys.push(rect(cx + 0.02 * h, cy - w / 2 + 0.04 * h, cx + width / 2, cy + w / 2 + 0.04 * h));
      polys.push(rect(cx + width / 2 - w, cy, cx + width / 2, cy + 0.3 * h));
      return width;
    },
  };
  let at = x;
  [..."EDGE"].forEach((c, k) => {
    if (k) at += track * h;
    at += letter[c](at);
  });
  // One winding for every part, so overlaps add up (nonzero) and never cancel.
  const area = (p) => p.reduce((a, [x0, y0], k) => a + x0 * p[(k + 1) % p.length][1] - p[(k + 1) % p.length][0] * y0, 0);
  return [polys.map((p) => (area(p) < 0 ? [...p].reverse() : p)), at - x];
}

/** The two apps' 1024 px Dock art, light and dark (`APP_ICONS`), from the Dark Graphite Dock art and the mark. */
export function porcelainArt(dock, glyph) {
  const n = ART_SIZE;
  if (dock.w !== n || dock.h !== n) throw new Error(`Dock art: ${dock.w}x${dock.h}, not ${n} px`);
  const px = dock.px;
  const blades = dilate(n, rasterize(n, glyph.map((p) => p.map(([x, y]) => [n / 2 + (x - 256) * MARK_SCALE, n / 2 + (y - 256) * MARK_SCALE]))), 2);
  const inside = new Float64Array(n * n);
  for (let i = 0; i < n * n; i++) inside[i] = px[i * 4 + 3] === 255 ? 1 : 0;
  // The blades with the shading they cast on the body around them.
  const halo = blur(n, dilate(n, blades, 18), 6).map((v) => (v < 1e-3 ? 0 : Math.min(1, v * 1.5)));
  // The body under them, its colour from around them.
  const keep = inside.map((v, i) => v * (1 - halo[i]));
  const den = blur(n, keep, 40);
  const body = [0, 1, 2].map((c) => {
    const num = blur(n, keep.map((v, i) => v * px[i * 4 + c]), 40);
    return num.map((v, i) => (halo[i] > 0 && den[i] > 1e-3 ? v / den[i] : px[i * 4 + c]));
  });
  // Axe's body is drawn anew (anti-aliased; the art's edge is dark).
  const shape = rasterize(n, [superellipse(n / 2, n / 2, ART_BODY.a, ART_BODY.n)]);
  const rimIn = rasterize(n, [superellipse(n / 2, n / 2, ART_BODY.a - 2.5, ART_BODY.n)]);
  const shadow = blur(n, blades, 10);
  const top = n / 2 - ART_BODY.a;
  const bottom = n / 2 + ART_BODY.a;

  const plain = { scale: 1, lift: 0 };
  const capsule = rasterize(n, [roundedSquareRect(EDGE_PILL.cx - EDGE_PILL.w / 2, EDGE_PILL.cy - EDGE_PILL.h / 2, EDGE_PILL.w, EDGE_PILL.h, EDGE_PILL.h / 2)]);
  const { border } = EDGE_PILL;
  const capsuleIn = rasterize(n, [
    roundedSquareRect(EDGE_PILL.cx - EDGE_PILL.w / 2 + border, EDGE_PILL.cy - EDGE_PILL.h / 2 + border, EDGE_PILL.w - 2 * border, EDGE_PILL.h - 2 * border, EDGE_PILL.h / 2 - border),
  ]);
  const [, wordW] = edgeWord(0, 0, EDGE_PILL.cap, EDGE_PILL.track);
  const word = rasterize(n, edgeWord(EDGE_PILL.cx - wordW / 2, EDGE_PILL.cy - EDGE_PILL.cap / 2, EDGE_PILL.cap, EDGE_PILL.track)[0]);
  /** Channel `j` of pixel `i` with the pill over it. */
  const pilled = (v, i, j) => {
    const fill = PILL_LINE[j] + (PILL_FILL[j] - PILL_LINE[j]) * capsuleIn[i];
    v = v * (1 - capsule[i]) + fill * capsule[i];
    return v * (1 - word[i]) + PILL_TEXT[j] * word[i];
  };
  const byte = (v) => Math.round(Math.min(255, Math.max(0, v)));

  /** Light Porcelain, over the art's soft shadow. */
  const light = (at, pill) => {
    const out = new Uint8Array(n * n * 4);
    for (let y = 0; y < n; y++)
      for (let x = 0; x < n; x++) {
        const i = y * n + x;
        const o = i * 4;
        // Black; at the edge of the art's body, as dark as the shadow just outside it.
        const under = inside[i] ? 0.13 : Math.min(0.13, px[o + 3] / 255);
        const cov = shape[i];
        if (cov === 0) {
          out[o + 3] = Math.round(255 * under);
          continue;
        }
        // Where this pixel is on the unmoved blades.
        const sx = n / 2 + (x + 0.5 - n / 2) / at.scale;
        const sy = n / 2 + (y + 0.5 - n / 2 + at.lift) / at.scale;
        const t = Math.min(1, Math.max(0, (y - top) / (bottom - top)));
        let base = 0xfa - 0x0e * t + 1.6 * grain(x, y);
        base = base + (0xd8 - base) * (cov - rimIn[i]);
        base *= 1 - 0.16 * sample(n, shadow, sx, sy - 10);
        const a = sample(n, blades, sx, sy);
        const l = (sample(n, px, sx, sy, 4, 0) + sample(n, px, sx, sy, 4, 1) + sample(n, px, sx, sy, 4, 2)) / 3;
        const k = Math.min(1, Math.max(0, (l - 0x48) / (0xe0 - 0x48)));
        const blade = [0x1e + 0x3c * k, 0x1e + 0x3c * k, 0x21 + 0x3c * k];
        const alpha = cov + under * (1 - cov);
        for (let j = 0; j < 3; j++) {
          const v = base * (1 - a) + blade[j] * a;
          out[o + j] = byte(((pill ? pilled(v, i, j) : v) * cov) / alpha);
        }
        out[o + 3] = Math.round(255 * alpha);
      }
    return { w: n, h: n, px: out };
  };

  /** Dark Porcelain: the art's body, edge and shadow. */
  const dark = (at, pill) => {
    const out = new Uint8Array(n * n * 4);
    for (let y = 0; y < n; y++)
      for (let x = 0; x < n; x++) {
        const i = y * n + x;
        const o = i * 4;
        if (!inside[i]) {
          for (let j = 0; j < 4; j++) out[o + j] = px[o + j];
          continue;
        }
        const g = grain(x, y);
        const sx = n / 2 + (x + 0.5 - n / 2) / at.scale;
        const sy = n / 2 + (y + 0.5 - n / 2 + at.lift) / at.scale;
        const ea = sample(n, halo, sx, sy);
        for (let j = 0; j < 3; j++) {
          let v = body[j][i] + 1.6 * g;
          if (ea > 0) v = v * (1 - ea) + sample(n, px, sx, sy, 4, j) * ea;
          out[o + j] = byte(pill ? pilled(v, i, j) : v);
        }
        out[o + 3] = 255;
      }
    return { w: n, h: n, px: out };
  };
  return { "axe-light": light(plain, false), "axe-dark": dark(plain, false), "edge-light": light(EDGE_BLADES, true), "edge-dark": dark(EDGE_BLADES, true) };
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
  const src = porcelainArt(decodePng(readFileSync(art.dock)), glyph);
  const cache = new Map();
  const artPng = (k, n) => cache.get(`${k}${n}`) ?? cache.set(`${k}${n}`, png(n, resample(src[k], n))).get(`${k}${n}`);
  const files = new Map();
  files.set("desktop/build/icon.icns", icns(ICNS_TYPES.map(([type, n]) => [type, artPng("axe-light", n)])));
  files.set("desktop/build/icon-edge.icns", icns(ICNS_TYPES.map(([type, n]) => [type, artPng("edge-dark", n)])));
  files.set("desktop/build/icon.ico", ico(ICO_SIZES.map((n) => [n, artPng("axe-light", n)])));
  for (const n of PNG_SIZES) files.set(`desktop/build/icons/${n}x${n}.png`, artPng("axe-light", n));
  for (const name of APP_ICONS) {
    files.set(`desktop/build/app-icons/${name}.png`, artPng(name, APP_ICON_SIZE));
    files.set(`desktop/build/app-icons/${name}-preview.png`, artPng(name, APP_ICON_PREVIEW_SIZE));
  }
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
