/**
 * What a picture is, and its bytes without what else a camera writes into it:
 * the place, the camera, the time, a small second picture. The picture itself is
 * not touched, so nothing is lost but that; which way up it stands stays.
 */
export type Kind = "jpeg" | "png" | "webp" | "gif" | "other";

const ascii = (b: Uint8Array, at: number, n: number) => String.fromCharCode(...b.subarray(at, at + n));
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
/** Pictures in the container films have too: iPhones write HEIC, some others AVIF. */
const BOXED = /^(heic|heix|heim|heis|hevc|hevx|mif1|msf1|avif|avis)$/;

/** By the first bytes; null: no picture this knows. "other": one that has to be turned into a JPEG. */
export function pictureKind(head: Uint8Array): Kind | null {
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return "jpeg";
  if (PNG.every((x, i) => head[i] === x)) return "png";
  if (ascii(head, 0, 4) === "RIFF" && ascii(head, 8, 4) === "WEBP") return "webp";
  if (/^GIF8[79]a$/.test(ascii(head, 0, 6))) return "gif";
  return ascii(head, 4, 4) === "ftyp" && BOXED.test(ascii(head, 8, 4)) ? "other" : null;
}

/** The clean bytes; null where the file is damaged, so that nothing unread goes along. */
export function cleaned(kind: "jpeg" | "png" | "webp", b: Uint8Array): Uint8Array | null {
  const parts = { jpeg, png, webp }[kind](b);
  if (!parts) return null;
  const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    all.set(p, at);
    at += p.length;
  }
  return all;
}

const view = (b: Uint8Array) => new DataView(b.buffer, b.byteOffset, b.byteLength);

const [SOI, EOI, SOS, TEM, APP0, APP1, APP2, APP14, APP15, COM] = [0xd8, 0xd9, 0xda, 0x01, 0xe0, 0xe1, 0xe2, 0xee, 0xef, 0xfe];
const restart = (m: number) => m >= 0xd0 && m <= 0xd7;

function jpeg(b: Uint8Array): Uint8Array[] | null {
  const v = view(b);
  const parts: Uint8Array[] = [];
  let turned = 1;
  let at = 2;
  while (at + 1 < b.length) {
    if (b[at] !== 0xff) return null;
    const marker = b[at + 1]!;
    // Any number of these may stand before a marker.
    if (marker === 0xff) {
      at++;
      continue;
    }
    if (marker === EOI) {
      // What follows is a second picture, or the film of a moving one.
      const exif = turned > 1 ? [upright(turned)] : [];
      return [new Uint8Array([0xff, SOI]), ...exif, ...parts, new Uint8Array([0xff, EOI])];
    }
    if (marker === TEM || restart(marker)) {
      parts.push(b.subarray(at, at + 2));
      at += 2;
      continue;
    }
    if (at + 4 > b.length) return null;
    const end = at + 2 + v.getUint16(at + 2);
    if (end > b.length || end < at + 4) return null;
    const extra = (marker >= APP0 && marker <= APP15) || marker === COM;
    // The colours need these: JFIF, the colour profile, and Adobe's note on how they are stored.
    const needed = (marker === APP0 && ascii(b, at + 4, 4) === "JFIF") || (marker === APP2 && ascii(b, at + 4, 11) === "ICC_PROFILE") || marker === APP14;
    if (marker === APP1 && ascii(b, at + 4, 4) === "Exif") turned = orientation(b.subarray(at + 10, end)) ?? turned;
    if (!extra || needed) parts.push(b.subarray(at, end));
    at = end;
    if (marker !== SOS) continue;
    // The picture's own data, up to the next marker.
    const from = at;
    for (;;) {
      at = b.indexOf(0xff, at);
      if (at < 0 || at + 1 >= b.length) return null;
      const next = b[at + 1]!;
      if (next !== 0 && !restart(next)) break;
      at += 2;
    }
    parts.push(b.subarray(from, at));
  }
  return null;
}

/** Which way up, 1 to 8, as the camera's note has it. */
function orientation(tiff: Uint8Array): number | null {
  if (tiff.length < 14) return null;
  const v = view(tiff);
  const little = ascii(tiff, 0, 2) === "II";
  const first = v.getUint32(4, little);
  if (first + 2 > tiff.length) return null;
  const count = v.getUint16(first, little);
  for (let i = 0; i < count; i++) {
    const at = first + 2 + i * 12;
    if (at + 12 > tiff.length) return null;
    if (v.getUint16(at, little) !== 0x0112) continue;
    const o = v.getUint16(at + 8, little);
    return o >= 1 && o <= 8 ? o : null;
  }
  return null;
}

/** A camera's note that says which way up and nothing else. */
const upright = (o: number) =>
  new Uint8Array([0xff, APP1, 0, 34, ...[..."Exif\0\0MM\0*"].map((c) => c.charCodeAt(0)), 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, o, 0, 0, 0, 0, 0, 0]);

const PNG_EXTRA = new Set(["eXIf", "tEXt", "zTXt", "iTXt", "tIME"]);

function png(b: Uint8Array): Uint8Array[] | null {
  const v = view(b);
  const parts = [b.subarray(0, 8)];
  for (let at = 8; at + 12 <= b.length; ) {
    const end = at + 12 + v.getUint32(at);
    if (end > b.length) return null;
    const type = ascii(b, at + 4, 4);
    if (!PNG_EXTRA.has(type)) parts.push(b.subarray(at, end));
    if (type === "IEND") return parts;
    at = end;
  }
  return null;
}

function webp(b: Uint8Array): Uint8Array[] | null {
  const v = view(b);
  const stop = Math.min(b.length, 8 + v.getUint32(4, true));
  const parts: Uint8Array[] = [];
  for (let at = 12; at + 8 <= stop; ) {
    const size = v.getUint32(at + 4, true);
    if (at + 8 + size > stop) return null;
    const end = Math.min(stop, at + 8 + size + (size % 2));
    const type = ascii(b, at, 4);
    const part = b.slice(at, end);
    // It says which other parts there are.
    if (type === "VP8X") part[8]! &= ~0x0c;
    if (type !== "EXIF" && type !== "XMP ") parts.push(part);
    at = end;
  }
  if (!parts.length) return null;
  const head = b.slice(0, 12);
  view(head).setUint32(4, 4 + parts.reduce((n, p) => n + p.length, 0), true);
  return [head, ...parts];
}
