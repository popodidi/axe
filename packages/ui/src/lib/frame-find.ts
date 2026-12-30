// Find (⌘F) in a stored HTML page (lib/html-frame.ts), for an app that has a
// find field: the frame's own script searches and marks, and says how many
// matches there are. No React here.
//
// The page gets the words that are searched for in it, and nothing else. What
// comes back can be false: it is only ever shown as two numbers, once for each
// question the app asked. As in any browser, going to a match scrolls and opens
// the page, which a remote picture placed there can notice.

/** The marks' colors, from the app. */
export type FindMarks = { match: string; current: string; ink: string };
type Ask = {
  id: number;
  /** Empty: find is over, or its field is. */
  query: string;
  marks: FindMarks;
  /** The search starts where the reader is now, not at the last match. */
  fresh?: boolean;
  step?: 1 | -1;
  /** The page was written anew: this match (from 0) is the current one, and nothing moves. */
  at?: number;
};

export type HtmlFind = {
  /** A search in the page, as Axe Desktop's `FindSource`: `report` takes each count (from 1; none: 0 of 0), null while it is not known. */
  source: {
    (report: (count: { current: number; total: number } | null) => void): {
      search(query: string): void;
      step(direction: 1 | -1): void;
      clear(): void;
      close(focus: boolean): void;
    };
    /** The page is a stranger: find must not open here with words typed for something else. */
    ownWords: true;
  };
};

/**
 * The app's side. `post` sends to the frame, `show` brings the frame itself
 * into view; `hear` takes whatever came from it, `written` says that it gets a
 * document now, whose script will ask once for the words.
 */
export function frameFind(post: (message: { axeFind: Ask }) => void, show: () => void, marks: () => FindMarks): { find: HtmlFind; hear(message: unknown): void; written(): void } {
  let id = 0;
  let news = false;
  let open: { query: string; current: number; answered: boolean; waits: boolean; report: (count: { current: number; total: number } | null) => void } | null = null;
  const ask = (more: Partial<Ask>) => {
    if (!open) return;
    open.waits = !!open.query;
    post({ axeFind: { id: ++id, query: open.query, marks: marks(), ...more } });
  };
  const whole = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
  const source: HtmlFind["source"] = Object.assign(
    (report: Parameters<HtmlFind["source"]>[0]) => {
      const mine = { query: "", current: 0, answered: false, waits: false, report };
      let fresh = true;
      open = mine;
      return {
        search(query: string) {
          mine.query = query;
          report(null);
          show();
          ask({ fresh });
          fresh = false;
        },
        step(step: 1 | -1) {
          if (!mine.query) return;
          show();
          ask({ step });
        },
        clear() {
          mine.query = "";
          ask({});
        },
        close() {
          mine.query = "";
          ask({});
          if (open === mine) open = null;
        },
      };
    },
    { ownWords: true as const },
  );
  return {
    find: { source },
    written: () => void (news = true),
    hear(message) {
      const d = message as { axeFind?: unknown; id?: unknown; current?: unknown; total?: unknown } | null;
      if (!d || typeof d !== "object") return;
      if (d.axeFind === "ready") {
        const first = news;
        news = false;
        if (first && open?.query) ask(open.answered ? { at: Math.max(0, open.current - 1) } : { fresh: true });
        return;
      }
      if (!open?.query) return;
      if (d.axeFind !== "count" || !open.waits || d.id !== id) return;
      const { current, total } = d;
      if (!whole(current) || !whole(total) || current > total || (total > 0 && !current)) return;
      open.waits = false;
      open.answered = true;
      open.current = current;
      open.report({ current, total });
    },
  };
}

