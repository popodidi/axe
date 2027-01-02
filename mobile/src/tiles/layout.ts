/** Where the tiles stand: rows filled from the top left in the pins' order, so the order is all there is to keep. */
import { movePin, TILE_LINE } from "@axe-os/client-core";
import type { Pin, PinSize } from "@axe-os/api-types";

export type Rect = { x: number; y: number; width: number; height: number };
export type Place = Rect & { item: string };
export type Grid = { width: number; columns: number; height: (size: PinSize) => number };
export type Layout = { places: Place[]; /** The first free place in the last row, for one more small tile. */ free: Rect | null; height: number };

export const GAP = 8;
/** From the screen's edge to the tiles. */
export const EDGE = 16;
/** Above and below what a tile holds. */
export const PAD = 12;
/** Text in a tile grows up to this; past it a small tile holds no word. */
export const MOST = 2;

/** The tiles' grid at a text size: two small ones in a row once three have no room for their words. */
export function gridOf(width: number, fontScale: number): Grid {
  const scale = Math.min(Math.max(fontScale, 1), MOST);
  const large = fontScale > 1.3;
  const small = 2 * PAD + 68 * scale;
  // Large text wraps a wide tile's last line.
  const wide = small + (large ? TILE_LINE.text * scale : 0);
  return { width, columns: large ? 2 : 3, height: (size) => (size === "small" ? small : size === "wide" || size === "2x1" ? wide : small + 100 * scale) };
}

export function layOut(pins: readonly Pin[], { width, columns, height }: Grid): Layout {
  const one = (width - GAP * (columns - 1)) / columns;
  const places: Place[] = [];
  let y = 0;
  let col = 0;
  const small = height("small");
  for (const p of pins) {
    if (p.size === "small") {
      places.push({ item: p.item, x: col * (one + GAP), y, width: one, height: small });
      if (++col === columns) {
        col = 0;
        y += small + GAP;
      }
      continue;
    }
    if (col > 0) y += small + GAP;
    col = 0;
    places.push({ item: p.item, x: 0, y, width, height: height(p.size) });
    y += height(p.size) + GAP;
  }
  const free = col > 0 ? { x: col * (one + GAP), y, width: one, height: small } : null;
  return { places, free, height: Math.max(0, col > 0 ? y + small : y - GAP) };
}

/** Rows one under another, each as high as the next. */
export const stack = (pins: readonly Pin[], width: number, height: number): Layout => ({
  places: pins.map((p, i) => ({ item: p.item, x: 0, y: i * height, width, height })),
  free: null,
  height: pins.length * height,
});

/** The order in which the tile being dragged stands closest to its middle (`x`, `y`); of several, the one that leaves the fewest holes. */
export function orderAt(pins: readonly Pin[], item: string, x: number, y: number, lay: (pins: readonly Pin[]) => Layout): readonly Pin[] {
  const others = pins.filter((p) => p.item !== item);
  let best = pins;
  let least = [Infinity, Infinity] as const;
  for (let i = 0; i <= others.length; i++) {
    const order = movePin(pins, item, others[i]?.item ?? null);
    const { places, height } = lay(order);
    const at = places.find((p) => p.item === item);
    if (!at) continue;
    const off = (at.x + at.width / 2 - x) ** 2 + (at.y + at.height / 2 - y) ** 2;
    if (off < least[0] - 1 || (off < least[0] + 1 && height < least[1])) [least, best] = [[off, height], order];
  }
  return best;
}

/** The pin that comes after `item`; null when it is the last. */
export const after = (pins: readonly Pin[], item: string): string | null => pins[pins.findIndex((p) => p.item === item) + 1]?.item ?? null;
