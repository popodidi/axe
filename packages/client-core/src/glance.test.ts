import { describe, expect, it } from "vitest";
import { glanceAge, glanceSizes, MAX_GLANCE_BYTES, MAX_PICTURE_BYTES, MAX_PICTURE_SIDE, readGlance, tilePicture, utf8Bytes, type Glance } from "./glance";
import rules from "./glance-rules.json";
import { TILE_ROOM, tileBlocksFor, tileOf, trendPoints, type TileBlock, type TileLook, type TilePart } from "./tile";
import { PIN_SIZES } from "./pins";
import { pinSizeToTileSize } from "./widget-contract";

const T = "2026-12-28T09:00:00Z";
const read = (blocks: unknown[], more = {}): Glance => readGlance(JSON.stringify({ updated_at: T, blocks, ...more }))!;
const sha = (c: string) => c.repeat(64);
const picture = { type: "picture", light: { image: `blob:${sha("a")}`, alt: "Busy hours, light" }, dark: { image: `blob:${sha("b")}`, alt: "Busy hours, dark" } };
const sales = {
  type: "stats",
  items: [
    { label: "+12% this week", value: "$4,820", trend: [3, 5, 4, 8] },
    { label: "schools paid", value: 31 },
  ],
};

const part = (p: TilePart): string => {
  switch (p.type) {
    case "stats":
      return p.items.map((i) => `${i.value} ${i.label}`).join(", ");
    case "bar":
      return `${p.bar.label} ${p.bar.text}`;
    case "row":
      return `${p.title}: ${p.end}`;
    case "text":
      return `${p.mark ? "! " : ""}${p.text} (${p.lines})`;
    case "log":
      return p.lines.join(" / ");
    case "trend":
    case "picture":
      return `${p.type} ${p.height}`;
    default:
      return p.type;
  }
};
const show = ({ side, parts }: TileLook) => [...(side ? [`beside: ${side.type}`] : []), ...parts.map(part)];
const sizes = (blocks: readonly TileBlock[]) => (["small", "wide", "large"] as const).map((size) => show(tileOf(blocks, size)));

describe("a glance doc", () => {
  it("has the limits `axe widget` tells", () => {
    expect([rules.maxBytes, rules.maxPictureBytes, rules.maxPictureSide]).toEqual([MAX_GLANCE_BYTES, MAX_PICTURE_BYTES, MAX_PICTURE_SIDE]);
  });

  it.each(rules.cases)("$name", (c) => {
    const g = readGlance(JSON.stringify(c.doc));
    expect(g?.blocks.map((b) => b.type) ?? null).toEqual(c.blocks);
    if ("sizes" in c && c.sizes !== undefined) {
      const gotSizes = g?.sizes
        ? Object.fromEntries(Object.entries(g.sizes).map(([k, v]) => [pinSizeToTileSize(k as (typeof PIN_SIZES)[number]), v!.map((b) => b.type)]))
        : null;
      expect(gotSizes).toEqual(c.sizes);
    }
  });

  it("is not there, no JSON, or too large", () => {
    for (const content of [undefined, "", "null", "{", "<h1>Hi</h1>"]) expect(readGlance(content)).toBeNull();
    const of = (n: number) => {
      const empty = JSON.stringify({ updated_at: T, blocks: [], pad: "" });
      return empty.replace('"pad":""', `"pad":"${"x".repeat(n - empty.length)}"`);
    };
    expect(readGlance(of(MAX_GLANCE_BYTES))).not.toBeNull();
    expect(readGlance(of(MAX_GLANCE_BYTES + 1))).toBeNull();
    // Counted in bytes, not letters.
    expect(utf8Bytes("aé€😀")).toBe(1 + 2 + 3 + 4);
    expect(readGlance(JSON.stringify({ updated_at: T, blocks: [], pad: "€".repeat(6000) }))).toBeNull();
  });

  it("is cut where it is too much, and keeps nothing that is not seen", () => {
    const g = read([
      { type: "stats", items: Array.from({ length: 9 }, (_, i) => ({ label: `n${i}`, value: i, trend: Array.from({ length: 90 }, (_, n) => n) })) },
      { type: "list", rows: Array.from({ length: 40 }, (_, i) => ({ title: `r${i} ${"x".repeat(200)}`, href: "https://example.com", action: { open: "task:1" } })) },
      { type: "text", text: "a\u202eb\u0000c\nd" },
      { type: "log", text: Array.from({ length: 50 }, (_, i) => `line ${i}`).join("\n") },
    ]);
    const [stats, list, text, log] = g.blocks;
    expect(stats!.type === "stats" && [stats!.items.length, stats!.items[0]!.trend![0], stats!.items[0]!.trend!.length]).toEqual([4, 30, 60]);
    expect(list!.type === "list" && [list!.rows.length, [...list!.rows[0]!.title].length]).toEqual([10, 80]);
    expect(JSON.stringify(list)).not.toMatch(/example|action|href/);
    expect(text).toMatchObject({ text: "abc\nd" });
    expect(log!.type === "log" && [log!.text.split("\n").length, log!.text.split("\n")[0]]).toEqual([20, "line 30"]);
  });

  it("says how old it is only once it is stale", () => {
    const at = Date.parse(T);
    const g = read([sales], { stale_after: "1h" });
    expect(glanceAge(g, at + 3_600_000)).toBe("");
    expect(glanceAge(g, at + 7_300_000)).toBe("2h old");
    expect(glanceAge(g, at - 1000)).toBe("");
    expect(glanceAge(read([sales]), at + 1e10)).toBe("");
  });
});

