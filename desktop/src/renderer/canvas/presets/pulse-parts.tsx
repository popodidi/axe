/**
 * Pieces the `axe.pulse` sections share: meters, the hover tip, stacked days,
 * the day and hour heatmap and the lists that open past their first rows.
 */
import { pctText, plural } from "@axe-os/client-core";
import { memo, useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { useFindFold } from "../../find/folds";
import { sharePct } from "@axe-os/client-core/cost";
import { sum, type Heat, type Stack } from "@axe-os/client-core/pulse-stats";
import styles from "./pulse-preset.module.css";

export const count = (n: number) => n.toLocaleString("en-US");
export const usd = (n: number) => n.toLocaleString("en-US", { style: "currency", currency: "USD", maximumFractionDigits: n >= 100 ? 0 : 2 });
export const shortDay = (d: Date) => d.toLocaleDateString(undefined, { month: "short", day: "numeric" });

export function Empty({ children }: { children: ReactNode }) {
  return <div className={styles.empty}>{children}</div>;
}

export function Meter({ label, name, pct, detail }: { label?: string; name: string; pct: number | null; detail: string }) {
  const tone = pct === null || pct < 80 ? undefined : pct >= 92 ? "failed" : "warn";
  return (
    <div className={styles.meter} data-bare={!label || undefined}>
      {label && <span className={styles.meterLabel}>{label}</span>}
      <div className={styles.bar} role="meter" aria-label={name} aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct === null ? undefined : Math.round(pct)}>
        <i data-tone={tone} style={{ width: `${pct === null ? 0 : Math.max(1.5, Math.min(100, pct))}%` }} />
      </div>
      <span className={styles.meterValue}>{pctText(pct)}</span>
      {detail && <span className={styles.meterDetail}>{detail}</span>}
    </div>
  );
}

// ---- Hover tip -------------------------------------------------------------

type TipAt = { x: number; y: number };

/** The middle of `el`'s top edge inside `box`. */
function topOf(el: Element, box: Element): TipAt {
  const r = el.getBoundingClientRect();
  const b = box.getBoundingClientRect();
  return { x: r.left - b.left + r.width / 2, y: r.top - b.top };
}

/** Floats above `at`, kept inside its positioned parent. */
function HoverTip({ at, children }: { at: TipAt; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = ref.current!;
    const room = (el.offsetParent?.clientWidth ?? 0) - el.offsetWidth;
    el.style.left = `${Math.max(0, Math.min(room, at.x - el.offsetWidth / 2))}px`;
    el.style.top = `${at.y - el.offsetHeight - 6}px`;
  });
  return (
    <div className={styles.tip} ref={ref} aria-hidden="true">
      {children}
    </div>
  );
}

// ---- Stacked days ----------------------------------------------------------

export function StackedDays({ label, days, stack, format, shares }: { label: string; days: readonly Date[]; stack: Stack; format: (n: number) => string; shares: boolean }) {
  const [hover, setHover] = useState<{ day: number; at: TipAt } | null>(null);
  const last = days.length - 1;
  const onMove = (e: MouseEvent<HTMLDivElement>) => {
    const col = (e.target as Element).closest<HTMLElement>("[data-day]");
    const day = col ? Number(col.dataset.day) : -1;
    if (!col) setHover(null);
    else if (day !== hover?.day) setHover({ day, at: { ...topOf(col, e.currentTarget), y: 0 } });
  };
  const segments = hover ? (stack.days[hover.day] ?? []).map((v, i) => ({ v, key: stack.keys[i]! })).filter((s) => s.v > 0).sort((a, b) => b.v - a.v) : [];
  return (
    <>
      <div
        className={styles.stack}
        data-hover={hover ? true : undefined}
        role="img"
        aria-label={`${label}: ${format(stack.total)} in ${plural(days.length, "day")}, ${format(stack.totals[last] ?? 0)} today`}
        onMouseMove={onMove}
        onMouseLeave={() => setHover(null)}
      >
        <Columns stack={stack} hot={hover?.day ?? -1} />
        {hover && days[hover.day] && (
          <HoverTip at={hover.at}>
            <b>
              {shortDay(days[hover.day]!)}
              {hover.day === last ? " so far" : ""} · {format(stack.totals[hover.day] ?? 0)}
            </b>
            {segments.map(({ v, key }) => (
              <span key={key.name}>
                <i style={{ background: key.color }} />
                {key.name}
                <em>{format(v)}</em>
              </span>
            ))}
          </HoverTip>
        )}
      </div>
      <div className={styles.axis}>
        <span>{days[0] && shortDay(days[0])}</span>
        {last > 1 && <span>{shortDay(days[Math.floor(last / 2)]!)}</span>}
        {last > 0 && <span>Today</span>}
      </div>
      <div className={styles.keys}>
        {stack.keys.map((k) => (
          <span key={k.name}>
            <b style={{ background: k.color }} />
            {k.name}
            {shares && <em>{sharePct(k.total / (stack.total || 1))}</em>}
          </span>
        ))}
      </div>
    </>
  );
}

