/**
 * Find in what the app draws itself. Matches are painted with `CSS.highlights`,
 * so the page's own elements stay as React made them, and beside the comment
 * highlights of a doc (`@axe-os/ui` doc-comments.tsx), which have names of
 * their own. Several panes can be searched at once: each takes away only its
 * own marks.
 */
import { flushSync } from "react-dom";
import type { FindSource, FindSurface } from "./surface";
import { foldQuery, TextIndex } from "./text-index";

/** In `styles/desktop-tokens.css`. */
export const MATCH = "find-match";
export const CURRENT = "find-current";
/** Above the comments' highlights, which have priority 0. */
const PRIORITY = { [MATCH]: 1, [CURRENT]: 2 };

/** One turn of marking matches: short enough to type through. */
const PAINT_MS = 6;
/** The page changes in bursts (a run writes, a list loads): read it once they pause. */
const CHANGED_MS = 120;
/** Words still being typed do not open every fold on the way. */
const OPEN_FOLD_MS = 350;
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

/** Brings `range` into view in everything that scrolls, up to `box`: to the middle, unless it can be seen already. */
function reveal(range: StaticRange, box: Element): void {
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

/** Searches `box()`, or the part of it marked `data-find-root` (a doc's own text, without its Contents and details). */
export function pageFind(box: () => HTMLElement | null): FindSource {
  return (report): FindSurface => {
    let index: TextIndex | null = null;
    let query = "";
    let found: number[] = [];
    let current = -1;
    /** Where the reader is: a new search starts here. */
    let from: { node: Node; offset: number } | null = null;
    let painted: StaticRange[] = [];
    let solid: StaticRange | null = null;
    const timers: Record<"read" | "paint" | "fold", ReturnType<typeof setTimeout> | undefined> = { read: undefined, paint: undefined, fold: undefined };
    const stop = () => Object.values(timers).forEach(clearTimeout);

    /** How long the last read took. */
    let cost = 0;
    const read = () => {
      const el = box();
      const started = performance.now();
      index = new TextIndex(el?.querySelector("[data-find-root]") ?? el ?? document.createElement("div"));
      observer?.takeRecords();
      cost = performance.now() - started;
      return index;
    };

    const unpaint = () => {
      clearTimeout(timers.paint);
      const h = marks(MATCH);
      for (const r of painted) h?.delete(r);
      painted = [];
      if (solid) marks(CURRENT)?.delete(solid);
      solid = null;
    };
    const paintCurrent = () => {
      if (solid) marks(CURRENT)?.delete(solid);
      solid = current < 0 ? null : (index?.range(found[current], query.length) ?? null);
      if (solid) marks(CURRENT)?.add(solid);
    };
    /** The matches near the current one now, the rest in short turns. */
    const paint = () => {
      unpaint();
      paintCurrent();
      const h = marks(MATCH);
      if (!h || !index) return;
      let up = current;
      let down = current + 1;
      const add = (i: number) => {
        const r = index?.range(found[i], query.length);
        if (!r) return;
        painted.push(r);
        h.add(r);
      };
      const turn = () => {
        const until = performance.now() + PAINT_MS;
        while (up >= 0 || down < found.length) {
          if (up >= 0) add(up--);
          if (down < found.length) add(down++);
          if (performance.now() > until) {
            timers.paint = setTimeout(turn);
            return;
          }
        }
      };
      turn();
    };

    const say = () => report({ current: current + 1, total: found.length });

    /** Opens what hides the current match, if anything does. */
    const unfold = () => {
      // A fold can hold another one.
      for (let depth = 0; depth < 4 && index && current >= 0; depth++) {
        const closed = index.foldOf(found[current]);
        if (!closed) break;
        const nth = found.slice(0, current).filter((at) => at >= closed.start).length;
        flushSync(() => closed.fold.open());
        read();
        found = index.find(query);
        const after = index.opened(closed);
        const first = found.findIndex((at) => at >= after);
        current = found.length === 0 ? -1 : first < 0 ? Math.min(current, found.length - 1) : Math.min(first + nth, found.length - 1);
        paint();
      }
      const range = index && current >= 0 ? index.range(found[current], query.length) : null;
      for (let el = range?.startContainer.parentElement; el && el !== box(); el = el.parentElement) {
        if (el instanceof HTMLDetailsElement && !el.open && !range?.startContainer.parentElement?.closest("summary")) el.open = true;
      }
    };

    /** Goes to the current match. `typing`: a closed fold waits until the words are finished. */
    const go = (typing: boolean) => {
      clearTimeout(timers.fold);
      if (!index || current < 0) return;
      from = index.spot(found[current]);
      const el = box();
      const closed = index.foldOf(found[current]);
      if (closed && typing) {
        closed.at.scrollIntoView?.({ block: "nearest" });
        timers.fold = setTimeout(() => {
          go(false);
          say();
        }, OPEN_FOLD_MS);
        return;
      }
      unfold();
      const range = index.range(found[current], query.length);
      if (!range || !el) return;
      from = index.spot(found[current]);
      reveal(range, el);
      // Parts drawn only when seen get their real height now.
      requestAnimationFrame(() => range === solid && reveal(range, el));
    };

    const search = () => {
      const it = index ?? read();
      const start = (from && it.placeOf(from)) ?? it.below(box()?.getBoundingClientRect().top ?? 0);
      found = it.find(query);
      current = found.length ? Math.max(0, found.findIndex((at) => at >= start)) : -1;
      from ??= it.spot(start);
      paint();
      go(true);
      say();
    };

    /** The page changed: the same match stays the current one, and nothing moves. */
    const changed = () => {
      const old = current;
      const it = read();
      found = it.find(query);
      const place = from && it.placeOf(from);
      const same = place === null ? -1 : found.findIndex((at) => at >= place);
      current = found.length === 0 ? -1 : same >= 0 ? same : Math.min(Math.max(old, 0), found.length - 1);
      paint();
      say();
    };

    const observer = new MutationObserver(() => {
      index = null;
      if (!query) return;
      clearTimeout(timers.read);
      timers.read = setTimeout(changed, Math.max(CHANGED_MS, cost * 4));
    });
    const el = box();
    if (el) observer.observe(el, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ["hidden", "open"] });

    return {
      search(q) {
        query = foldQuery(q);
        clearTimeout(timers.read);
        clearTimeout(timers.fold);
        if (index) return search();
        // The letter shows first, then the page is read.
        report(null);
        timers.read = setTimeout(search);
      },
      step(direction) {
        if (!query) return;
        if (!index) {
          clearTimeout(timers.read);
          if (current < 0) search();
          else changed();
        }
        if (!found.length) return;
        current = (current + direction + found.length) % found.length;
        paintCurrent();
        go(false);
        say();
      },
      clear() {
        stop();
        query = "";
        found = [];
        current = -1;
        unpaint();
      },
      close() {
        stop();
        observer.disconnect();
        unpaint();
      },
    };
  };
}
