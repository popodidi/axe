/**
 * Find in a terminal's screen and scrollback. xterm's search add-on finds the
 * matches; the place, the marks and the reading again are kept here, because
 * the add-on would keep them in the user's own selection, lose the count past
 * a limit, and slow down every new line by the number of its marks.
 */
import { SearchAddon } from "@xterm/addon-search";
import type { IDecoration, IMarker, Terminal } from "@xterm/xterm";
import type { FindSource, FindSurface } from "./surface";

/** Output comes all the time: count again this often at most, and rest four times as long as it took. */
const CHANGED_MS = 200;

/** `size` in cells, over the end of a row into the next. */
type Match = { row: number; col: number; size: number };
/** Opaque: a terminal cell has one background. */
export type TerminalFindColors = { match: string; current: string; ink: string };

const NEVER = () => ({ dispose() {} });

/**
 * The add-on reads a wrapped line from its start for every match in it, and
 * fails on one of thousands of rows (a minified file): it gets such a line in
 * pieces of a few rows, half of one longer than any match.
 */
const pieceFor = (query: string, cols: number) => Math.max(8, 4 * Math.ceil(query.length / cols));

/** Every match of `query`, from the top. */
export function terminalMatches(term: Terminal, query: string): Match[] {
  const { active } = term.buffer;
  const piece = pieceFor(query, term.cols);
  // How many rows of its line are above each row. The oldest row can be the rest of a line whose start is gone.
  const above = new Uint32Array(active.length);
  for (let y = 1; y < active.length; y++) if (active.getLine(y)?.isWrapped) above[y] = above[y - 1] + 1;
  const found = matches(term, query, (y) => above[y] % piece > 0);
  if (!above.some((n) => n >= piece)) return found;
  // Cut elsewhere, for the matches over a cut.
  const more = matches(term, query, (y) => above[y] > 0 && above[y] % piece !== piece / 2);
  const cell = (m: Match) => m.row * term.cols + m.col;
  let end = 0;
  return [...found, ...more]
    .sort((a, b) => cell(a) - cell(b))
    .filter((m) => {
      if (cell(m) < end) return false;
      end = cell(m) + m.size;
      return true;
    });
}

function matches(term: Terminal, query: string, wrapped: (y: number) => boolean): Match[] {
  const { active } = term.buffer;
  const getLine = (y: number) => {
    const line = active.getLine(y);
    return line && { isWrapped: wrapped(y), length: line.length, getCell: line.getCell.bind(line), translateToString: line.translateToString.bind(line) };
  };
  const found: Match[] = [];
  const at: { is: Match | null } = { is: null };
  // The add-on goes on from the selection, and selects what it finds.
  const searched = {
    cols: term.cols,
    rows: term.rows,
    buffer: { active: { length: active.length, baseY: active.baseY, viewportY: 0, getLine } },
    onWriteParsed: NEVER,
    onResize: NEVER,
    onLineFeed: NEVER,
    onCursorMove: NEVER,
    scrollLines() {},
    clearSelection: () => void (at.is = null),
    select: (col: number, row: number, size: number) => void (at.is = { row, col, size }),
    getSelectionPosition() {
      if (!at.is) return undefined;
      const { row, col, size } = at.is;
      const end = col + size;
      const over = end > term.cols ? Math.floor(end / term.cols) : 0;
      return { start: { x: col, y: row }, end: { x: end - over * term.cols, y: row + over } };
    },
  };
  const addon = new SearchAddon();
  addon.activate(searched as unknown as Terminal);
  while (addon.findNext(query) && at.is) {
    const { row, col, size }: Match = at.is;
    const last = found.at(-1);
    // Round again from the top.
    if (size <= 0 || (last && (row < last.row || (row === last.row && col <= last.col)))) break;
    found.push({ row, col, size });
  }
  addon.dispose();
  return found;
}

export type TerminalFind = { source: FindSource; retheme(): void };

