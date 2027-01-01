import { cleaned, pictureKind } from "./photo";

const text = (s: string) => [...s].map((c) => c.charCodeAt(0));
const has = (b: Uint8Array, s: string) => Buffer.from(b).includes(Buffer.from(s, "latin1"));
const u16 = (n: number) => [n >> 8, n & 255];
const u32 = (n: number) => [...u16(n >>> 16), ...u16(n & 0xffff)];

const part = (marker: number, body: number[]) => [0xff, marker, ...u16(body.length + 2), ...body];
/** A camera's note: which way up, the camera, and where it was, in degrees written out. */
const exif = (turned: number) => {
  const entry = (tag: number, type: number, n: number, value: number[]) => [...u16(tag), ...u16(type), ...u32(n), ...value];
  // The first list has 3 entries and ends at 50; the camera's name stands there, the place after it.
  const first = [...u16(3), ...entry(0x010f, 2, 8, u32(50)), ...entry(0x0112, 3, 1, [...u16(turned), 0, 0]), ...entry(0x8825, 4, 1, u32(58)), ...u32(0)];
  const place = [...u16(1), ...entry(0x001d, 2, 11, u32(76)), ...u32(0)];
  return part(0xe1, [...text("Exif\0\0MM\0*"), ...u32(8), ...first, ...text("CAMERA1\0"), ...place, ...text("N47.37 E8.5")]);
};
const tables = [...part(0xdb, [0, 1, 2, 3]), ...part(0xc0, [8, 0, 1, 0, 1])];
const scan = [...part(0xda, [1, 2]), 9, 0xff, 0, 8, 0xff, 0xd0, 7];
const jpeg = (...extra: number[][]) => new Uint8Array([0xff, 0xd8, ...extra.flat(), ...tables, ...scan, 0xff, 0xd9]);

test("a JPEG keeps its picture, its colours and which way up it stands, and loses the rest", () => {
  const jfif = part(0xe0, [...text("JFIF\0"), 1, 1]);
  const profile = part(0xe2, text("ICC_PROFILE\0colours"));
  const from = jpeg(jfif, exif(6), part(0xe1, text("http://ns.adobe.com/xap/1.0/\0GPSLatitude")), profile, part(0xed, text("Photoshop N47.37")), part(0xfe, text("at home")));
  const film = new Uint8Array([...from, ...text("ftypmp42 N47.37")]);
  expect(has(from, "N47.37")).toBe(true);
  const to = cleaned("jpeg", film)!;
  for (const gone of ["N47.37", "CAMERA1", "GPS", "at home", "ftyp"]) expect(has(to, gone)).toBe(false);
  const turned = [0xff, 0xe1, 0, 34, ...text("Exif\0\0MM\0*"), ...u32(8), ...u16(1), ...u16(0x0112), ...u16(3), ...u32(1), ...u16(6), 0, 0, ...u32(0)];
  expect([...to]).toEqual([...jpeg(turned, jfif, profile)]);
  // An upright one needs no note, and nothing is left to take out of a clean one.
  expect(cleaned("jpeg", jpeg(exif(1)))).toEqual(jpeg());
  expect(cleaned("jpeg", to)).toEqual(to);
});

test("a PNG and a WebP lose what is written beside the picture", () => {
  const chunk = (type: string, body: number[]) => [...u32(body.length), ...text(type), ...body, 1, 2, 3, 4];
  const png = (...extra: number[][]) => new Uint8Array([0x89, ...text("PNG\r\n\x1a\n"), ...chunk("IHDR", [1, 2]), ...extra.flat(), ...chunk("IDAT", [5]), ...chunk("IEND", [])]);
  expect(cleaned("png", png(chunk("eXIf", text("N47.37")), chunk("iTXt", text("N47.37")), chunk("iCCP", [3])))).toEqual(png(chunk("iCCP", [3])));

  const le = (n: number) => [...u32(n)].reverse();
  const piece = (type: string, body: number[]) => [...text(type), ...le(body.length), ...body, ...(body.length % 2 ? [0] : [])];
  const webp = (flags: number, ...rest: number[][]) => {
    const all = [...piece("VP8X", [flags, 0, 0, 0, 0, 0, 0, 0, 0, 0]), ...piece("VP8 ", [1, 2, 3]), ...rest.flat()];
    return new Uint8Array([...text("RIFF"), ...le(all.length + 4), ...text("WEBP"), ...all]);
  };
  expect(cleaned("webp", webp(0x1c, piece("EXIF", text("N47.37 E8.5")), piece("XMP ", text("N47.37"))))).toEqual(webp(0x10));
});

test("a picture that breaks off is not passed on as it is", () => {
  const whole = jpeg(exif(6));
  for (let n = 3; n < whole.length; n++) expect(cleaned("jpeg", whole.subarray(0, n))).toBeNull();
});

test("a picture is known by its first bytes, whatever it is called", () => {
  const heic = [0, 0, 0, 24, ...text("ftypheic")];
  expect([jpeg(), new Uint8Array(heic), new Uint8Array(text("GIF89a")), new Uint8Array(text("%PDF-1.7")), new Uint8Array(), new Uint8Array([0, 0, 0, 24, ...text("ftypmp42")])].map(pictureKind)).toEqual(["jpeg", "other", "gif", null, null, null]);
});