const Columns = memo(function Columns({ stack, hot }: { stack: Stack; hot: number }) {
  const max = Math.max(...stack.totals, 1e-9);
  return stack.days.map((values, day) => (
    <div key={day} className={styles.day} data-day={day} data-hot={day === hot || undefined} data-now={day === stack.days.length - 1 || undefined}>
      {(stack.totals[day] ?? 0) > 0 ? (
        values.map((v, i) => v > 0 && <i key={i} style={{ height: `calc(${((v / max) * 100).toFixed(2)}% - 1px)`, background: stack.keys[i]!.color }} />)
      ) : (
        <i data-zero="" />
      )}
    </div>
  ));
});

// ---- Heatmap ---------------------------------------------------------------

const HOURS = Array.from({ length: 24 }, (_, h) => h);
export const hourLabel = (h: number) => `${String(h).padStart(2, "0")}:00`;
export const hourTotals = (grid: readonly number[][]) => HOURS.map((h) => grid.reduce((a, row) => a + (row[h] ?? 0), 0));

/** A day and hour grid with its totals: hours on top, days on the right. */
export function Heatmap({ heat, color, note }: { heat: Heat; color: string; note: string }) {
  const [hover, setHover] = useState<{ day: number; hour: number; at: TipAt } | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const onMove = (e: MouseEvent<HTMLDivElement>) => {
    const cell = (e.target as Element).closest<HTMLElement>("[data-hour]");
    if (!cell || !heat.grid) return setHover(null);
    const day = Number(cell.dataset.day);
    const hour = Number(cell.dataset.hour);
    if (day !== hover?.day || hour !== hover.hour) setHover({ day, hour, at: topOf(cell, box.current!) });
  };
  return (
    <div className={styles.heatBox} ref={box} onMouseMove={onMove} onMouseLeave={() => setHover(null)}>
      <HeatGrid heat={heat} color={color} />
      {note && (
        <div className={styles.heatNote}>
          <span>{note}</span>
        </div>
      )}
      {hover && heat.grid && heat.days[hover.day] && (
        <HoverTip at={hover.at}>
          <b>
            {shortDay(heat.days[hover.day]!)} · {hourLabel(hover.hour)}
          </b>
          <span>{plural(heat.grid[hover.day]?.[hover.hour] ?? 0, heat.unit)}</span>
        </HoverTip>
      )}
    </div>
  );
}

const HeatGrid = memo(function HeatGrid({ heat, color }: { heat: Heat; color: string }) {
  const { days, grid, perDay } = heat;
  const hours = useMemo(() => (grid ? hourTotals(grid) : null), [grid]);
  const top = Math.max(1, ...(grid?.flat() ?? []));
  const topHour = Math.max(1, ...(hours ?? []));
  const topDay = Math.max(1, ...(perDay ?? []));
  const last = days.length - 1;
  const total = perDay ? sum(perDay) : 0;
  return (
    <div className={styles.heat} role="img" aria-label={`${plural(total, heat.unit)} in ${plural(days.length, "day")}, by day and hour`} style={{ "--pulse-heat": color } as React.CSSProperties}>
      <span />
      {HOURS.map((h) => (
        <span key={h} className={styles.heatHour}>
          <u style={{ height: hours?.[h] ? `${Math.max(4, (hours[h] / topHour) * 100)}%` : 0 }} />
        </span>
      ))}
      <span />
      {days.map((d, day) => [
        <span key={`d${day}`} className={styles.heatDay} data-now={day === last || undefined}>
          {day === last ? "Today" : `${d.toLocaleDateString(undefined, { weekday: "short" })} ${d.getDate()}`}
        </span>,
        ...HOURS.map((h) => {
          const n = grid?.[day]?.[h] ?? 0;
          return (
            <i key={`${day}.${h}`} data-day={day} data-hour={h}>
              {n > 0 && <b style={{ opacity: (0.14 + 0.86 * Math.sqrt(n / top)).toFixed(2) }} />}
            </i>
          );
        }),
        <span key={`t${day}`} className={styles.heatTotal} data-now={day === last || undefined}>
          {perDay && (
            <>
              <u style={{ width: `${Math.max(2, ((perDay[day] ?? 0) / topDay) * 40).toFixed(1)}px` }} />
              <span>{count(perDay[day] ?? 0)}</span>
            </>
          )}
        </span>,
      ])}
      <span />
      {[0, 6, 12, 18].map((h) => (
        <span key={h} className={styles.heatAxis}>
          {hourLabel(h)}
        </span>
      ))}
      <span />
    </div>
  );
});

// ---- Lists -----------------------------------------------------------------

/** The first `cap` rows, and the rest behind a button. */
/** `words`: what an item says, so find reaches the ones past `cap`. */
export function MoreList<T>({ items, cap, words, children }: { items: readonly T[]; cap: number; words: (item: T) => string; children: (item: T) => ReactNode }) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  useFindFold(button, open || items.length <= cap ? null : () => items.slice(cap).map(words).join("\n"), () => setOpen(true));
  useLayoutEffect(() => {
    // Folding a long list would leave the reader far below it.
    if (!open && document.activeElement === button.current) button.current?.scrollIntoView?.({ block: "nearest" });
  }, [open]);
  return (
    <>
      {(open ? items : items.slice(0, cap)).map(children)}
      {items.length > cap && (
        <button data-command="pane.press" ref={button} type="button" className={styles.more} aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? "Show less" : `+${items.length - cap} more`}
        </button>
      )}
    </>
  );
}
