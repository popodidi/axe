// @vitest-environment jsdom
/** Find in a terminal, on a real xterm. The app around it: tests/electron/terminal-find.spec.ts. */
import { Terminal, type IDecorationOptions } from "@xterm/xterm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { FindCount } from "./surface";
import { terminalFind, terminalMatches } from "./terminal-find";

const COLORS = { match: "#5c4626", current: "#f5b13d", ink: "#1c1407" };
let term: Terminal;
let count: FindCount | null;
const write = (text: string) => new Promise<void>((done) => term.write(text, done));
const open = (cols = 80, rows = 10, scrollback = 100) => (term = new Terminal({ allowProposedApi: true, cols, rows, scrollback }));
const lines = (n: number, from = 0, text = "line") => Array.from({ length: n }, (_, i) => `${text} ${from + i}\r\n`).join("");
const find = () => terminalFind(term, () => COLORS).source((c) => (count = c));
/** Where a match is, as its text in the buffer. */
const text = (m: { row: number; col: number; size: number }) => {
  let out = "";
  for (let i = m.row * term.cols + m.col; out.length < m.size; i++) out += term.buffer.active.getLine(Math.floor(i / term.cols))!.getCell(i % term.cols)!.getChars() || " ";
  return out;
};
/** What is marked now: row, column, width and whether it is the current one. */
const painted = () => {
  const { decorations } = (term as unknown as { _core: { _decorationService: { decorations: Iterable<{ options: IDecorationOptions; marker: { line: number } }> } } })._core._decorationService;
  return [...decorations].map((d) => [d.marker.line, d.options.x, d.options.width, d.options.backgroundColor === COLORS.current]);
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"], shouldAdvanceTime: true });
  count = null;
});
afterEach(() => {
  term.dispose();
  vi.useRealTimers();
});

it("counts from the screen on, goes round both ways, and marks near the screen only", async () => {
  open();
  await write(`${lines(60)}Needle here\r\n${lines(20)}one needle, two NEEDLE\r\n$ `);
  const f = find();
  f.search("needle");
  // The first one on screen, not the oldest.
  expect(count).toEqual({ current: 2, total: 3 });
  expect(painted()).toEqual([[81, 4, 6, true], [81, 16, 6, false]]);
  f.step(1);
  f.step(1);
  expect(count).toEqual({ current: 1, total: 3 });
  expect(term.buffer.active.viewportY).toBe(55);
  expect(painted()).toEqual([[60, 0, 6, true]]);
  f.step(-1);
  expect(count).toEqual({ current: 3, total: 3 });
  f.search("nothing of the kind");
  expect(count).toEqual({ current: 0, total: 0 });
  expect(painted()).toEqual([]);
  f.close(true);
});

it("goes to the closest match above when the screen has none", async () => {
  open();
  await write(`needle a\r\n${lines(20)}needle b\r\n${lines(30)}$ `);
  const f = find();
  f.search("needle");
  expect(count).toEqual({ current: 2, total: 2 });
  f.close(true);
  expect(painted()).toEqual([]);
});

it("finds a match over the end of a row, beside wide and joined characters, and never two that overlap", async () => {
  open(20, 10);
  await write("0123456789012345needle after\r\n日本語 needle 👍 é needle\r\n========\r\n");
  const all = terminalMatches(term, "needle");
  expect(all.map(({ row, col, size }) => [row, col, size])).toEqual([[0, 16, 6], [2, 7, 6], [2, 19, 6]].map((m, i) => (i === 2 ? [all[2].row, all[2].col, 6] : m)));
  expect(all.map(text)).toEqual(["needle", "needle", "needle"]);
  expect(terminalMatches(term, "===")).toHaveLength(2);
  expect(terminalMatches(term, "a.c")).toHaveLength(0);
});

