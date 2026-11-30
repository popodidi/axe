/**
 * Calendar days in the viewer's time zone (the browser's), which every time
 * axis and day bucket in the dashboard uses. A day is local midnight to local
 * midnight, so across a daylight-saving change it is 23 or 25 hours long.
 */
const pad = (n: number) => String(n).padStart(2, "0");

/** The browser's IANA time zone, e.g. `Asia/Taipei`; `UTC` when unknown. */
export const timeZone = () =>
  Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

/** Local midnight `n` calendar days after the local day containing `ms`. */
export function addDays(ms: number, n: number) {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + n).getTime();
}

/** Local midnight of the day containing `ms`. */
export const startOfDay = (ms: number) => addDays(ms, 0);

/** Whole local days from the day of `from` to the day of `to`. */
export const daysBetween = (from: number, to: number) =>
  Math.round((startOfDay(to) - startOfDay(from)) / 86400000);

/** The local `YYYY-MM-DD` of `ms`. */
export function localDate(ms: number) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** The local `YYYY-MM-DD HH:MM` of `ms`. */
export function localDateTime(ms: number) {
  const d = new Date(ms);
  return `${localDate(ms)} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** Local midnight of a `YYYY-MM-DD` date, NaN when it is not a real date. */
export function parseLocalDate(value: string) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!m) return NaN;
  const ms = new Date(+m[1], +m[2] - 1, +m[3]).getTime();
  return localDate(ms) === value ? ms : NaN;
}
