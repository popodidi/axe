import { formatLog, type LogLine } from "../run-log";
export type Obj = Record<string, unknown>;
export const obj = (v: unknown): Obj =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {};
export const str = (v: unknown) => (typeof v === "string" ? v : "");
export const num = (v: unknown) => (typeof v === "number" ? v : 0);
export const pretty = (v: unknown): string =>
  typeof v === "string" ? v : (JSON.stringify(v, null, 2) ?? "");
export const contentText = (v: unknown): string =>
  Array.isArray(v)
    ? v.map((c) => str(obj(c).text) || pretty(c)).join("\n")
    : pretty(v);
/** `Name · <first of keys in input>`, as a tool row's label. */
export function toolLabel(name: string, input: unknown, ...keys: string[]) {
  const i = obj(input);
  const summary = keys.map((k) => str(i[k])).find(Boolean) ?? "";
  return `${name || "Tool"}${summary ? ` · ${summary.slice(0, 160)}` : ""}`;
}
export type TranscriptEntry = {
  key: string;
  offset: number;
  kind: "message" | "tool" | "thinking" | "event" | "system";
  label: string;
  body: string;
  input?: string;
  status?: string;
  error?: boolean;
  /** When the entry began (unix ms): the record's own timestamp, else when
   * the dispatcher saw its line; absent when neither was recorded. */
  at?: number;
  /** When a tool's result arrived. */
  endAt?: number;
};
export type Fields = Omit<TranscriptEntry, "key" | "offset" | "at" | "endAt">;
/** The replay state a harness reader writes the current record into. */
export type Builder = {
  line: LogLine;
  /** The current record's time: its own `timestamp`, else when it was seen;
   * a reader may set it from a timestamp elsewhere in the record. */
  now?: number;
  put(key: string, value: Fields, ended?: boolean): void;
  get(key: string): TranscriptEntry | undefined;
  entries(): TranscriptEntry[];
  /** Show the current record as an "Inspect event" row. */
  fallback(): void;
};
/** One harness's reader: turns a run's log lines into transcript entries. */
export type Parser = (lines: LogLine[]) => TranscriptEntry[];

// Replay the bounded window so prepends and retries produce the same
// transcript. `read` handles one JSON object record and returns false to keep
// it raw; fragments and plain-text lines are always raw.
export function replay(
  lines: LogLine[],
  read: (v: Obj, b: Builder) => boolean,
): TranscriptEntry[] {
  const map = new Map<string, TranscriptEntry>();
  let v: Obj = {};
  const b: Builder = {
    line: lines[0] ?? { start: 0, end: 0, text: "", fragment: false },
    put(key, value, ended = false) {
      const old = map.get(key);
      map.set(key, {
        key,
        offset: old?.offset ?? b.line.start,
        at: old?.at ?? b.now,
        endAt: ended ? b.now : old?.endAt,
        ...value,
      });
    },
    get: (key) => map.get(key),
    entries: () => [...map.values()],
    fallback() {
      formatLog(b.line).forEach((f, n) =>
        b.put(`raw:${b.line.start}:${n}`, {
          kind: "event",
          ...f,
          error: f.error || !!v.error || !!v.is_error,
        }),
      );
    },
  };
  for (const line of lines) {
    b.line = line;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line.text);
    } catch {
      parsed = undefined;
    }
    v = obj(parsed);
    const stamp =
      typeof v.timestamp === "string"
        ? Date.parse(v.timestamp)
        : typeof v.timestamp === "number"
          ? v.timestamp
          : NaN;
    b.now = Number.isFinite(stamp) ? stamp : line.at;
    if (line.fragment || !Object.keys(v).length || !read(v, b)) b.fallback();
  }
  return [...map.values()]
    .filter((e) => e.body || e.kind === "tool" || e.kind === "system")
    .sort((a, b) => a.offset - b.offset);
}
