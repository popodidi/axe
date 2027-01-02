/**
 * What a pinned widget's tile shows: the widget's own blocks, first one first,
 * as many whole ones as its size has room for. Nothing in a tile can be
 * pressed, so filters and buttons are left out.
 */
import type { PinSize } from "@axe-os/api-types";
import type { Bar, Block, BlockOf, Card, Mark, Stat } from "./blocks";

/** A number whose last values make a line, the oldest first. */
export type TileStat = Stat & { trend?: readonly number[] };
/** A picture in the server's store, with its words: one for each theme. */
export type TilePicture = { type: "picture"; light: { sha256: string; alt: string }; dark: { sha256: string; alt: string } };
/** The blocks of a widget, and what only a tile draws of a bot-made one (glance.ts). */
export type TileBlock = Exclude<Block, { type: "stats" | "notice" }> | (Omit<BlockOf<"stats">, "items"> & { items: readonly TileStat[] }) | (BlockOf<"notice"> & { mark?: Mark }) | TilePicture;

export type TilePart =
  /** Numbers side by side. `lead`: the first one stands out, its line is below. */
  | { type: "stats"; items: readonly Stat[]; lead?: boolean }
  /** `height`: what is left for it. */
  | { type: "trend"; values: readonly number[]; height: number }
  | { type: "picture"; picture: TilePicture; height: number }
  | { type: "log"; lines: readonly string[] }
  | { type: "heading"; text: string; aside?: string }
  | { type: "row"; key: string; mark: Mark; title: string; end: string }
  | { type: "bar"; bar: Bar }
  /** `lines`: how many it may take. */
  | { type: "text"; text: string; failed?: boolean; mark?: Mark; lines: number }
  | { type: "loading" };

/** Heights at normal text size, which a client scales with its text. */
export const TILE_LINE = { stats: 45, heading: 24, row: 22.5, bar: 22.5, text: 22.5, log: 18 } as const;
/** The room under a tile's title. */
export const TILE_ROOM: Record<PinSize, number> = { small: 45, "2x1": 45, "2x2": 145, wide: 45, large: 145 };
/** After numbers, and around a line and a picture. */
export const TILE_GAP = 8;
/** Under this a line or a picture says little. */
const LEAST = { trend: 32, picture: 80 } as const;
/** Lines a text may take. */
const MOST_LINES: Record<PinSize, number> = { small: 2, "2x1": 2, "2x2": 4, wide: 2, large: 4 };
/** Letters in one line of text, by width. */
const LETTERS: Record<PinSize, number> = { small: 12, "2x1": 28, "2x2": 28, wide: 44, large: 44 };

const cardRow = (c: Card): TilePart => {
  const bars = c.blocks.find((b) => b.type === "bars");
  const bar = bars?.type === "bars" ? bars.items[0] : undefined;
  return { type: "row", key: c.key, mark: c.mark, title: c.title, end: bar && bar.percent !== null ? `${bar.label} ${bar.text}` : c.state };
};

function parts(blocks: readonly TileBlock[], size: PinSize): TilePart[] {
  return blocks.flatMap((b): TilePart[] => {
    switch (b.type) {
      case "stats": {
        const maxStats = size === "small" ? 1 : size === "2x1" || size === "2x2" ? 2 : 4;
        const items = b.items.slice(0, maxStats);
        const trend = size === "2x2" || size === "large" ? items.find((i) => i.trend)?.trend : undefined;
        const stats = { type: "stats", items: items.map(({ trend: _, ...i }) => i) } as const;
        return trend ? [{ ...stats, lead: true }, { type: "trend", values: trend, height: LEAST.trend }] : [stats];
      }
      case "list":
        return b.rows.map((r) => ({ type: "row", key: r.key, mark: r.mark, title: r.title || r.name || "", end: r.time?.text ?? r.state }));
      case "cards":
        return b.items.map(cardRow);
      case "bars":
        return b.items.map((bar) => ({ type: "bar", bar }));
      case "section":
        return [{ type: "heading", text: b.title, ...(b.aside === undefined ? {} : { aside: String(b.aside) }) }, ...parts(b.blocks, size)];
      case "text":
        return [text(b.text, size)];
      case "notice":
        return b.kind === "partial" ? [] : [{ ...text(b.text, size), ...(b.mark ? { mark: b.mark } : b.kind === "error" ? { failed: true } : {}) }];
      case "picture":
        return size === "small" ? [] : [{ type: "picture", picture: b, height: LEAST.picture }];
      case "log":
        return [{ type: "log", lines: b.text.split("\n") }];
      case "loading":
        return [{ type: "loading" }];
      case "filters":
        return [];
    }
  });
}

