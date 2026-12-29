/** How wide each part of the `axe.pulse` graph may be. `pulse-canvas.ts` draws it. */
import type { Flow } from "@axe-os/client-core";

/** Queued and escalated tasks stay in one row up to this many dots. */
export const ROW = 12;
/** Dot spacing in the folded blocks of blocked and finished work, and the fork before them. */
export const FOLD = 11;
export const FORK = 18;
const NARROW = 640;

/** Rows of a folded block. */
export const foldRows = (n: number) => (n <= 3 ? 1 : n <= 8 ? 2 : n <= 24 ? 3 : 4);
const foldCols = (n: number) => Math.ceil(n / foldRows(n));

export type Zones = {
  /** Spacing of the queued and escalated dots. */
  step: number;
  /** Rows that many queued or escalated dots take. */
  rows: (n: number) => number;
  /** Widths of the queued and escalated dots. */
  queued: number;
  escalated: number;
  /** Columns the finished block gets. */
  doneCols: number;
  /** Widths of the bots' and the nodes' columns, and of a node's label. */
  left: number;
  right: number;
  nodeLabel: number;
};

/**
 * The graph's column widths. Widths follow the focus: queued and escalated
 * work stays in one row up to `ROW` dots, blocked and finished work folds into
 * blocks at the two ends. When the pane is tight, finished work gives way
 * before those rows fold. Every zone starts at the same x on each row, so the
 * columns line up.
 */
export function zones({ agents, escalated, done }: Flow, width: number, labelWidth: number): Zones {
  const narrow = width < NARROW;
  const nodeLabel = Math.min(labelWidth, narrow ? 96 : 150);
  const agentLabel = narrow ? 112 : 152;
  const most = (l: number[]) => l.reduce((a, b) => Math.max(a, b), 0);
  // Even steps: a single task coming or going moves nothing.
  const even = (n: number) => n + (n % 2);
  const queuedCounts = agents.map((a) => a.queued.length);
  const escalatedCounts = [...escalated.values()].map((l) => l.length);
  const blockedCols = most(agents.map((a) => foldCols(a.blocked.length)));
  const allDone = most([...done.values()].map((l) => foldCols(l.length)));

  const plan = (step: number, extra: number, keep: number): Zones => {
    // Three or fewer never fold.
    const rows = (n: number) => Math.max(1, Math.min(3, Math.ceil(n / ROW) + extra, Math.ceil(n / 3)));
    const cols = (l: number[]) => even(most(l.map((n) => Math.ceil(n / rows(n)))));
    const queuedCols = cols(queuedCounts);
    const queued = queuedCols ? Math.max(narrow ? 1 : 3, queuedCols) * step : 0;
    const held = cols(escalatedCounts) * step;
    const left = agentLabel + 32 + queued + (blockedCols ? FORK + blockedCols * FOLD : 0);
    const base = nodeLabel + 34 + held;
    const fit = Math.floor((width * 0.7 - left - base - FORK) / FOLD);
    const doneCols = Math.max(Math.min(allDone, keep), Math.min(allDone, fit));
    return { step, rows, queued, escalated: held, doneCols, left, right: base + (doneCols ? FORK + doneCols * FOLD : 0), nodeLabel };
  };
  // Per step: dot spacing, extra rows, and how many finished columns must fit.
  const steps: [number, number, number][] = [
    [18, 0, allDone],
    [15, 0, allDone],
    [15, 0, 4],
    [13, 0, 4],
    [13, 1, 4],
    [13, 2, 4],
  ];
  let z = plan(...steps[0]!);
  for (const s of steps) {
    z = plan(...s);
    if (width - z.left - z.right >= width * 0.3) break;
  }
  // Too narrow for all of it: the finished block gives way first, then the blocked one.
  const middle = Math.max(40, width * 0.12);
  const over = () => z.left + z.right + middle - width;
  if (over() > 0) z.right -= Math.min(over(), z.doneCols ? FORK + z.doneCols * FOLD : 0);
  if (over() > 0) z.left -= Math.min(over(), blockedCols ? (blockedCols - 1) * (FOLD - 5) : 0);
  return { ...z, left: Math.round(z.left), right: Math.round(z.right) };
}
