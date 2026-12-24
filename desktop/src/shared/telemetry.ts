/**
 * Axe Desktop's part of the local activity log (`axe telemetry inspect`,
 * docs/user/guides/activity-log.md): every event there is, its fields and
 * what each field may hold. `telemetry-events.json` beside this file is the
 * same list for other readers; a test keeps them equal. The server's and the
 * node's events are in crates/axe-core/src/telemetry/events.json, in the same
 * form.
 *
 * A field holds a number, a yes or no, or a name from a fixed list. There is
 * no kind for text, on purpose: a message, a title or a URL has nowhere to
 * go. Main checks every value against this list before it keeps it
 * (`clean`), whatever the window sent.
 */
import { BUNDLED_PRESETS } from "./canvas/presets";
import { CH, HUB_ACTION_TYPES } from "./ipc";
import type { RcLeaseEndReason } from "./rc";
import controls from "./telemetry-controls.json";
import { SHORTCUT_NAMES } from "./telemetry-note";

export type Kind = "count" | "number" | "bool" | `name:${ListName}`;
type Fields = Readonly<Record<string, Kind>>;

const RC_END = ["ended", "taken_over", "idle", "disabled", "revoked", "denied", "disconnected", "run_ended"] as const satisfies readonly RcLeaseEndReason[];

/** The fixed lists. A name that is not on its list is kept as `other`. */
export const LISTS = {
  channel: Object.values(CH).map((c) => c.replace(/^axe:/, "")),
  action: HUB_ACTION_TYPES,
  outcome: ["ok", "refused", "failed", "unreachable"],
  view: ["app", "browser", "widget", "unknown"],
  stage: ["received", "pointer_down", "pointer_up", "pointer_cancel", "click"],
  button: ["left", "middle", "right", "keyboard"],
  /** `unknown`: nothing registered at or around the place. */
  control: [...controls.exact, ...controls.prefixes.map((p) => p.replace(/-$/, "")), "unknown"].filter((c, i, all) => all.indexOf(c) === i).sort(),
  shortcut: SHORTCUT_NAMES,
  window_change: ["app_active", "app_inactive", "focus", "blur", "show", "hide", "minimize", "restore", "closed"],
  lease_change: ["start", "end"],
  lease_end: RC_END,
  /** A store widget is only ever `custom`. */
  pane: [...BUNDLED_PRESETS.map((w) => w.id.replace(/^axe\./, "")), "custom"],
  pane_change: ["opened", "closed", "shown", "hidden"],
  freeze: ["busy", "unresponsive"],
  input: ["pointer", "key", "other"],
  /** Of the app: its core, its window, or a helper process. */
  part: ["main", "window", "gpu", "utility", "other"],
  error: ["error", "rejection", "react"],
  /** Which of the app's own scripts. */
  script: ["main", "window", "window_part", "preload", "other"],
  crash: ["clean-exit", "abnormal-exit", "killed", "crashed", "oom", "launch-failed", "integrity-failure", "memory-eviction"],
  problem: ["upgrade_failed"],
} as const satisfies Record<string, readonly string[]>;
export type ListName = keyof typeof LISTS;

type EventDef = {
  doc: string;
  /** What it is counted by, an hour at a time. */
  key: Fields;
  /** Whether it has a duration. */
  timed: boolean;
  /** Fields only its one-by-one lines have. */
  single?: Fields;
  /** Every one is also kept in order for an hour, not only errors and slow ones. */
  recent: boolean;
};

