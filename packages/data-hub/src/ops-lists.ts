/**
 * `services.list`, `service.logs`, `node.metrics`, `goals.list` and
 * `routines.list` shaping (pure, no I/O).
 *
 * Services and routines are projected to what a read-only view shows: a
 * service loses its `env`, `command`, `cwd`, folder key, log path and tunnel
 * address (env is stored in plain text and may hold secrets); a routine loses
 * its task spec and pre-check command. A service log keeps its text only
 * (the reply's embedded service declaration, with its env, is dropped).
 */
import type { Goal, RoutineSummary, Service, ServiceLog, ServiceSummary } from "@axe-os/api-types";
import type { ViewSpec } from "./types";

type Spec<K extends ViewSpec["kind"]> = Extract<ViewSpec, { kind: K }>;

const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);
const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** A service as a read-only view shows it: no env, command, paths or tunnel address. */
export function serviceSummary(s: Service): ServiceSummary {
  const st: Record<string, unknown> = isObj(s.status) ? (s.status as unknown as Record<string, unknown>) : {};
  const schedule = isObj(s.schedule) ? (s.schedule as unknown as Record<string, unknown>) : null;
  const opt = <K extends string>(k: K, v: unknown) => (str(v) ? { [k]: str(v) } : {});
  return {
    name: s.name,
    bot: typeof s.bot === "string" ? s.bot : "",
    ...opt("owner", s.owner),
    enabled: s.enabled === true,
    kind: schedule ? "cron" : "daemon",
    ...(schedule ? { schedule: `${str(schedule.cron) ?? ""} ${str(schedule.timezone) ?? "UTC"}`.trim() } : {}),
    restart: typeof s.restart === "string" ? s.restart : "",
    ...opt("node", s.node),
    labels: strs(s.labels),
    tunnel: typeof s.tunnel === "number",
    status: {
      state: typeof st.state === "string" ? st.state : "",
      ...opt("started_at", st.started_at),
      restarts: num(st.restarts),
      failures: num(st.failures),
      ...opt("last_exit", st.last_exit),
      ...opt("next_start_at", st.next_start_at),
      ...opt("crash_loop_since", st.crash_loop_since),
      ...opt("error", st.error),
      ...opt("finished_at", st.finished_at),
      ...opt("next_run_at", st.next_run_at),
      ...opt("dispatcher", st.dispatcher),
      ...opt("reported_at", st.reported_at),
    },
    created_at: typeof s.created_at === "string" ? s.created_at : "",
    updated_at: typeof s.updated_at === "string" ? s.updated_at : "",
    ...opt("waiting", s.waiting),
    ...opt("may_still_run", s.may_still_run),
  };
}

/** Services as summaries, by name; malformed rows are skipped. */
export function serviceSummaries(list: readonly unknown[]): ServiceSummary[] {
  return list
    .filter((s): s is Service => isObj(s) && typeof s.name === "string")
    .map(serviceSummary)
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * A service's state as people read it (`Service::display_state`):
 * `crash-looping` while it loops and is on; `pending` or `stopped` before a
 * node reported it; else the reported state.
 */
export function serviceState(s: Pick<ServiceSummary, "enabled" | "status">): string {
  if (s.status.crash_loop_since && s.enabled) return "crash-looping";
  if (!s.status.state) return s.enabled ? "pending" : "stopped";
  return s.status.state;
}

/** Whether a service is failing: crash looping, could not start, or its last scheduled run failed. */
export function serviceFailing(s: ServiceSummary): boolean {
  const state = serviceState(s);
  if (state === "crash-looping" || state === "backoff") return true;
  if (s.status.error && s.enabled) return true;
  const exit = s.status.last_exit;
  return s.kind === "cron" && Boolean(exit) && exit !== "exit 0";
}

/** A log tail reply read defensively: its text, else why the node could not give it. */
export function serviceLogFrom(v: unknown): ServiceLog {
  const r = isObj(v) ? v : {};
  const text = typeof r.text === "string" ? r.text : null;
  const unavailable = str(r.unavailable) ?? str(r.error) ?? (text === null ? "No log from its node" : null);
  return { text, unavailable: text === null ? unavailable : null };
}

/** A routine as a read-only view shows it: no task spec, no pre-check. Null for a malformed row. */
export function routineSummary(v: unknown): RoutineSummary | null {
  if (!isObj(v) || typeof v.id !== "number") return null;
  const repos = Array.isArray(v.repos) ? strs(v.repos) : undefined;
  return {
    id: v.id,
    name: str(v.name) ?? `routine ${v.id}`,
    cron: typeof v.cron === "string" ? v.cron : "",
    timezone: str(v.timezone) ?? "UTC",
    title: typeof v.title === "string" ? v.title : "",
    ...(str(v.owner) ? { owner: str(v.owner) } : {}),
    labels: strs(v.labels),
    ...(repos ? { repos } : {}),
    ...(str(v.agent) ? { agent: str(v.agent) } : {}),
    ...(str(v.model) ? { model: str(v.model) } : {}),
    enabled: v.enabled === true,
    archived: v.archived === true,
    next_at: num(v.next_at),
    latest_task: typeof v.latest_task === "number" ? v.latest_task : null,
    created_at: typeof v.created_at === "string" ? v.created_at : "",
    updated_at: typeof v.updated_at === "string" ? v.updated_at : "",
  };
}

/** Routines as summaries, newest first (the server's order), archived last. */
export function routineSummaries(list: readonly unknown[]): RoutineSummary[] {
  const out: RoutineSummary[] = [];
  for (const r of list) {
    const s = routineSummary(r);
    if (s) out.push(s);
  }
  return out.sort((a, b) => Number(a.archived) - Number(b.archived) || b.id - a.id);
}

/** Goal states in the order a list reads them: open work first. */
const GOAL_ORDER = ["active", "proposed", "paused", "done", "dropped"];

/** Goals by state (active, proposed, paused, done, dropped), then name. */
export function sortGoals(goals: readonly Goal[]): Goal[] {
  const rank = (g: Goal) => {
    const i = GOAL_ORDER.indexOf(g.state);
    return i < 0 ? GOAL_ORDER.length : i;
  };
  return [...goals].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
}

export function servicesListKey(spec: Spec<"services.list">): string {
  return `services.list:${spec.owner ?? ""}:${spec.label ?? ""}`;
}

export function serviceLogsKey(spec: Spec<"service.logs">): string {
  return `service.logs:${spec.name}:${spec.lines ?? ""}`;
}

export function nodeMetricsKey(spec: Spec<"node.metrics">): string {
  return `node.metrics:${spec.node ?? ""}:${spec.range ?? ""}`;
}

export function goalsListKey(spec: Spec<"goals.list">): string {
  return `goals.list:${spec.state ?? ""}:${spec.bot ?? ""}:${spec.label ?? ""}`;
}

export function routinesListKey(spec: Spec<"routines.list">): string {
  return `routines.list:${spec.owner ?? ""}:${spec.label ?? ""}`;
}
