/**
 * What a pinned widget's tile shows: the widget's own blocks, first one first,
 * as many whole ones as its size has room for. Nothing in a tile can be
 * pressed, so filters and buttons are left out.
 */
import type { PinSize } from "@axe-os/api-types";
import type { Bar, Block, Card, Mark, Stat } from "./blocks";

export type TilePart =
  /** Numbers side by side. */
  | { type: "stats"; items: readonly Stat[] }
  | { type: "heading"; text: string; aside?: string }
  | { type: "row"; key: string; mark: Mark; title: string; end: string }
  | { type: "bar"; bar: Bar }
  /** `lines`: how many it may take. */
  | { type: "text"; text: string; failed?: boolean; lines: number }
  | { type: "loading" };

/** Heights at normal text size, which a client scales with its text. */
export const TILE_LINE = { stats: 45, heading: 24, row: 22.5, bar: 22.5, text: 22.5 } as const;
/** The room under a tile's title. */
export const TILE_ROOM: Record<PinSize, number> = { small: 45, wide: 45, large: 145 };
/** Between numbers and what follows them. */
export const TILE_GAP = 8;
/** Letters in one line of text, by width. */
const LETTERS: Record<PinSize, number> = { small: 12, wide: 44, large: 44 };

const cardRow = (c: Card): TilePart => {
  const bars = c.blocks.find((b) => b.type === "bars");
  const bar = bars?.type === "bars" ? bars.items[0] : undefined;
  return { type: "row", key: c.key, mark: c.mark, title: c.title, end: bar && bar.percent !== null ? `${bar.label} ${bar.text}` : c.state };
};

function parts(blocks: readonly Block[], size: PinSize): TilePart[] {
  return blocks.flatMap((b): TilePart[] => {
    switch (b.type) {
      case "stats":
        return [{ type: "stats", items: size === "small" ? b.items.slice(0, 1) : b.items.slice(0, 4) }];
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
        return b.kind === "partial" ? [] : [{ ...text(b.text, size), ...(b.kind === "error" ? { failed: true } : {}) }];
      case "loading":
        return [{ type: "loading" }];
      case "filters":
      case "log":
        return [];
    }
  });
}

const text = (words: string, size: PinSize) => ({ type: "text", text: words, lines: Math.min(2, Math.ceil(words.length / LETTERS[size])) || 1 }) as const;

const height = (p: TilePart): number => (p.type === "loading" ? TILE_LINE.text : p.type === "text" ? TILE_LINE.text * p.lines : TILE_LINE[p.type]);

/** The parts of `blocks` a tile of this size shows, or `room` of it. The first that does not fit ends it: nothing after it is more important. */
export function tileParts(blocks: readonly Block[], size: PinSize, room: number = TILE_ROOM[size]): TilePart[] {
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
    const gap = out.at(-1)?.type === "stats" ? TILE_GAP : 0;
    // A heading is there for what follows it, and only among other things.
    const head: number = heading && out.length > 0 ? TILE_LINE.heading : 0;
    if (gap + head + height(p) > left) break;
    if (head) out.push(heading!);
    heading = null;
    out.push(p);
    left -= gap + head + height(p);
    if (size === "small") break;
  }
  return out;
}