describe("a bot-made widget's tile, small, wide and large", () => {
  const cases: [string, unknown[], string[][]][] = [
    ["a number", [{ type: "stats", items: [{ label: "median", value: "0.4 s" }] }], [["0.4 s median"], ["0.4 s median"], ["0.4 s median"]]],
    ["a number with a line", [sales], [["$4,820 +12% this week"], ["beside: trend", "$4,820 +12% this week"], ["$4,820 +12% this week, 31 schools paid", "trend 92"]]],
    ["a bar", [{ type: "bars", items: [{ label: "Disk", percent: 72 }, { label: "CPU", percent: 5 }, { label: "RAM", percent: 9 }] }], [["Disk 72%"], ["Disk 72%", "CPU 5%"], ["Disk 72%", "CPU 5%", "RAM 9%"]]],
    ["text", [{ type: "text", text: "Friday\n2 fixes left" }], [["Friday\n2 fixes left (2)"], ["Friday\n2 fixes left (2)"], ["Friday\n2 fixes left (2)"]]],
    ["rows", [{ type: "list", rows: [{ title: "payments", state: "failed 09:12", tone: "failed" }, { title: "web" }, { title: "worker" }] }], [["payments: failed 09:12"], ["payments: failed 09:12", "web: "], ["payments: failed 09:12", "web: ", "worker: "]]],
    ["a notice", [{ type: "notice", text: "No backup today" }], [["! No backup today (2)"], ["! No backup today (1)"], ["! No backup today (1)"]]],
    ["the last lines of a log", [{ type: "log", text: "a\nb\nc\nd" }], [["c / d"], ["c / d"], ["a / b / c / d"]]],
    ["a picture, not in a small one", [picture], [[], ["beside: picture"], ["picture 137"]]],
    ["what follows a line, before the line is higher", [sales, { type: "list", rows: [{ title: "web" }, { title: "mail" }, { title: "api" }] }], [["$4,820 +12% this week"], ["beside: trend", "$4,820 +12% this week"], ["$4,820 +12% this week, 31 schools paid", "trend 39", "web: ", "mail: "]]],
    ["a picture before a number", [picture, sales], [["$4,820 +12% this week"], ["beside: picture", "$4,820 +12% this week"], ["picture 84", "$4,820 +12% this week, 31 schools paid"]]],
    ["a picture after a number", [{ type: "stats", items: [{ label: "today", value: 214 }] }, picture], [["214 today"], ["214 today"], ["214 today", "picture 92"]]],
    ["a type it does not know, and the next one", [{ type: "map" }, { type: "text", text: "Friday" }], [["Friday (1)"], ["Friday (1)"], ["Friday (1)"]]],
  ];
  it.each(cases)("%s", (_, blocks, expected) => {
    expect(sizes(read(blocks).blocks)).toEqual(expected);
  });

  it("never takes more than its room", () => {
    const used = (p: TilePart) => (p.type === "log" ? 18 * p.lines.length : "height" in p ? p.height : p.type === "text" ? 22.5 * p.lines : p.type === "stats" ? 45 : 22.5);
    for (const [, blocks] of cases)
      for (const size of PIN_SIZES) expect(tileOf(read([...blocks, ...blocks]).blocks, size).parts.reduce((n, p) => n + used(p), 0)).toBeLessThanOrEqual(TILE_ROOM[size]);
  });

  it("renders 2x1 and 2x2 tiles with 2-col stat caps and trends", () => {
    const threeStats = {
      type: "stats",
      items: [
        { label: "a", value: 1 },
        { label: "b", value: 2 },
        { label: "c", value: 3 },
      ],
    };
    expect(show(tileOf(read([threeStats]).blocks, "2x1"))).toEqual(["1 a, 2 b"]);
    expect(show(tileOf(read([threeStats]).blocks, "2x2"))).toEqual(["1 a, 2 b"]);
    expect(show(tileOf(read([threeStats]).blocks, "wide"))).toEqual(["1 a, 2 b, 3 c"]);
    expect(show(tileOf(read([sales]).blocks, "2x1"))).toEqual(["beside: trend", "$4,820 +12% this week"]);
    expect(show(tileOf(read([sales]).blocks, "2x2"))).toEqual(["$4,820 +12% this week, 31 schools paid", "trend 92"]);
  });

  it("picks per-size blocks with fallback to blocks", () => {
    const g = readGlance(
      JSON.stringify({
        updated_at: T,
        blocks: [{ type: "text", text: "default" }],
        sizes: {
          "2x1": [{ type: "text", text: "medium" }],
          "2x2": [sales],
        },
      }),
    )!;
    expect(tileBlocksFor(g, "small")).toEqual(g.blocks);
    expect(tileBlocksFor(g, "2x1")).toEqual(g.sizes!["2x1"]);
    expect(tileBlocksFor(g, "2x2")).toEqual(g.sizes!["2x2"]);
    expect(tileBlocksFor(g, "wide")).toEqual(g.blocks);
  });

  it("offers a larger size only where it shows more, or what manifest/sizes declare", () => {
    expect(glanceSizes(null)).toEqual(["small"]);
    expect(glanceSizes(read([]))).toEqual(["small"]);
    expect(glanceSizes(read([{ type: "map" }]))).toEqual(["small"]);
    expect(glanceSizes(read([{ type: "text", text: "Friday" }]))).toEqual(["small", "2x1", "wide"]);
    for (const more of [sales, picture]) expect(glanceSizes(read([more]))).toEqual(PIN_SIZES);

    // manifest.tileSizes filters to declared sizes in canonical order that have content.
    expect(glanceSizes(read([sales]), ["3x1", "2x1"])).toEqual(["2x1", "wide"]);
    expect(glanceSizes(read([picture]), ["1x1", "2x2"])).toEqual(["2x2"]);
    expect(glanceSizes(read([]), ["2x1", "2x2"])).toEqual(["small"]);

    // sizes-only glance doc exposes only its declared sizes.
    const sizedOnly = readGlance(
      JSON.stringify({
        updated_at: T,
        sizes: {
          "2x1": [{ type: "text", text: "short" }],
          "2x2": [sales],
        },
      }),
    )!;
    expect(glanceSizes(sizedOnly)).toEqual(["2x1", "2x2"]);
    expect(glanceSizes(sizedOnly, ["1x1", "2x1", "2x2"])).toEqual(["2x1", "2x2"]);
  });

  it("draws a line in its place, also a flat one and one of very large numbers", () => {
    expect(trendPoints([0, 10, 5], 104, 54, 2)).toEqual([[2, 52], [52, 2], [102, 27]]);
    expect(trendPoints([7, 7], 104, 54, 2)).toEqual([[2, 27], [102, 27]]);
    expect(trendPoints([-Number.MAX_VALUE, Number.MAX_VALUE], 104, 54, 2)).toEqual([[2, 52], [102, 2]]);
  });
});