export function terminalFind(term: Terminal, colors: () => TerminalFindColors): TerminalFind {
  let repaint = () => {};
  const source: FindSource = (report): FindSurface => {
    let query = "";
    let found: Match[] = [];
    let current = -1;
    /** The current match's row, also after rows above it are gone. */
    let place: IMarker | undefined;
    /** Where a search starts: the current match, else what the reader sees. */
    let col = 0;
    /** The last row when the matches were read: how far they have moved up since. */
    let anchor: { marker: IMarker; row: number } | null = null;
    let marks: IDecoration[] = [];
    let painted: { from: number; to: number } | null = null;
    /** The terminal changed since the matches were read. */
    let stale = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let cost = 0;
    /** The screen row of a match gone to while the terminal followed its output: held there, once. */
    let hold: number | null = null;

    const buffer = () => term.buffer.active;
    const mark = (row: number) => term.registerMarker(row - buffer().baseY - buffer().cursorY);
    const say = () => report({ current: current + 1, total: found.length });

    const unpaint = () => {
      for (const m of marks) m.marker.dispose();
      marks = [];
      painted = null;
    };
    /** Marks what is on screen and a screen around it. */
    const paint = () => {
      unpaint();
      if (!found.length || !anchor || anchor.marker.line < 0) return;
      const up = anchor.row - anchor.marker.line;
      const from = buffer().viewportY - term.rows;
      const to = buffer().viewportY + 2 * term.rows;
      painted = { from, to };
      const { match, current: solid, ink } = colors();
      let i = firstFrom(from + up - 1);
      for (; i < found.length && found[i].row - up <= to; i++) {
        let { row, col: x, size } = found[i];
        for (row -= up; size > 0; row++) {
          const width = Math.min(term.cols - x, size);
          size -= width;
          const marker = row < 0 ? undefined : mark(row);
          const d = marker && term.registerDecoration({ marker, x, width, layer: i === current ? "top" : "bottom", backgroundColor: i === current ? solid : match, ...(i === current && { foregroundColor: ink }) });
          if (d) marks.push(d);
          x = 0;
        }
      }
    };
    /** The first match in `row` or below. */
    const firstFrom = (row: number) => {
      let lo = 0;
      let hi = found.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (found[mid].row < row) lo = mid + 1;
        else hi = mid;
      }
      return lo;
    };

    const stay = (i: number) => {
      current = i;
      place?.dispose();
      place = i < 0 ? undefined : mark(found[i].row);
      if (i >= 0) col = found[i].col;
    };
    const go = (i: number) => {
      stay(i);
      if (i < 0) return;
      const y = found[i].row - buffer().viewportY;
      if (y < 0 || y >= term.rows) term.scrollLines(y - Math.floor(term.rows / 2));
      hold = buffer().viewportY === buffer().baseY ? found[i].row - buffer().viewportY : null;
    };
    const read = () => {
      const started = performance.now();
      clearTimeout(timer);
      timer = undefined;
      stale = false;
      found = terminalMatches(term, query);
      anchor?.marker.dispose();
      const row = buffer().baseY + term.rows - 1;
      anchor = { marker: mark(row), row };
      cost = performance.now() - started;
    };

    /** The same match stays the current one, and nothing moves. */
    const again = () => {
      const before = place ? { gone: place.line < 0, row: Math.max(0, place.line) } : null;
      read();
      if (!before) stay(found.length ? nearest() : -1);
      else {
        let i = firstFrom(before.row);
        while (!before.gone && i < found.length && found[i].row === before.row && found[i].col < col) i++;
        stay(found.length ? Math.min(i, found.length - 1) : -1);
        const { viewportY, baseY } = buffer();
        if (hold !== null && !before.gone && viewportY === baseY && before.row - viewportY < hold) {
          term.scrollLines(before.row - hold - viewportY);
          hold = null;
        }
      }
      paint();
      say();
    };
    /** From the top of the screen down; with nothing there, the closest above: a terminal is read from its end. */
    const nearest = () => Math.min(firstFrom(buffer().viewportY), found.length - 1);

    const changed = () => {
      stale = true;
      if (query && timer === undefined) timer = setTimeout(again, Math.max(CHANGED_MS, cost * 4));
    };
    const offs = [
      term.onWriteParsed(changed),
      term.onResize(changed),
      // A full-screen program came or went: other rows.
      term.buffer.onBufferChange(() => {
        unpaint();
        stay(-1);
        hold = null;
        changed();
      }),
      term.onRender(() => {
        const { viewportY } = buffer();
        if (painted && (viewportY < painted.from + 1 || viewportY + term.rows > painted.to)) paint();
      }),
    ];
    repaint = paint;

    return {
      search(q) {
        const from = place && place.line >= 0 ? { row: place.line, col } : null;
        query = q.replace(/\s/g, " ");
        read();
        let i = from ? firstFrom(from.row) : nearest();
        while (from && i < found.length && found[i].row === from.row && found[i].col < from.col) i++;
        go(found.length ? Math.min(i, found.length - 1) : -1);
        paint();
        say();
      },
      step(direction) {
        if (!query) return;
        if (stale) again();
        if (!found.length) return;
        go((current + direction + found.length) % found.length);
        paint();
        say();
      },
      clear() {
        clearTimeout(timer);
        timer = undefined;
        query = "";
        found = [];
        stay(-1);
        unpaint();
      },
      close() {
        clearTimeout(timer);
        for (const off of offs) off.dispose();
        stay(-1);
        anchor?.marker.dispose();
        unpaint();
        repaint = () => {};
      },
    };
  };
  return { source, retheme: () => repaint() };
}