export const EVENTS = {
  ipc: {
    doc: "Calls from the window to the app's core, by channel.",
    key: { channel: "name:channel", outcome: "name:outcome" },
    timed: true,
    single: { status: "count" },
    recent: false,
  },
  hub_action: {
    doc: "What the user did to the data the window shows, by type.",
    key: { action: "name:action", outcome: "name:outcome" },
    timed: true,
    single: { status: "count" },
    recent: true,
  },
  press: {
    doc: "Mouse presses, one for each stage a press reached; `press` numbers them. A press in a web page or a store widget has only `received`.",
    key: { stage: "name:stage", view: "name:view", app_active: "bool", window_focused: "bool", control: "name:control" },
    timed: false,
    single: { press: "count", button: "name:button" },
    recent: true,
  },
  shortcut: { doc: "Key chords the app acted on, and the view that had the keyboard.", key: { shortcut: "name:shortcut", view: "name:view" }, timed: false, recent: true },
  window: { doc: "The app and its window: active, focused, shown, hidden.", key: { change: "name:window_change" }, timed: false, recent: true },
  remote_control: {
    doc: "Remote-control leases that started and ended.",
    key: { change: "name:lease_change", reason: "name:lease_end" },
    timed: false,
    recent: true,
  },
  pane: {
    doc: "Panes opened, closed, shown and hidden, by type; `hidden` has how long the pane was visible.",
    key: { pane: "name:pane", change: "name:pane_change" },
    timed: true,
    recent: true,
  },
  freeze: {
    doc: "The window did nothing else for 100 ms or more (busy), or did not answer the system (unresponsive).",
    key: { freeze: "name:freeze" },
    timed: true,
    recent: true,
  },
  slow_input: { doc: "Input the window took 200 ms or more to show.", key: { input: "name:input" }, timed: true, recent: true },
  error: {
    doc: "Errors nothing handled, by their place in the app's scripts.",
    key: { part: "name:part", error: "name:error", script: "name:script", line: "count", column: "count" },
    timed: false,
    recent: false,
  },
  crash: { doc: "Processes of the app that ended by themselves; those of web pages and store widgets are left out.", key: { part: "name:part", reason: "name:crash" }, timed: false, recent: false },
  critical: { doc: "Serious problems. `to_version`: the version an update was to, 18001 for 0.18.1.", key: { problem: "name:problem", to_version: "count" }, timed: false, recent: false },
} as const satisfies Record<string, EventDef>;
export type EventName = keyof typeof EVENTS;

/** One line an hour about the app's main process. */
export const PROCESS_FIELDS = {
  major: "count", minor: "count", patch: "count", build: "count", edge: "bool", after_crash: "bool",
  uptime_seconds: "count", cpu_ms: "number", memory_bytes_peak: "count", singles_left_out: "count",
} as const satisfies Fields;

/** The same as the server's and the node's (events.json `limits`). */
export const LIMITS = { keep_seconds: 7 * 86_400, max_bytes: 50_000_000, recent_seconds: 3600 };

export const BOUNDS_MS = [1, 10, 100, 500] as const;
export const BUCKETS = ["under_1ms", "under_10ms", "under_100ms", "under_500ms", "over_500ms"] as const;

export type Value = number | boolean | string;

const SETS = new Map(Object.entries(LISTS).map(([k, l]) => [k, new Set<string>(l)]));

/** `v` as a field of `kind` may hold it: whatever does not fit becomes 0, false or a fixed name. */
export function clean(kind: Kind, v: unknown): Value {
  if (kind === "bool") return v === true;
  if (kind === "count") return typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : 0;
  if (kind === "number") return typeof v === "number" && Number.isFinite(v) ? Math.round(v * 1000) / 1000 : 0;
  if (v === undefined || v === null) return "none";
  const list = kind.slice("name:".length);
  if (typeof v === "string" && SETS.get(list)?.has(v)) return v;
  return list === "control" ? "unknown" : "other";
}

/** The event list as JSON (`telemetry-events.json`). */
export function eventsJson() {
  const events: Record<string, unknown> = {};
  for (const [name, d] of Object.entries(EVENTS) as [string, EventDef][]) {
    const timed: Fields = d.timed ? { ms: "number" } : {};
    const hour: Record<string, Kind> = { ...d.key, count: "count", ...timed };
    if (d.timed) for (const f of ["max_ms", ...BUCKETS]) hour[f] = f === "max_ms" ? "number" : "count";
    events[name] = { hourly: true, doc: d.doc, fields: hour };
    events[`${name}_single`] = {
      hourly: false,
      doc: d.recent ? "Each one, for an hour; errors and slow ones for seven days." : "One error, or one that took more than 500 ms.",
      fields: { ...d.key, ...d.single, ...timed },
    };
  }
  events.process = { hourly: true, doc: "The app's main process: version, commit (its first 48 bits as a number), time and memory.", fields: PROCESS_FIELDS };
  return {
    limits: LIMITS,
    every_event: { at: "count", at_ms: "count (one-by-one lines: milliseconds after `at`)", seq: "count (one-by-one lines: their order)", run: "count", event: "the event's type" },
    events,
    names: LISTS,
  };
}
