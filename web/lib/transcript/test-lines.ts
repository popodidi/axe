import type { LogLine } from "../run-log";
/** Log lines as the server pages them: one JSON record or text per line. */
export function lines(values: unknown[]): LogLine[] {
  let offset = 0;
  return values.map((value) => {
    const text = typeof value === "string" ? value : JSON.stringify(value),
      start = offset;
    offset += text.length + 1;
    return { text, start, end: offset, fragment: false };
  });
}
/** A fixture file's lines (trimmed real records, one per line). */
export const fixture = (text: string) => lines(text.trim().split("\n"));
