/**
 * Find in what the app draws itself. Matches are marked (`marks.ts`) beside
 * the comment highlights of a doc (`@axe-os/ui` doc-comments.tsx), which have
 * names of their own. Several panes can be searched at once.
 */
import { flushSync } from "react-dom";
import { Painter, reveal } from "./marks";
import type { FindSource, FindSurface } from "./surface";
import { foldQuery, TextIndex } from "./text-index";

/** The page changes in bursts (a run writes, a list loads): read it once they pause. */
const CHANGED_MS = 120;
/** Words still being typed do not open every fold on the way. */
const OPEN_FOLD_MS = 350;

/** Searches `box()`, or the part of it marked `data-find-root` (a doc's own text, without its Contents and details). */
export function pageFind(box: () => HTMLElement | null): FindSource {
  return (report): FindSurface => {
    let index: TextIndex | null = null;
    let query = "";
    let found: number[] = [];
    let current = -1;
    /** Where the reader is: a new search starts here. */
    let from: { node: Node; offset: number } | null = null;
    const paint = new Painter((i) => index?.range(found[i], query.length) ?? null);
    const timers: Record<"read" | "fold", ReturnType<typeof setTimeout> | undefined> = { read: undefined, fold: undefined };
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
        paint.all(found.length, current);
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
      requestAnimationFrame(() => range === paint.solid && reveal(range, el));
    };

    const search = () => {
      const it = index ?? read();
      const start = (from && it.placeOf(from)) ?? it.below(box()?.getBoundingClientRect().top ?? 0);
      found = it.find(query);
      current = found.length ? Math.max(0, found.findIndex((at) => at >= start)) : -1;
      from ??= it.spot(start);
      paint.all(found.length, current);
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
      paint.all(found.length, current);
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
        paint.current(current);
        go(false);
        say();
      },
      clear() {
        stop();
        query = "";
        found = [];
        current = -1;
        paint.clear();
      },
      close() {
        stop();
        observer.disconnect();
        paint.clear();
      },
    };
  };
}
