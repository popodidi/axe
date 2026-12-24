/**
 * Totals in memory, and when they are written: the Desktop counterpart of
 * crates/axe-core/src/telemetry/recorder.rs. `see` updates a map and returns;
 * the files are written a few seconds later without holding the app up.
 * Whatever fails there (a full disk, a folder it may not write) is dropped:
 * the app never sees it. With nothing to write there is no timer either.
 */
import { BOUNDS_MS, BUCKETS, EVENTS, PROCESS_FIELDS, clean, type EventName, type Kind, type Value } from "../../shared/telemetry";
import type { Line, TelemetryStore } from "./store";

const HOUR = 3600;
/** How soon what happened is on disk. */
const TICK_MS = 5000;
/** The first time it is sooner, so that a short session is kept too. */
const FIRST_TICK_MS = 1000;
/** How often the current hour's counts are: what a crash loses. */
const CHECKPOINT_S = 60;
/** Slower than this is also recorded on its own. */
export const SLOW_MS = 500;
/** Errors and slow calls a minute; more are only counted. */
const SINGLES_A_MINUTE = 60;
/** Events kept in order a minute, and waiting to be written. */
const RECENT_A_MINUTE = 1200;
/** Keys an hour. The fixed lists allow more, no real session comes near. */
const MAX_KEYS = 5000;

export type Seen = {
  ms?: number;
  /** Kept on its own for seven days, whatever it took. */
  error?: boolean;
  /** A long time is no fault of its own (how long a pane was open). */
  waits?: boolean;
  /** Unix ms, when it is not now. */
  at?: number;
};

type Total = { event: EventName; key: Record<string, Value>; count: number; ms: number; most: number; buckets: number[] };

/** What the hourly line about this process says (`PROCESS_FIELDS`). */
export type ProcessInfo = {
  version: string;
  commit: string | null;
  edge: boolean;
  /** An installed release, whose tag is on GitHub. */
  released?: boolean;
};
export type Usage = () => { cpuMs: number; memoryBytes: number };

const defaultUsage: Usage = () => {
  const c = process.cpuUsage();
  return { cpuMs: (c.user + c.system) / 1000, memoryBytes: process.memoryUsage.rss() };
};

