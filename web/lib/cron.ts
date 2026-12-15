/**
 * Upcoming runs of a routine's cron, for the Schedule popover. The server's
 * `next_at` is authoritative and comes first; the rest are expanded here
 * from the same restricted syntax the server accepts (five numeric fields,
 * `* , - /`; `axe-core` routine.rs `parse_cron`, croner): day of month and
 * day of week match either one when both are restricted, as croner does,
 * and Sunday is 0 or 7. Times are wall-clock in the routine's time zone.
 */
type Field = Set<number> | null;

/** A field's values, null for `*`, undefined when invalid. */
function field(spec: string, min: number, max: number): Field | undefined {
  if (spec === "*") return null;
  const out = new Set<number>();
  for (const part of spec.split(",")) {
    const [range, stepText] = part.split("/");
    const step = stepText === undefined ? 1 : Number(stepText);
    let lo = min,
      hi = max;
    if (range !== "*") {
      const [a, b] = range.split("-");
      lo = Number(a);
      hi = b === undefined ? (stepText === undefined ? lo : max) : Number(b);
    }
    if (![lo, hi, step].every(Number.isInteger) || step < 1 || lo < min || hi > max || lo > hi) return undefined;
    for (let v = lo; v <= hi; v += step) out.add(v);
  }
  return out;
}

export type Cron = { minute: Field; hour: Field; dom: Field; month: Field; dow: Field };

/** The parsed fields, or null when the expression is not one the server takes. */
export function parseCron(cron: string): Cron | null {
  const f = cron.trim().split(/\s+/);
  if (f.length !== 5 || !/^[\d\s*,\-/]+$/.test(cron)) return null;
  const parsed = [field(f[0], 0, 59), field(f[1], 0, 23), field(f[2], 1, 31), field(f[3], 1, 12), field(f[4], 0, 7)];
  if (parsed.some((p) => p === undefined)) return null;
  const [minute, hour, dom, month, dow] = parsed as Field[];
  if (dow?.has(7)) dow.add(0);
  return { minute, hour, dom, month, dow };
}

type Wall = { year: number; month: number; day: number; hour: number; minute: number; weekday: number };
const weekdays = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

function wallClock(fmt: Intl.DateTimeFormat, ms: number): Wall {
  const p = Object.fromEntries(fmt.formatToParts(ms).map((x) => [x.type, x.value]));
  return {
    year: Number(p.year),
    month: Number(p.month),
    day: Number(p.day),
    hour: Number(p.hour) % 24,
    minute: Number(p.minute),
    weekday: weekdays.indexOf(p.weekday),
  };
}

const has = (f: Field, v: number) => f === null || f.has(v);

function dayMatches(c: Cron, w: Wall) {
  if (c.dom !== null && c.dow !== null) return c.dom.has(w.day) || c.dow.has(w.weekday);
  return has(c.dom, w.day) && has(c.dow, w.weekday);
}

/**
 * `count` run times (epoch seconds) from `first` (the server's next_at),
 * searching at most a year ahead. Fewer when the cron runs rarely or does
 * not parse (then only `first`).
 */
export function nextRuns(cron: string, timezone: string, first: number, count: number): number[] {
  const out = [first];
  const c = parseCron(cron);
  if (!c) return out;
  let fmt: Intl.DateTimeFormat;
  try {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      weekday: "short",
    });
  } catch {
    return out;
  }
  const minute = 60_000;
  let t = Math.floor(first / 60) * 60_000 + minute;
  const end = first * 1000 + 366 * 24 * 60 * minute;
  while (out.length < count && t < end) {
    const w = wallClock(fmt, t);
    if (!has(c.month, w.month) || !dayMatches(c, w)) t += (24 * 60 - (w.hour * 60 + w.minute)) * minute;
    else if (!has(c.hour, w.hour)) t += (60 - w.minute) * minute;
    else if (!has(c.minute, w.minute)) t += minute;
    else {
      out.push(t / 1000);
      t += minute;
    }
  }
  return out;
}

/** "Mon 15 Dec" and "09:00" for a run in the routine's zone. */
export function runLabel(epoch: number, timezone: string): { day: string; time: string } {
  const opts = (o: Intl.DateTimeFormatOptions) => {
    try {
      return new Intl.DateTimeFormat("en-GB", { timeZone: timezone, ...o });
    } catch {
      return new Intl.DateTimeFormat("en-GB", o);
    }
  };
  const ms = epoch * 1000;
  return {
    day: opts({ weekday: "short", day: "numeric", month: "short" }).format(ms).replace(",", ""),
    time: opts({ hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(ms),
  };
}
