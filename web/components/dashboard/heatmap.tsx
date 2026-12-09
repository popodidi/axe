import { memo, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { count, heatOpacity, heatRange, hourSpan } from "../../lib/attention";
import { parseLocalDate } from "../../lib/local-time";
import { cx } from "../ui";
import chart from "./stats-charts.module.css";
import styles from "./heatmap.module.css";

// Activity by local day (x) and hour of day (y, 0 at the bottom). One series
// color whose opacity rises from the lowest to the highest non-zero count; the
// scale under the grid names both. Each cell's day, hour and count show in a
// tooltip (pointer, tap, or arrow keys once focused) and in a text list for
// assistive technology.

const HOURS = 24;
// One formatter for every cell: `toLocaleDateString` with options builds a
// new one per call, which on two 14 x 24 grids held the main thread for
// seconds per minute on hlab (task 3087).
const dayFormat = new Intl.DateTimeFormat("en-US", {
  weekday: "short",
  month: "short",
  day: "numeric",
});
const dayName = (day: string) => dayFormat.format(new Date(parseLocalDate(day)));

/** Memoized: the dashboard re-renders every second (its clock) and on each
 * server change, and a grid's hundreds of cells need not follow (task 3087). */
export const Heatmap = memo(function Heatmap({
  title,
  subtitle,
  days,
  grid,
  unit,
  slot,
}: {
  title: string;
  subtitle: string;
  /** Local dates, oldest first. */
  days: string[];
  /** Per day, counts per hour 0-23. */
  grid: number[][];
  /** The counted thing, singular and plural. */
  unit: [string, string];
  /** Series color slot (stats-charts `s0`..`s5`). */
  slot: number;
}) {
  const range = heatRange(grid);
  const n = days.length;
  // A plain id: useId's marks do not survive `url(#...)`.
  const gradient = `heat${useId().replace(/[^\w-]/g, "")}`;
  const box = useRef<HTMLDivElement>(null);
  const tipRef = useRef<HTMLDivElement>(null);
  const [cell, setCell] = useState<{ d: number; h: number } | null>(null);
  const label = (c: number) => `${count(c)} ${c === 1 ? unit[0] : unit[1]}`;
  // The tooltip sits over its cell (a computed position, so set directly).
  const left = cell ? ((cell.d + 0.5) / n) * 100 : 0;
  const top = cell ? ((HOURS - 1 - cell.h) / HOURS) * 100 : 0;
  useLayoutEffect(() => {
    if (!tipRef.current) return;
    tipRef.current.style.left = `${left}%`;
    tipRef.current.style.top = `${top}%`;
  }, [left, top, cell]);
  const at = (e: PointerEvent<HTMLDivElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const d = Math.floor(((e.clientX - r.left) / r.width) * n);
    const h = HOURS - 1 - Math.floor(((e.clientY - r.top) / r.height) * HOURS);
    setCell(d >= 0 && d < n && h >= 0 && h < HOURS ? { d, h } : null);
  };
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const c = cell ?? { d: n - 1, h: 12 };
    const step: Record<string, [number, number]> = {
      ArrowLeft: [-1, 0],
      ArrowRight: [1, 0],
      ArrowUp: [0, 1],
      ArrowDown: [0, -1],
    };
    if (e.key === "Escape") return setCell(null);
    const s = step[e.key];
    if (!s) return;
    e.preventDefault();
    setCell({
      d: Math.min(n - 1, Math.max(0, c.d + s[0])),
      h: Math.min(HOURS - 1, Math.max(0, c.h + s[1])),
    });
  };
  const value = cell ? (grid[cell.d]?.[cell.h] ?? 0) : 0;
  return (
    <figure className={chart.chart} aria-label={title}>
      <figcaption className={chart.head}>
        <h3 className={chart.title}>{title}</h3>
        <p className={chart.subtitle}>{subtitle}</p>
      </figcaption>
      <div className={styles.plot}>
        <div className={styles.hours} aria-hidden="true">
          {Array.from({ length: HOURS }, (_, i) => HOURS - 1 - i).map((h) => (
            <span key={h}>{h % 3 === 0 ? h : ""}</span>
          ))}
        </div>
        <div className={styles.area}>
          <div
            ref={box}
            className={styles.cells}
            tabIndex={0}
            role="img"
            aria-label={`${title}: the exact counts follow as a list`}
            onPointerMove={at}
            onPointerDown={at}
            onPointerLeave={(e) => e.pointerType === "mouse" && setCell(null)}
            onFocus={() => setCell((c) => c ?? { d: n - 1, h: 12 })}
            onBlur={() => setCell(null)}
            onKeyDown={onKey}
          >
            <svg viewBox={`0 0 ${n} ${HOURS}`} preserveAspectRatio="none" aria-hidden="true">
              {days.map((day, d) =>
                Array.from({ length: HOURS }, (_, h) => {
                  const c = grid[d]?.[h] ?? 0;
                  return (
                    <rect
                      key={`${d}-${h}`}
                      data-cell={`${day} ${h}`}
                      data-count={c}
                      x={d + 0.06}
                      y={HOURS - 1 - h + 0.08}
                      width={0.88}
                      height={0.84}
                      className={c ? chart[`s${slot}`] : styles.empty}
                      fillOpacity={c ? heatOpacity(c, range) : undefined}
                    >
                      <title>{`${dayName(day)}, ${hourSpan(h)}: ${label(c)}`}</title>
                    </rect>
                  );
                }),
              )}
              {cell && (
                <rect
                  x={cell.d + 0.02}
                  y={HOURS - 1 - cell.h + 0.03}
                  width={0.96}
                  height={0.94}
                  className={styles.focus}
                  vectorEffect="non-scaling-stroke"
                />
              )}
            </svg>
            {cell && (
              <div
                ref={tipRef}
                className={cx(styles.tooltip, left > 60 && styles.tooltipLeft, top > 50 && styles.tooltipUp)}
                aria-hidden="true"
              >
                <span className={styles.tipTime}>
                  {dayName(days[cell.d])}, {hourSpan(cell.h)}
                </span>
                <strong>{label(value)}</strong>
              </div>
            )}
          </div>
          <div className={styles.days} aria-hidden="true">
            {days.map((day, d) => (
              <span key={day}>{(n - 1 - d) % 2 === 0 ? day.slice(5) : ""}</span>
            ))}
          </div>
        </div>
      </div>
      <div className={styles.scale} aria-label="Color scale">
        <span>{range ? count(range.min) : "0"}</span>
        <svg viewBox="0 0 100 8" preserveAspectRatio="none" aria-hidden="true">
          <defs>
            <linearGradient id={gradient}>
              <stop offset="0" className={chart[`c${slot}`]} stopColor="currentColor" stopOpacity={0.2} />
              <stop offset="1" className={chart[`c${slot}`]} stopColor="currentColor" stopOpacity={1} />
            </linearGradient>
          </defs>
          <rect width="100" height="8" rx="2" fill={`url(#${gradient})`} />
        </svg>
        <span>{range ? count(range.max) : "0"}</span>
        <span className={styles.scaleNote}>{unit[1]} per hour</span>
      </div>
      <ul className={chart.data}>
        {days.flatMap((day, d) =>
          (grid[d] ?? []).flatMap((c, h) =>
            c ? [<li key={`${day}-${h}`}>{`${dayName(day)}, ${hourSpan(h)}: ${label(c)}`}</li>] : [],
          ),
        )}
      </ul>
    </figure>
  );
});