export class Recorder {
  private store: TelemetryStore | null = null;
  private off = false;
  private stopped = false;
  private readonly started: number;
  private readonly run: number;
  /** The app that ran before this one did not stop by itself. Known after the first write. */
  crashed = false;
  private hour: number;
  private totals = new Map<string, Total>();
  private closed: Line[] = [];
  private singles: Line[] = [];
  private recent: Line[] = [];
  /** Being written now. */
  private inFlight: { day: Line[]; recent: Line[] } | null = null;
  private seq = 0;
  private minute = { at: 0, singles: 0, recent: 0 };
  private leftOut = 0;
  private said = { up: 0, cpuMs: 0 };
  private memoryPeak = 0;
  private checkpointed = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly info: ProcessInfo,
    /** Opens the files, or null: nothing is to be recorded. Asked once, at the first write. */
    private readonly open: () => Promise<{ store: TelemetryStore; crashed: boolean } | null>,
    private readonly now: () => number = Date.now,
    private readonly usage: Usage = defaultUsage,
  ) {
    this.started = this.now();
    this.run = Math.floor(this.started / 1000);
    this.hour = Math.floor(this.run / HOUR) * HOUR;
  }

  get recording() {
    return !this.off && !this.stopped;
  }

  /** Records one thing. `extra`: fields only its own line has. Every value is checked against the event's list. */
  see<E extends EventName>(event: E, key: Partial<Record<keyof (typeof EVENTS)[E]["key"], unknown>>, extra: Record<string, unknown> = {}, seen: Seen = {}) {
    if (!this.recording) return;
    const def: { key: Readonly<Record<string, Kind>>; timed: boolean; recent: boolean; single?: Readonly<Record<string, Kind>> } = EVENTS[event];
    const at = clean("count", Math.floor(seen.at ?? this.now())) as number;
    const ms = Math.max(0, clean("number", seen.ms) as number);
    const k = fieldsOf(def.key, key);
    this.roll();
    const id = `${event} ${Object.values(k).join(" ")}`;
    let t = this.totals.get(id);
    if (!t && this.totals.size < MAX_KEYS) this.totals.set(id, (t = { event, key: k, count: 0, ms: 0, most: 0, buckets: BUCKETS.map(() => 0) }));
    if (t) {
      t.count++;
      t.ms += ms;
      t.most = Math.max(t.most, ms);
      const b = BOUNDS_MS.findIndex((x) => ms <= x);
      t.buckets[b < 0 ? BOUNDS_MS.length : b]++;
    }
    const keep = seen.error || (def.timed && !seen.waits && ms > SLOW_MS);
    if (keep || def.recent) {
      const m = Math.floor(at / 60_000);
      if (m !== this.minute.at) this.minute = { at: m, singles: 0, recent: 0 };
      const [list, count, most] = keep ? [this.singles, "singles", SINGLES_A_MINUTE] as const : [this.recent, "recent", RECENT_A_MINUTE] as const;
      // The second bound holds while the files cannot be written.
      if (this.minute[count] < most && list.length < 5 * most) {
        this.minute[count]++;
        const line = { at: Math.floor(at / 1000), at_ms: at % 1000, seq: ++this.seq, run: this.run, event: `${event}_single`, ...k, ...fieldsOf(def.single ?? {}, extra), ...(def.timed ? { ms } : {}) };
        list.push({ at: line.at, text: JSON.stringify(line) });
      } else this.leftOut++;
    }
    this.wake();
  }

  private wake() {
    if (this.timer || this.inFlight || !this.recording) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.write();
    }, this.store ? TICK_MS : FIRST_TICK_MS);
    this.timer.unref?.();
  }

  /** Ends the hour that is over. */
  private roll() {
    const now = Math.floor(this.now() / 1000);
    const hour = Math.floor(now / HOUR) * HOUR;
    if (hour === this.hour) return;
    this.closed.push(...this.lines());
    // Days without a file to write to: the oldest go.
    this.closed.splice(0, this.closed.length - 2 * MAX_KEYS);
    const u = this.usage();
    this.said = { up: this.now() - this.started, cpuMs: u.cpuMs };
    this.hour = hour;
    this.totals = new Map();
    this.leftOut = 0;
    this.memoryPeak = 0;
  }

  /** The current hour's counts as lines. */
  private lines(): Line[] {
    const line = (event: string, fields: Record<string, Value>): Line => ({ at: this.hour, text: JSON.stringify({ at: this.hour, run: this.run, event, ...fields }) });
    const out = [...this.totals.values()].map((t) => {
      const timed: Record<string, Value> = {};
      if (EVENTS[t.event].timed) {
        timed.ms = clean("number", t.ms);
        timed.max_ms = clean("number", t.most);
        // A bucket that is not written is 0.
        t.buckets.forEach((n, i) => n > 0 && (timed[BUCKETS[i]] = n));
      }
      return line(t.event, { ...t.key, count: t.count, ...timed });
    });
    const u = this.usage();
    this.memoryPeak = Math.max(this.memoryPeak, u.memoryBytes);
    const [major, minor, patch] = this.info.version.split(/[.\-+]/).map(Number);
    out.push(
      line(
        "process",
        fieldsOf(PROCESS_FIELDS, {
          major, minor, patch,
          build: /^[0-9a-f]{12}/.test(this.info.commit ?? "") ? parseInt(this.info.commit!.slice(0, 12), 16) : 0,
          edge: this.info.edge,
          after_crash: this.crashed,
          uptime_seconds: Math.floor((this.now() - this.started - this.said.up) / 1000),
          cpu_ms: Math.max(0, u.cpuMs - this.said.cpuMs),
          memory_bytes_peak: this.memoryPeak,
          singles_left_out: this.leftOut,
        }),
      ),
    );
    return out;
  }

  /** Writes what is due. Never throws. */
  async write(): Promise<void> {
    if (!this.recording || this.inFlight) return;
    this.inFlight = { day: [], recent: [] };
    try {
      if (!this.store) {
        const o = await this.open();
        if (this.stopped) return;
        if (!o) {
          this.turnOff();
          return;
        }
        this.store = o.store;
        this.crashed = o.crashed;
      }
      this.roll();
      const now = Math.floor(this.now() / 1000);
      const singles = this.singles.splice(0);
      const closed = this.closed.splice(0);
      this.inFlight = { day: [...singles, ...closed], recent: this.recent.splice(0) };
      await this.store.append(singles, now);
      await this.store.appendRecent(this.inFlight.recent, now);
      if (closed.length) await this.store.close(closed, now);
      if (closed.length || now - this.checkpointed >= CHECKPOINT_S) {
        this.checkpointed = now;
        await this.store.checkpoint(this.lines().map((l) => l.text));
      } else this.dirty = true;
    } catch {
      // Lost; the next events are tried again.
      if (!this.store) this.turnOff();
    } finally {
      this.inFlight = null;
    }
    if (this.singles.length || this.recent.length || this.dirty) {
      this.dirty = false;
      this.wake();
    }
  }
  /** Counts the last checkpoint does not have. */
  private dirty = false;

  private turnOff() {
    this.off = true;
    this.totals.clear();
    this.singles = [];
    this.recent = [];
    this.closed = [];
  }

  /** The app quits: what is left is written at once. */
  stop() {
    if (!this.recording) return;
    const now = Math.floor(this.now() / 1000);
    this.roll();
    const { day, recent } = this.inFlight ?? { day: [], recent: [] };
    const unsure = this.inFlight !== null;
    const lines = [...day, ...this.singles, ...this.closed, ...this.lines()];
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    try {
      this.store?.last(lines, [...recent, ...this.recent], now, unsure);
    } catch {
      // Lost.
    }
  }
}

function fieldsOf(def: Readonly<Record<string, Kind>>, from: Record<string, unknown>): Record<string, Value> {
  const out: Record<string, Value> = {};
  for (const [f, kind] of Object.entries(def)) out[f] = clean(kind, from[f]);
  return out;
}