describe("a tile's picture", () => {
  const u32 = (n: number) => [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
  const chunk = (type: string, data: number[]) => [...u32(data.length), ...[...type].map((c) => c.charCodeAt(0)), ...data, 0, 0, 0, 0];
  const png = (w: number, h: number, ...before: number[][]) => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...chunk("IHDR", [...u32(w), ...u32(h), 8, 6, 0, 0, 0]), ...before.flat(), ...chunk("IDAT", [1, 2, 3])]);
  const jpeg = (w: number, h: number) => new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 4, 1, 2, 0xff, 0xc4, 0, 3, 9, 0xff, 0xff, 0xc2, 0, 11, 8, h >> 8, h & 255, w >> 8, w & 255, 1, 1, 0x11, 0]);

  it("is a still PNG or JPEG of a size a phone can hold", () => {
    expect(tilePicture(png(1100, 435))).toEqual({ width: 1100, height: 435 });
    expect(tilePicture(jpeg(1100, 435))).toEqual({ width: 1100, height: 435 });
    expect(tilePicture(png(2001, 10))).toBeNull();
    expect(tilePicture(jpeg(10, 60_000))).toBeNull();
    expect(tilePicture(png(0, 10))).toBeNull();
    expect(tilePicture(png(10, 10, chunk("tEXt", [1]), chunk("acTL", [0])))).toBeNull();
    for (const s of ["GIF89a", "<svg onload='x'/>", "<html>", "", "\u00ff\u00d8"]) expect(tilePicture(new Uint8Array([...s].map((c) => c.charCodeAt(0))))).toBeNull();
    const large = new Uint8Array(MAX_PICTURE_BYTES + 1);
    large.set(png(10, 10));
    expect(tilePicture(large)).toBeNull();
    expect(tilePicture(png(10, 10).slice(0, 34))).toBeNull();
  });
});