it("counts every match of a full scrollback, and soon", { timeout: 60_000 }, async () => {
  open(120, 30, 10_000);
  await write(lines(12_000, 0, "the quick brown fox jumps over the needle and"));
  expect(term.buffer.active.length).toBe(10_030);
  const f = find();
  f.search("needle");
  expect(count).toEqual({ current: 10_001, total: 10_029 });
  expect(painted().length).toBeLessThanOrEqual(90);
  // More than any limit of the add-on.
  f.search("e");
  expect(count!.total).toBe(10_029 * 6);
  expect(painted().length).toBeLessThanOrEqual(90 * 6);
  f.close(true);
});

it("finds what is left of a line whose start is gone, and in a very long line", { timeout: 60_000 }, async () => {
  open(100, 10, 10_000);
  // Some of them over the end of a row, and of a piece.
  await write(`${"x".repeat(91)}needle`.repeat(9_000));
  expect(terminalMatches(term, "needle")).toHaveLength(9_000);
  // Words over many rows, wherever they start.
  term.reset();
  const long = Array.from({ length: 20_000 }, (_, i) => `n${i}`).join(" ");
  await write(long);
  for (let i = 50_000; i < 52_000; i += 130) expect(terminalMatches(term, long.slice(i, i + 990))).toEqual([{ row: Math.floor(i / 100), col: i % 100, size: 990 }]);
  term.dispose();
  open(20, 5, 10);
  await write("needle".repeat(200));
  expect(term.buffer.active.getLine(0)!.isWrapped).toBe(true);
  expect(terminalMatches(term, "needle").length).toBeGreaterThanOrEqual((15 * 20) / 6 - 2);
});

it("output that arrives keeps the current match and brings the count up to date, also when it never stops", async () => {
  open(80, 10, 100);
  await write(`${lines(90)}needle a\r\nneedle b\r\n${lines(5)}`);
  const f = find();
  f.search("needle");
  f.step(1);
  expect(count).toEqual({ current: 2, total: 2 });
  const row = () => painted().find((p) => p[3])?.[0] as number;
  const onScreen = row() - term.buffer.active.viewportY;
  for (let i = 0; i < 12; i++) {
    await write(`needle ${i}\r\n`);
    vi.advanceTimersByTime(50);
  }
  expect(count!.total).toBeGreaterThan(8);
  vi.advanceTimersByTime(1000);
  expect(count).toEqual({ current: 2, total: 14 });
  expect(term.buffer.active.getLine(row())!.translateToString(true)).toBe("needle b");
  // It stays in sight although the terminal followed its output.
  expect(row() - term.buffer.active.viewportY).toBe(onScreen);
  f.step(1);
  expect(count).toEqual({ current: 3, total: 14 });

  // Its line leaves the scrollback: the oldest one left is next.
  await write(lines(95));
  vi.advanceTimersByTime(1000);
  expect(count!.current).toBe(1);
  await write(lines(200));
  vi.advanceTimersByTime(1000);
  expect(count).toEqual({ current: 0, total: 0 });
  await write("needle z\r\n");
  vi.advanceTimersByTime(1000);
  expect(count).toEqual({ current: 1, total: 1 });
  f.close(true);
  await write("needle\r\n");
  vi.advanceTimersByTime(1000);
  expect(count).toEqual({ current: 1, total: 1 });
});

it("a line written over, a full-screen program and a new width are read again", async () => {
  open(40, 10, 100);
  await write(`needle one\r\n${lines(3)}step 1 needle`);
  const f = find();
  f.search("needle");
  expect(count).toEqual({ current: 1, total: 2 });
  await write("\rstep 2 nothing");
  vi.advanceTimersByTime(1000);
  expect(count).toEqual({ current: 1, total: 1 });
  await write("\x1b[?1049h\x1b[Hneedle needle needle");
  expect(painted()).toEqual([]);
  vi.advanceTimersByTime(1000);
  expect(count).toEqual({ current: 1, total: 3 });
  await write("\x1b[?1049l");
  vi.advanceTimersByTime(1000);
  expect(count).toEqual({ current: 1, total: 1 });
  term.resize(8, 10);
  vi.advanceTimersByTime(1000);
  expect(count).toEqual({ current: 1, total: 1 });
  f.clear();
  expect(painted()).toEqual([]);
  f.close(true);
});
