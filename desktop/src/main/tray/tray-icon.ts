/**
 * The menu bar icon as a macOS Template image: black with alpha only, so
 * macOS tints it for a light or dark menu bar. Drawn here (anti-aliased by
 * supersampling) and encoded as PNG at 16 and 32 px for the 1x and 2x
 * representations: a ring with a dot when connected, the ring alone when
 * not, and a ring with a slash when something failed.
 */
import { deflateSync } from "node:zlib";
import type { TrayLook } from "./tray-menu";

const CRC = new Int32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c;
});

function crc32(buf: Buffer) {
  let c = -1;
  for (const b of buf) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function chunk(type: string, data: Buffer) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

/** An RGBA image as PNG. */
export function png(size: number, rgba: Uint8Array): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const rows = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) {
    rows[y * (size * 4 + 1)] = 0; // filter: none
    Buffer.from(rgba.buffer, rgba.byteOffset + y * size * 4, size * 4).copy(rows, y * (size * 4 + 1) + 1);
  }
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}

/** Coverage of the glyph at a point in a unit square (0..1). */
function inside(look: TrayLook, x: number, y: number) {
  const dx = x - 0.5;
  const dy = y - 0.5;
  const r = Math.hypot(dx, dy);
  if (r >= 0.31 && r <= 0.44) return true; // the ring
  if (look === "ok" && r <= 0.16) return true; // the dot
  // The slash, inside the ring, top right to bottom left.
  if (look === "failed" && r < 0.31 && Math.abs(dx + dy) <= 0.07) return true;
  return false;
}

/** The glyph's RGBA pixels at `size` px: black, alpha from coverage. */
export function trayPixels(look: TrayLook, size: number): Uint8Array {
  const out = new Uint8Array(size * size * 4);
  const ss = 4;
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      let hit = 0;
      for (let j = 0; j < ss; j++) for (let i = 0; i < ss; i++) if (inside(look, (x + (i + 0.5) / ss) / size, (y + (j + 0.5) / ss) / size)) hit++;
      out[(y * size + x) * 4 + 3] = Math.round((255 * hit) / (ss * ss));
    }
  return out;
}

/** The PNGs for the 1x (16 px) and 2x (32 px) representations. */
export function trayPngs(look: TrayLook) {
  return { x1: png(16, trayPixels(look, 16)), x2: png(32, trayPixels(look, 32)) };
}
