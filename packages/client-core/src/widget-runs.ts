/** `axe.runs`: task and bot runs in one feed, newest start first. */
import { kindIcons } from "@axe-os/tokens";
import { runFailed, type RefsBatchSnapshot, type RunsListItem, type RunsListSnapshot } from "@axe-os/data-hub";
import type { Block, Choice, Row, Tone } from "./blocks";
import { contextLabel, OUTCOME_LABEL, runOutcome } from "./runs";
import { duration, relTime } from "./text";
import { described, NO_VALUES, waiting, type Values } from "./widget";
import { TILE_SIZES } from "./widget-contract";

/** The most runs read, of tasks and bots together; a line below the list says so. */
export const RUNS_LIMIT = 100;

const FILTERS: readonly Choice[] = [
  { value: "all", label: "All" },
  { value: "running", label: "Running" },
  { value: "failed", label: "Failed" },
];

const SOURCES: readonly Choice[] = [
  { value: "all", label: "Task and bot runs" },
  { value: "task", label: "Task runs" },
  { value: "bot", label: "Bot runs" },
];

/** Counts for the summary strip, over the runs read. */
export function runCounts(runs: readonly RunsListItem[]) {
  const c = { running: 0, task: 0, bot: 0, failed: 0 };
  for (const r of runs) {
    if (r.live) {
      c.running++;
      if (r.source === "task") c.task++;
      else c.bot++;
    } else if (runFailed(r)) c.failed++;
  }
  return c;
}

function elapsed(run: RunsListItem, now: number): string {
  const start = Date.parse(run.started_at);
  const end = run.ended_at ? Date.parse(run.ended_at) : now;
  return Number.isFinite(start) && Number.isFinite(end) ? duration(Math.max(0, end - start)) : "";
}

const TONE: Record<ReturnType<typeof runOutcome>, Tone> = { running: "ok", failed: "failed", interrupted: "idle", done: "idle" };

export type RunsData = {
  runs?: RunsListSnapshot;
  /** The titles of the tasks whose runs are shown (one batched lookup). */
  titles?: RefsBatchSnapshot;
};

const read = (s: Values) => ({ filter: FILTERS.find((f) => f.value === s.filter) ?? FILTERS[0]!, source: SOURCES.find((f) => f.value === s.source) ?? SOURCES[0]! });

function rowsOf(d: RunsData, s: Values): readonly RunsListItem[] {
  const { filter, source } = read(s);
  return (d.runs?.runs ?? []).filter(
    (r) => (source.value === "all" || r.source === source.value) && (filter.value === "all" || (filter.value === "running" ? r.live : runFailed(r))),
  );
}

function titleOf(d: RunsData, task: number): string {
  const title = d.titles?.refs[`task:${task}`]?.title;
  return typeof title === "string" ? title : "";
}

export const runs = described<RunsData>()({
  id: "axe.runs",
  title: "Runs",
  icon: kindIcons.runs,
  search: { hint: "Task and bot runs", words: "runs run running activity live sessions" },
  overview: true,
  tileSizes: TILE_SIZES,
  heading: () => "Activity",
  inputs: NO_VALUES,
  settings: {
    type: "object",
    additionalProperties: false,
    properties: {
      filter: { type: "string", enum: ["all", "running", "failed"] },
      source: { type: "string", enum: ["all", "task", "bot"] },
    },
  },
  defaults: { filter: "all", source: "all" },
  views: ["runs.list", "refs.batch"],

  reads: (s, d) => {
    const ids = new Set(rowsOf(d, s).flatMap((r) => (r.source === "task" ? [r.task_id] : [])));
    const refs = [...ids].sort((a, b) => a - b).map((id) => `task:${id}`);
    return { runs: { kind: "runs.list", limit: RUNS_LIMIT }, ...(refs.length > 0 ? { titles: { kind: "refs.batch", refs } } : {}) };
  },

  // Live durations tick each second; with nothing running a minute is enough for "started" times.
  tick: (d) => (d.runs?.runs.some((r) => r.live) ? 1000 : 60_000),

  head: (d, s) => {
    const { filter, source } = read(s);
    const title = [filter.label, source.value === "all" ? "" : source.label].filter(Boolean).join(" · ");
    const snap = d.runs;
    const spoken = snap?.status === "ready" ? `${rowsOf(d, s).length} runs` : "";
    if (waiting(snap, snap?.runs.length ?? 0)) return { title, state: "loading", spoken };
    if (snap?.status === "error") return { title, state: "error", error: snap.error ?? "Failed to load runs", badge: { text: "Error", tone: "danger" }, spoken };
    const running = snap?.status === "ready" ? runCounts(snap.runs).running : 0;
    return { title, state: "ready", spoken, ...(running > 0 ? { badge: { text: `${running} running`, tone: "info" } } : {}) };
  },

  describe: (d, s, now) => {
    const { filter, source } = read(s);
    const snap = d.runs;
    const counts = snap?.status === "ready" ? runCounts(snap.runs) : null;
    const stat = (label: string, value: number | undefined, tone: Tone) => ({ label, value: value ?? null, mark: { tone } });
    const out: Block[] = [
      {
        type: "stats",
        label: "Runs",
        items: [stat("Running", counts?.running, "ok"), stat("In tasks", counts?.task, "ok"), stat("In bots", counts?.bot, "ok"), stat("Failed", counts?.failed, "failed")],
      },
      {
        type: "filters",
        items: [
          { kind: "pills", key: "filter", label: "Show", value: filter.value, options: FILTERS },
          { kind: "select", key: "source", label: "Runs of", value: source.value, options: SOURCES },
        ],
      },
    ];
    const rows = rowsOf(d, s);
    const all = snap?.runs.length ?? 0;
    if (waiting(snap, snap?.runs.length ?? 0)) out.push({ type: "loading", label: "Loading runs…", rows: 4 });
    else if (snap?.status === "error")
      out.push({
        type: "notice",
        kind: "error",
        text: `Unable to load runs: ${snap.error ?? "unknown error"}`,
        action: { label: "Retry", action: { reload: "runs" } },
      });
    else if (rows.length === 0)
      out.push({
        type: "notice",
        kind: "empty",
        text: filter.value === "running" ? "Nothing is running." : filter.value === "failed" ? "No failed runs recently." : "No runs yet.",
        ...(filter.value !== "all" || source.value !== "all" ? { action: { label: "Show all runs", action: { set: { filter: "all", source: "all" } } } } : {}),
      });
    else
      out.push(
        {
          type: "list",
          label: "Runs",
          rows: rows.map((r): Row => {
            const outcome = runOutcome(r);
            return {
              key: `${r.source}-${r.id}`,
              mark: { tone: TONE[outcome], live: outcome === "running" },
              state: OUTCOME_LABEL[outcome],
              ...(r.source === "task"
                ? { id: `#${r.task_id}`, title: titleOf(d, r.task_id) || `Run #${r.id}`, about: `Task #${r.task_id} · run #${r.id}` }
                : { name: r.bot, title: contextLabel(r.context), about: `Bot ${r.bot} · run #${r.id}` }),
              detail: (r.live && r.current_activity) || "",
              where: r.agent,
              took: elapsed(r, now),
              time: { text: relTime(r.started_at, now), at: r.started_at },
              action: { open: `run:${r.source}/${r.id}` },
            };
          }),
        },
        { type: "text", text: `${rows.length < all ? "From the" : "The"} latest ${all === 1 ? "run" : `${all} runs`} of tasks and bots, newest first.`, quiet: true },
      );
    return out;
  },
});
