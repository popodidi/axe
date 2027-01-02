/**
 * What a bot-made widget shows in its tile: a small store doc its manifest
 * names in `glance`. Anyone who may write docs may have written it, so only
 * plain words and numbers in known places are taken from it: a block that is
 * not whole or not known is left out, what is too much is cut, and a picture
 * is one in this server's store. `axe widget` tells a bot what is wrong with
 * its doc by the same rules (crates/axe/src/glance.rs); both are tested on
 * glance-rules.json.
 */
import type { PinSize } from "@axe-os/api-types";
import { ago } from "./chat-list";
import type { Tone } from "./blocks";
import { PIN_SIZES } from "./pins";
import { tileBlocksFor, tileOf, type TileBlock, type TileStat } from "./tile";
import { isTileSize, tileSizeToPinSize, type TileSize } from "./widget-contract";

/** The most a glance doc holds, in bytes of UTF-8. */
export const MAX_GLANCE_BYTES = 16 * 1024;
/** The most a tile's picture may have: bytes, and pixels on a side. */
export const MAX_PICTURE_BYTES = 1024 * 1024;
export const MAX_PICTURE_SIDE = 2000;

/** How many of each are read; more are left out. */
const MOST = { blocks: 8, stats: 4, bars: 6, rows: 10, trend: 60, lines: 20 } as const;
/** How many letters of each are kept. */
const LETTERS = { value: 24, word: 80, text: 400, line: 200, alt: 300 } as const;

export type Glance = {
  /** When the bot last wrote its numbers. */
  at: number;
  /** After this long they are old. */
  staleMs: number | null;
  blocks: readonly TileBlock[];
  /** Optional per-size blocks; overrides `blocks` for the named size. */
  sizes?: Partial<Record<PinSize, readonly TileBlock[]>>;
};

