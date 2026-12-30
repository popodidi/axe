/**
 * The marks of find in what the app draws itself: `CSS.highlights`, so the
 * page's own elements stay as React made them. Every searched surface takes
 * away only its own.
 */

/** In `styles/desktop-tokens.css`. */
export const MATCH = "find-match";
export const CURRENT = "find-current";
/** Above the comments' highlights, which have priority 0. */
const PRIORITY = { [MATCH]: 1, [CURRENT]: 2 };

/** One turn of marking matches: short enough to type through. */
const PAINT_MS = 6;
/** A match this near an edge counts as out of sight. */
const EDGE = 36;

function marks(name: typeof MATCH | typeof CURRENT): Highlight | null {
  if (typeof Highlight === "undefined" || !CSS.highlights) return null;
  let h = CSS.highlights.get(name);
  if (!h) {
    h = new Highlight();
    h.priority = PRIORITY[name];
    CSS.highlights.set(name, h);
  }
  return h;
}

/** Marks the matches of one surface. `range`: the place of match `i`, null when it is not in the page. */
export class Painter {
  private painted: StaticRange[] = [];
  /** The current match's mark. */
  solid: StaticRange | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly range: (i: number) => StaticRange | null) {}

  clear(): void {
    clearTimeout(this.timer);
    const h = marks(MATCH);
    for (const r of this.painted) h?.delete(r);
    this.painted = [];
    if (this.solid) marks(CURRENT)?.delete(this.solid);
    this.solid = null;
  }

  /** Marks match `i` as the current one; -1: none is. */
  current(i: number): void {
    if (this.solid) marks(CURRENT)?.delete(this.solid);
    this.solid = i < 0 ? null : this.range(i);
    if (this.solid) marks(CURRENT)?.add(this.solid);
  }

  /** Marks `total` matches: the ones near `current` now, the rest in short turns. */
  all(total: number, current: number): void {
    this.clear();
    this.current(current);
    const h = marks(MATCH);
    if (!h) return;
    let up = Math.max(current, 0) - 1;
    let down = up + 1;
    const add = (i: number) => {
      const r = this.range(i);
      if (!r) return;
      this.painted.push(r);
      h.add(r);
    };
    const turn = () => {
      const until = performance.now() + PAINT_MS;
      while (up >= 0 || down < total) {
        if (up >= 0) add(up--);
        if (down < total) add(down++);
        if (performance.now() > until) {
          this.timer = setTimeout(turn);
          return;
        }
      }
    };
    turn();
  }
}

/** Brings `range` into view in everything that scrolls, up to `box`: to the middle, unless it can be seen already. */
export function reveal(range: StaticRange, box: Element): void {
  const live = document.createRange();
  live.setStart(range.startContainer, range.startOffset);
  live.setEnd(range.endContainer, range.endOffset);
  for (let el = range.startContainer.parentElement; el; el = el === box ? null : el.parentElement) {
    const down = el.scrollHeight > el.clientHeight + 1;
    const across = el.scrollWidth > el.clientWidth + 1;
    if (!down && !across) continue;
    const cs = getComputedStyle(el);
    const r = live.getClientRects?.()[0];
    if (!r) return;
    const b = el.getBoundingClientRect();
    const scrolls = (v: string) => v === "auto" || v === "scroll";
    if (down && scrolls(cs.overflowY)) {
      const edge = Math.min(EDGE, el.clientHeight / 4);
      const y = r.top - b.top - el.clientTop;
      if (y < edge || y + r.height > el.clientHeight - edge) el.scrollTo({ top: el.scrollTop + y - (el.clientHeight - r.height) / 2, behavior: "instant" });
    }
    if (across && scrolls(cs.overflowX)) {
      const edge = Math.min(EDGE, el.clientWidth / 4);
      const x = r.left - b.left - el.clientLeft;
      if (x < 0 || x + r.width > el.clientWidth) el.scrollTo({ left: Math.max(0, el.scrollLeft + x - edge), behavior: "instant" });
    }
  }
}