// The frame's side. It reads the text once, as Desktop reads its own pages
// (desktop/src/renderer/find/text-index.ts): what is shown, a break between
// blocks, any space as one, upper and lower case the same.
//
// A form's fields and a document's named elements hide the properties of the
// same name (<input name="nextSibling">): what is read from the page's nodes
// goes through the prototypes.
export const FRAME_FIND = String.raw`(() => {
  const SKIP = /^(script|style|template|noscript|textarea|input|select|iframe|canvas|video|audio|svg)$/i;
  const fold = (s) => {
    const l = s.toLowerCase().replace(/ς/g, "σ");
    if (l.length === s.length) return l;
    return Array.from({ length: s.length }, (_, i) => { const c = s[i].toLowerCase(); return c.length === 1 ? c : s[i]; }).join("");
  };
  const getter = (type, name) => { const { get } = Object.getOwnPropertyDescriptor(type.prototype, name); return (o) => get.call(o); };
  const method = (type, name) => { const f = type.prototype[name]; return (o, ...args) => f.apply(o, args); };
  const kind = getter(Node, "nodeType"), first = getter(Node, "firstChild"), next = getter(Node, "nextSibling"), up = getter(Node, "parentElement");
  const tag = getter(Element, "localName"), clientHeight = getter(Element, "clientHeight"), clientWidth = getter(Element, "clientWidth");
  const scrollHeight = getter(Element, "scrollHeight"), scrollWidth = getter(Element, "scrollWidth"), scrollTop = getter(Element, "scrollTop"), scrollLeft = getter(Element, "scrollLeft");
  const rect = method(Element, "getBoundingClientRect"), scroll = method(Element, "scrollTo"), closest = method(Element, "closest");
  const body = getter(Document, "body"), scroller = getter(Document, "scrollingElement");
  const all = new Highlight(), one = new Highlight();
  one.priority = 1;
  CSS.highlights.set("axe-find", all);
  CSS.highlights.set("axe-find-current", one);
  const sheet = new CSSStyleSheet();
  Object.getOwnPropertyDescriptor(Document.prototype, "adoptedStyleSheets").set.call(document, [sheet]);

  let parts = null, text = "", query = "", found = [], current = -1, from = null, timer = 0;
  // Another width can show other parts.
  addEventListener("resize", () => { parts = null; });
  const read = () => {
    parts = [];
    const out = [];
    let at = 0, last = "\n";
    const put = (s) => { if (s) { out.push(s); at += s.length; last = s[s.length - 1]; } };
    // off: where in the node this piece of its text starts.
    const piece = (node, off, s) => { if (s) { parts.push({ at, node, off }); put(fold(s)); } };
    // Spaces and line ends in a row are shown as one space.
    const flow = (node, data) => {
      let off = 0;
      for (const run of data.matchAll(/[ \t\n\r\f]+/g)) {
        const gap = off === run.index && (last === " " || last === "\n") ? 0 : 1;
        piece(node, off, data.slice(off, run.index).replace(/\s/g, " ") + (gap ? " " : ""));
        off = run.index + run[0].length;
      }
      piece(node, off, data.slice(off).replace(/\s/g, " "));
    };
    const walk = (el, pre) => {
      for (let n = first(el); n; n = next(n)) {
        if (kind(n) === 3) {
          if (pre) piece(n, 0, n.data.replace(/[^\S\n]/g, " "));
          else flow(n, n.data);
          continue;
        }
        if (kind(n) !== 1 || SKIP.test(tag(n))) continue;
        if (tag(n) === "br") { put("\n"); continue; }
        const cs = getComputedStyle(n);
        if (cs.display === "none" || cs.visibility === "hidden") continue;
        // For screen readers only.
        if (cs.position === "absolute" && ((cs.clip && cs.clip !== "auto") || (cs.clipPath && cs.clipPath !== "none"))) continue;
        const block = !cs.display.startsWith("inline") && cs.display !== "contents";
        if (block) put("\n");
        walk(n, (cs.whiteSpace.startsWith("pre") && cs.whiteSpace !== "pre-line") || cs.whiteSpace === "break-spaces");
        if (block) put("\n");
      }
    };
    walk(body(document), false);
    text = out.join("");
  };
  const partAt = (at) => {
    let lo = 0, hi = parts.length - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (parts[mid].at <= at) lo = mid; else hi = mid - 1; }
    return parts[lo];
  };
  const range = (i) => {
    const a = partAt(found[i]), end = found[i] + query.length, b = partAt(end - 1);
    return new StaticRange({ startContainer: a.node, startOffset: a.off + found[i] - a.at, endContainer: b.node, endOffset: b.off + end - b.at });
  };
  const live = (r) => { const l = new Range(); l.setStart(r.startContainer, r.startOffset); l.setEnd(r.endContainer, r.endOffset); return l; };
  // The first text at or below the top of the view.
  const below = () => {
    const r = new Range();
    let lo = 0, hi = parts.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      r.setStart(parts[mid].node, parts[mid].off);
      r.setEnd(parts[mid].node, Math.min(parts[mid].node.length, parts[mid].off + (mid + 1 < parts.length ? parts[mid + 1].at - parts[mid].at : 1e9)));
      const b = r.getBoundingClientRect();
      if ((b.width || b.height) && b.bottom <= 0) lo = mid + 1; else hi = mid;
    }
    return parts[lo] ? parts[lo].at : 0;
  };
  const solid = () => { one.clear(); if (current >= 0) one.add(range(current)); };
  const paint = () => {
    clearTimeout(timer);
    all.clear();
    solid();
    let i = 0;
    const turn = () => {
      for (const stop = Math.min(found.length, i + 2000); i < stop; i++) all.add(range((current + i) % found.length));
      if (i < found.length) timer = setTimeout(turn);
    };
    turn();
  };
  const reveal = () => {
    const r = live(range(current));
    const start = up(r.startContainer);
    for (let el = start; el; el = up(el)) if (tag(el) === "details" && !el.open && !closest(start, "summary")) el.open = true;
    for (let el = start; el; el = up(el)) {
      const root = el === scroller(document), cs = getComputedStyle(el), scrolls = (v) => root || v === "auto" || v === "scroll";
      const box = root ? { top: 0, left: 0 } : rect(el), m = r.getClientRects()[0];
      if (!m) return;
      const h = root ? innerHeight : clientHeight(el), w = root ? innerWidth : clientWidth(el), edge = Math.min(36, h / 4);
      const y = m.top - box.top, x = m.left - box.left;
      if (scrollHeight(el) > h + 1 && scrolls(cs.overflowY) && (y < edge || y + m.height > h - edge)) scroll(el, { top: scrollTop(el) + y - (h - m.height) / 2, behavior: "instant" });
      if (scrollWidth(el) > w + 1 && scrolls(cs.overflowX) && (x < 0 || x + m.width > w)) scroll(el, { left: Math.max(0, scrollLeft(el) + x - 36), behavior: "instant" });
    }
  };
  addEventListener("message", (e) => {
    const d = e.source === parent && e.data && e.data.axeFind;
    if (!d || typeof d.query !== "string") return;
    if (d.fresh) from = null;
    query = fold(d.query.replace(/\s/g, " "));
    if (!query) {
      clearTimeout(timer);
      all.clear(); one.clear();
      found = []; current = -1;
      return;
    }
    sheet.replaceSync("::highlight(axe-find){background-color:" + d.marks.match + "}::highlight(axe-find-current){background-color:" + d.marks.current + ";color:" + d.marks.ink + "}");
    const old = current;
    if (!parts) read();
    if (from === null) from = below();
    found = [];
    for (let i = text.indexOf(query); i >= 0; i = text.indexOf(query, i + query.length)) found.push(i);
    const n = found.length;
    if (!n) current = -1;
    else if (d.at !== undefined) current = Math.min(d.at, n - 1);
    else if (d.step && old >= 0) current = (Math.min(old, n - 1) + d.step + n) % n;
    else current = Math.max(0, found.findIndex((at) => at >= from));
    if (n) from = found[current];
    if (d.step && all.size === n) solid(); else paint();
    if (n && d.at === undefined) reveal();
    parent.postMessage({ axeFind: "count", id: d.id, current: current + 1, total: n }, "*");
  });
  parent.postMessage({ axeFind: "ready" }, "*");
})();`;