const TONES: readonly unknown[] = ["ok", "warn", "failed", "idle"] satisfies Tone[];
const UNITS: Record<string, number> = { m: 60_000, h: 3_600_000, d: 86_400_000 };
const TIME_RE = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(\.\d{1,9})?(Z|[+-]\d\d:\d\d)$/;
const STALE_RE = /^([1-9]\d{0,3})([mhd])$/;
const BLOB_RE = /^blob:([0-9a-f]{64})$/;
/** Characters that are not seen but change what is: control characters, and the ones that turn the direction of text. */
const UNSEEN_RE = /[\p{Cc}\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu;

type Fields = Record<string, unknown>;
const fields = (v: unknown): v is Fields => typeof v === "object" && v !== null && !Array.isArray(v);

/** Bytes of `s` in UTF-8. */
export function utf8Bytes(s: string): number {
  let n = 0;
  for (const c of s) {
    const p = c.codePointAt(0)!;
    n += p < 0x80 ? 1 : p < 0x800 ? 2 : p < 0x10000 ? 3 : 4;
  }
  return n;
}

const cut = (s: string, most: number) => {
  const letters = [...s];
  return letters.length > most ? `${letters.slice(0, most - 1).join("")}…` : s;
};
/** One line of words, or null when there is none. */
const words = (v: unknown, most: number): string | null => (typeof v === "string" ? cut(v.replace(/\s+/g, " ").replace(UNSEEN_RE, "").trim(), most) || null : null);
/** Words that keep their line breaks. */
const lines = (v: unknown, most: number): string | null => {
  if (typeof v !== "string") return null;
  const all = v.split(/\r?\n/).map((l) => l.replace(/\t/g, "  ").replace(UNSEEN_RE, "").trimEnd());
  return cut(all.join("\n").trim(), most) || null;
};
const number = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** Every one read, or null when one of them is not whole. */
function all<T>(v: unknown, most: number, read: (item: Fields) => T | null): T[] | null {
  if (!Array.isArray(v) || !v.length) return null;
  const out = v.slice(0, most).map((i) => (fields(i) ? read(i) : null));
  return out.every((i) => i !== null) ? out : null;
}

/** The tone a thing names, `none` when it names none, or null when there is no such tone. */
const toneOf = (v: unknown, none: Tone): Tone | null => (v === undefined ? none : TONES.includes(v) ? (v as Tone) : null);

function stat(i: Fields): TileStat | null {
  const value = number(i.value) ? i.value : words(i.value, LETTERS.value);
  const label = words(i.label, LETTERS.word);
  const tone = toneOf(i.tone, "ok");
  if (value === null || !label || !tone) return null;
  if (i.trend === undefined) return { label, value, mark: { tone } };
  if (!Array.isArray(i.trend) || i.trend.length < 2 || !i.trend.every(number)) return null;
  return { label, value, mark: { tone }, trend: i.trend.slice(-MOST.trend) };
}

const image = (v: unknown) => {
  if (!fields(v) || typeof v.image !== "string") return null;
  const sha256 = BLOB_RE.exec(v.image)?.[1];
  const alt = words(v.alt, LETTERS.alt);
  return sha256 && alt ? { sha256, alt } : null;
};

/** How each type of block is read. A type that is not here is one a later version knows. */
const READ: Record<string, (b: Fields) => TileBlock | null> = {
  stats: (b) => {
    const items = all(b.items, MOST.stats, stat);
    return items && { type: "stats", label: "", items };
  },
  bars: (b) => {
    const items = all(b.items, MOST.bars, (i) => {
      const label = words(i.label, LETTERS.word);
      const text = i.text === undefined ? null : words(i.text, LETTERS.value);
      if (!label || !number(i.percent) || (i.text !== undefined && !text) || (i.high !== undefined && typeof i.high !== "boolean")) return null;
      const percent = Math.min(100, Math.max(0, i.percent));
      return { label, about: label, percent, text: text ?? `${Math.round(percent)}%`, high: i.high === true };
    });
    return items && { type: "bars", items };
  },
  list: (b) => {
    const rows = all(b.rows, MOST.rows, (r) => {
      const title = words(r.title, LETTERS.word);
      const state = r.state === undefined ? "" : words(r.state, LETTERS.word);
      const tone = toneOf(r.tone, "idle");
      return title && state !== null && tone ? { title, state, mark: { tone } } : null;
    });
    return rows && { type: "list", label: "", rows: rows.map((r, i) => ({ key: String(i), ...r })) };
  },
  text: (b) => {
    const text = lines(b.text, LETTERS.text);
    return text === null ? null : { type: "text", text };
  },
  notice: (b) => {
    const text = lines(b.text, LETTERS.text);
    const tone = toneOf(b.tone, "warn");
    return text === null || !tone ? null : { type: "notice", kind: "error", text, mark: { tone } };
  },
  log: (b) => {
    if (typeof b.text !== "string") return null;
    const last = b.text.trimEnd().split("\n").slice(-MOST.lines);
    const text = last.map((l) => lines(l, LETTERS.line) ?? "").join("\n");
    return text.trim() ? { type: "log", label: "", text } : null;
  },
  picture: (b) => {
    const light = image(b.light);
    const dark = image(b.dark);
    return light && dark && { type: "picture", light, dark };
  },
};

const readBlocks = (list: unknown[]): TileBlock[] =>
  list
    .flatMap((b): TileBlock[] => {
      const read = fields(b) && typeof b.type === "string" && Object.hasOwn(READ, b.type) ? READ[b.type]!(b) : null;
      return read ? [read] : [];
    })
    .slice(0, MOST.blocks);

/** What a glance doc says, or null when it is none a tile can show. */
export function readGlance(content: string | undefined): Glance | null {
  if (typeof content !== "string" || content.length > MAX_GLANCE_BYTES || utf8Bytes(content) > MAX_GLANCE_BYTES) return null;
  let doc: unknown;
  try {
    doc = JSON.parse(content);
  } catch {
    return null;
  }
  if (!fields(doc) || typeof doc.updated_at !== "string") return null;
  if (doc.blocks === undefined && doc.sizes === undefined) return null;
  const time = TIME_RE.exec(doc.updated_at);
  const at = time ? Date.parse(time[1]! + (time[2] ?? "").slice(0, 4) + time[3]!) : NaN;
  if (Number.isNaN(at)) return null;
  let staleMs: number | null = null;
  if (doc.stale_after !== undefined) {
    const stale = typeof doc.stale_after === "string" ? STALE_RE.exec(doc.stale_after) : null;
    if (!stale) return null;
    staleMs = Number(stale[1]) * UNITS[stale[2]!]!;
  }
  let blocks: TileBlock[] = [];
  if (doc.blocks !== undefined) {
    if (!Array.isArray(doc.blocks)) return null;
    blocks = readBlocks(doc.blocks);
  }
  let sizes: Partial<Record<PinSize, readonly TileBlock[]>> | undefined;
  if (doc.sizes !== undefined) {
    if (!fields(doc.sizes)) return null;
    const parsed: Partial<Record<PinSize, readonly TileBlock[]>> = {};
    let any = false;
    for (const [k, v] of Object.entries(doc.sizes)) {
      if (!isTileSize(k)) continue;
      if (!Array.isArray(v)) return null;
      parsed[tileSizeToPinSize(k)] = readBlocks(v);
      any = true;
    }
    if (any) sizes = parsed;
  }
  return sizes ? { at, staleMs, blocks, sizes } : { at, staleMs, blocks };
}

/** "2h old" once a glance is older than it says it may be, else "". */
export const glanceAge = (g: Glance, now: number): string => (g.staleMs !== null && now - g.at > g.staleMs ? `${ago(new Date(g.at).toISOString(), now)} old` : "");

const hasContent = (g: Glance, size: PinSize): boolean => {
  const blocks = tileBlocksFor(g, size);
  if (!blocks.length) return false;
  const { side, parts } = tileOf(blocks, size);
  return side !== null || parts.length > 0;
};

const inferBlockSizes = (blocks: readonly TileBlock[]): PinSize[] => {
  if (!blocks.length) return [];
  const shown = (size: PinSize) => {
    const { side, parts } = tileOf(blocks, size);
    return JSON.stringify([side, parts]);
  };
  const out: PinSize[] = ["small", "2x1"];
  if (shown("2x2") !== shown("2x1")) out.push("2x2");
  out.push("wide");
  if (shown("large") !== shown("wide")) out.push("large");
  return out;
};

/**
 * The sizes a bot-made widget has content for, in canonical order.
 * If `manifestTileSizes` is provided, returns those declared sizes that have
 * renderable content (or `["small"]` if none).
 * Else if `g.sizes` is present, includes its keys (plus inferred sizes from
 * `g.blocks` if present).
 * Else infers supported sizes from `g.blocks` across all 5 sizes.
 */
export function glanceSizes(g: Glance | null, manifestTileSizes?: readonly TileSize[]): readonly PinSize[] {
  if (!g) return ["small"];
  if (manifestTileSizes !== undefined) {
    const declared = new Set(manifestTileSizes.map(tileSizeToPinSize));
    const supported = PIN_SIZES.filter((z) => declared.has(z) && hasContent(g, z));
    return supported.length > 0 ? supported : ["small"];
  }
  if (g.sizes && Object.keys(g.sizes).length > 0) {
    const allowed = new Set<PinSize>();
    for (const z of PIN_SIZES) {
      if (Object.hasOwn(g.sizes, z) && hasContent(g, z)) allowed.add(z);
    }
    if (g.blocks.length > 0) {
      for (const z of inferBlockSizes(g.blocks)) {
        if (!Object.hasOwn(g.sizes, z) && hasContent(g, z)) allowed.add(z);
      }
    }
    const supported = PIN_SIZES.filter((z) => allowed.has(z));
    return supported.length > 0 ? supported : ["small"];
  }
  const inferred = inferBlockSizes(g.blocks);
  return inferred.length > 0 ? inferred : ["small"];
}

/** The type and size of a picture a tile may draw, from its first bytes: a still PNG or JPEG that is not too large. */
export function tilePicture(bytes: Uint8Array): { width: number; height: number } | null {
  const size = bytes.length > MAX_PICTURE_BYTES ? null : (pngSize(bytes) ?? jpegSize(bytes));
  return size && size.width > 0 && size.height > 0 && size.width <= MAX_PICTURE_SIDE && size.height <= MAX_PICTURE_SIDE ? size : null;
}

const u16 = (b: Uint8Array, i: number) => (b[i]! << 8) | b[i + 1]!;
const u32 = (b: Uint8Array, i: number) => u16(b, i) * 65536 + u16(b, i + 2);

function pngSize(b: Uint8Array) {
  if (b.length < 33 || u32(b, 0) !== 0x89504e47 || u32(b, 4) !== 0x0d0a1a0a || u32(b, 12) !== 0x49484452) return null;
  // "acTL" before the picture's data: it moves.
  for (let i = 8; i + 8 <= b.length; i += 12 + u32(b, i)) {
    const type = u32(b, i + 4);
    if (type === 0x6163544c) return null;
    if (type === 0x49444154) return { width: u32(b, 16), height: u32(b, 20) };
  }
  return null;
}

function jpegSize(b: Uint8Array) {
  if (b.length < 4 || u16(b, 0) !== 0xffd8) return null;
  for (let i = 2; i + 9 <= b.length && b[i] === 0xff; ) {
    const marker = b[i + 1]!;
    if (marker === 0xff) {
      i++;
      continue;
    }
    // A frame's head, of any coding; C4, C8 and CC are tables.
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) return { width: u16(b, i + 7), height: u16(b, i + 5) };
    i += 2 + u16(b, i + 2);
  }
  return null;
}
