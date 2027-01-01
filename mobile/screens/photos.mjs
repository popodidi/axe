/**
 * Pictures for the walks: hills at two times of the day. Each says where it was
 * taken, as a phone's does, which the app must take out:
 *   node photos.mjs <folder>
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { crc32, deflateSync } from "node:zlib";

const [W, H] = [900, 1200];
const u32 = (n) => Buffer.from([n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]);
const chunk = (type, body) => {
  const data = Buffer.concat([Buffer.from(type), body]);
  return Buffer.concat([u32(body.length), data, u32(crc32(data))]);
};
/** Exif with a place and nothing else: 47° north, 8° east. */
const PLACE = Buffer.from(
  "4d4d002a00000008" + "0001" + "8825000400000001" + "0000001a" + "00000000" + // the place is at 26
    "0004" + "0001000200000002" + "4e000000" + "0002000500000003" + "00000050" + "0003000200000002" + "45000000" + "0004000500000003" + "00000068" + "00000000" +
    "0000002f00000001" + "0000001600000001" + "0000000000000001" + "0000000800000001" + "0000001e00000001" + "0000000000000001",
  "hex",
);

export function picture([top, low, sun, ...hills]) {
  const rows = Buffer.alloc(H * (1 + W * 3));
  for (let y = 0; y < H; y++)
    for (let x = 0; x < W; x++) {
      let c = top.map((v, i) => v + ((low[i] - v) * y) / H);
      if (Math.hypot(x - 640, y - 420) < 95) c = sun;
      hills.forEach((hill, n) => {
        if (y > 640 + n * 150 + 70 * Math.sin(x / (170 - n * 25) + n * 2)) c = hill;
      });
      for (let i = 0; i < 3; i++) rows[y * (1 + W * 3) + 1 + x * 3 + i] = c[i];
    }
  const head = Buffer.concat([u32(W), u32(H), Buffer.from([8, 2, 0, 0, 0])]);
  return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", head), chunk("eXIf", PLACE), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}

if (process.argv[1]?.endsWith("/photos.mjs")) {
  const folder = process.argv[2];
  mkdirSync(folder, { recursive: true });
  writeFileSync(`${folder}/morning.png`, picture([[120, 180, 220], [250, 225, 190], [255, 244, 210], [126, 160, 140], [84, 126, 104], [48, 88, 72]]));
  writeFileSync(`${folder}/evening.png`, picture([[48, 44, 96], [240, 140, 96], [255, 214, 150], [116, 74, 104], [78, 50, 84], [40, 28, 56]]));
}