const text = (words: string, size: PinSize) =>
  ({ type: "text", text: words, lines: Math.min(MOST_LINES[size], words.split("\n").reduce((n, l) => n + (Math.ceil(l.length / LETTERS[size]) || 1), 0)) }) as const;

/** How high a part is; a line, a picture and a log at least. */
function height(p: TilePart): number {
  switch (p.type) {
    case "loading":
      return TILE_LINE.text;
    case "text":
      return TILE_LINE.text * p.lines;
    case "log":
      return TILE_LINE.log;
    case "trend":
    case "picture":
      return p.height;
    default:
      return TILE_LINE[p.type];
  }
}

/** `p` in the room there is: of a log the last lines that fit. */
const fill = (p: TilePart, room: number): TilePart => (p.type === "log" ? { ...p, lines: p.lines.slice(-Math.floor(room / TILE_LINE.log)) } : p);
/** Between a part and the one before it, or the title. */
export const tileGap = (before: TilePart | undefined, p: TilePart): number => (p.type === "picture" || (before && (before.type === "stats" || stretches(before))) ? TILE_GAP : 0);
const stretches = (p: TilePart) => p.type === "trend" || p.type === "picture";
const taken = (p: TilePart): number => (p.type === "log" ? TILE_LINE.log * p.lines.length : height(p));

/**
 * The parts of `blocks` a tile of this size shows, or `room` of it. The first
 * that does not fit ends it: nothing after it is more important. A line or a
 * picture then takes what is left.
 */
export function tileParts(blocks: readonly TileBlock[], size: PinSize, room: number = TILE_ROOM[size]): TilePart[] {
  const out: TilePart[] = [];
  let left = room;
  let heading: TilePart | null = null;
  for (const p of parts(blocks, size)) {
    if (p.type === "heading") {
      heading = p;
      continue;
    }
    // In sight of something else, "loading" is only noise.
    if (p.type === "loading" && out.length > 0) continue;
    const gap = tileGap(out.at(-1), p);
    // A heading is there for what follows it, and only among other things.
    const head: number = heading && out.length > 0 ? TILE_LINE.heading : 0;
    if (gap + head + height(p) > left) break;
    if (head) out.push(heading!);
    heading = null;
    const whole = fill(p, left - gap - head);
    out.push(whole);
    left -= gap + head + taken(whole);
    if (size === "small") break;
  }
  const high = out.findIndex(stretches);
  const part = out[high];
  if (part?.type === "trend" || part?.type === "picture") out[high] = { ...part, height: part.height + left };
  return out;
}

/**
 * A bot-made widget's tile. What comes first in a wide one may be high: its
 * picture, or the line of its first number, stands at the `side` over the
 * whole height, and the `parts` beside it are drawn in the size `of`.
 */
export type TileLook = { side: { type: "trend"; values: readonly number[] } | TilePicture | null; parts: TilePart[]; of: PinSize };

/** The blocks a glance doc provides for `size`: its size-specific override if present, else its default `blocks`. */
export function tileBlocksFor(
  glance: { blocks: readonly TileBlock[]; sizes?: Partial<Record<PinSize, readonly TileBlock[]>> },
  size: PinSize,
): readonly TileBlock[] {
  return glance.sizes?.[size] ?? glance.blocks;
}

export function tileOf(blocks: readonly TileBlock[], size: PinSize, room: number = TILE_ROOM[size]): TileLook {
  const first = blocks[0];
  const singleRowWide = size === "wide" || size === "2x1";
  if (singleRowWide && first?.type === "picture") return { side: first, parts: tileParts(blocks.slice(1), "small"), of: "small" };
  const trend = singleRowWide && first?.type === "stats" ? first.items[0]?.trend : undefined;
  if (trend && first?.type === "stats") return { side: { type: "trend", values: trend }, parts: tileParts([{ ...first, items: first.items.slice(0, 1) }], size, room), of: size };
  return { side: null, parts: tileParts(blocks, size, room), of: size };
}

/** Where a line's points stand in `width` x `height`, `edge` from its borders. */
export function trendPoints(values: readonly number[], width: number, height: number, edge: number): [number, number][] {
  const low = Math.min(...values);
  // Halved first: the span of two very large numbers is not a number any more.
  const span = Math.max(...values) / 2 - low / 2;
  const step = (width - 2 * edge) / Math.max(1, values.length - 1);
  return values.map((v, i) => [edge + i * step, span > 0 ? height - edge - ((v / 2 - low / 2) / span) * (height - 2 * edge) : height / 2]);
}
