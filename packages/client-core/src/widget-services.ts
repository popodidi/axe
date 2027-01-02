/** `axe.services`: every service with its state; a row opens the tail of its log. */
import type { NodeSummary, ServiceSummary } from "@axe-os/api-types";
import { serviceFailing, serviceState, type NodesListSnapshot, type ServiceLogsSnapshot, type ServicesListSnapshot } from "@axe-os/data-hub";
import { kindIcons } from "@axe-os/tokens";
import type { Block, Choice, Row, Tone } from "./blocks";
import { withoutHints } from "./node-manage";
import { nodeTitle } from "./nodes";
import { botName, described, NO_VALUES, text, waiting, type Values } from "./widget";
import { TILE_SIZES } from "./widget-contract";

/** Lines of log an open row shows. */
export const SERVICE_LOG_LINES = 100;

const FILTERS: readonly Choice[] = [
  { value: "all", label: "All" },
  { value: "daemon", label: "Long-running" },
  { value: "cron", label: "Scheduled" },
  { value: "failing", label: "Failing" },
];

/** A service's tone: running ok, failing, waiting (starting, backoff, pending) warn, else idle. */
export function serviceTone(s: ServiceSummary): Tone {
  if (serviceFailing(s)) return "failed";
  const state = serviceState(s);
  if (state === "running") return "ok";
  if (state === "starting" || state === "stopping" || state === "pending") return "warn";
  return "idle";
}

const STATE_WORD: Record<string, string> = {
  running: "Running",
  starting: "Starting",
  stopping: "Stopping",
  stopped: "Stopped",
  exited: "Exited",
  backoff: "Restarting",
  scheduled: "Scheduled",
  pending: "Pending",
  "crash-looping": "Crash looping",
};

/** A state as a word: `crash-looping` -> `Crash looping`. */
export function stateWord(s: ServiceSummary): string {
  const state = serviceState(s);
  if (!s.enabled && state !== "running") return "Off";
  return STATE_WORD[state] ?? state.charAt(0).toUpperCase() + state.slice(1);
}

const epochMs = (at?: string) => {
  const t = at ? Date.parse(at) : NaN;
  return Number.isFinite(t) ? t : null;
};

/** `45s`, `12m`, `3h 5m`, `2d 4h`. */
function span(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) {
    const m = Math.floor((s % 3600) / 60);
    return `${Math.floor(s / 3600)}h${m ? ` ${m}m` : ""}`;
  }
  const h = Math.floor((s % 86400) / 3600);
  return `${Math.floor(s / 86400)}d${h ? ` ${h}h` : ""}`;
}

/** The time column: uptime while running, the next restart in backoff, a scheduled service's next run. */
export function serviceTime(s: ServiceSummary, now: number): string {
  const state = serviceState(s);
  const started = epochMs(s.status.started_at);
  if (state === "running" && started !== null) return s.kind === "cron" ? `running ${span(now - started)}` : `up ${span(now - started)}`;
  if (s.kind === "cron") {
    const next = epochMs(s.status.next_run_at);
    return s.enabled && next !== null ? `next in ${span(next - now)}` : "";
  }
  const next = epochMs(s.status.next_start_at);
  if ((state === "backoff" || state === "crash-looping") && next !== null) return `restart in ${span(next - now)}`;
  return "";
}

/** The quiet second line: what it waits for, why it fails, else its schedule, else how its last process ended. */
export function serviceDetail(s: ServiceSummary): string {
  if (s.waiting) return withoutHints(s.waiting);
  if (s.status.error) return s.status.error;
  const parts: string[] = [];
  if (s.schedule) parts.push(s.schedule);
  if (s.status.last_exit && (s.kind === "cron" || serviceState(s) !== "running")) parts.push(`last ${s.status.last_exit}`);
  if (s.status.restarts > 0) parts.push(`${s.status.restarts} restart${s.status.restarts === 1 ? "" : "s"}`);
  return parts.join(" · ");
}

/** Counts for the summary strip. */
export function serviceCounts(services: readonly ServiceSummary[]) {
  const c = { running: 0, scheduled: 0, failing: 0, stopped: 0 };
  for (const s of services) {
    if (serviceFailing(s)) c.failing++;
    else if (s.kind === "cron" && s.enabled) c.scheduled++;
    else if (serviceState(s) === "running") c.running++;
    else if (!s.enabled || serviceState(s) === "stopped" || serviceState(s) === "exited") c.stopped++;
  }
  return c;
}

const NO_NODE = "No node";

/**
 * A service's node (`node:<id>`) as a person reads it: the node's host name
 * when known. Once the list was read (`ready`), a node it lacks was removed.
 */
export function serviceNodeLabel(node: string, nodes: readonly NodeSummary[], ready: boolean): string {
  const id = node.startsWith("node:") ? node.slice(5) : node;
  const known = nodes.find((n) => n.name === id);
  if (known) return nodeTitle(known);
  if (ready) return NO_NODE;
  return /^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(id) ? id.slice(0, 8) : id;
}

export type ServicesData = { services?: ServicesListSnapshot; nodes?: NodesListSnapshot; [log: `log:${string}`]: ServiceLogsSnapshot | undefined };

const read = (s: Values) => ({ filter: FILTERS.find((f) => f.value === s.filter) ?? FILTERS[0]!, node: text(s.node), open: text(s.open) });

function rowsOf(d: ServicesData, s: Values): readonly ServiceSummary[] {
  const { filter, node } = read(s);
  return (d.services?.services ?? []).filter(
    (x) => (!node || x.node === node) && (filter.value === "all" || (filter.value === "failing" ? serviceFailing(x) : x.kind === filter.value)),
  );
}

const nodeLabel = (d: ServicesData, node: string) => serviceNodeLabel(node, d.nodes?.nodes ?? [], d.nodes?.status === "ready");

function nodeChoices(d: ServicesData, picked: string): Choice[] {
  const names = new Set<string>();
  for (const s of d.services?.services ?? []) if (s.node) names.add(s.node);
  if (picked) names.add(picked);
  // A removed node is no choice; one still picked stays, so the filter can be cleared.
  const all = [...names].map((n) => ({ value: n, label: nodeLabel(d, n) })).filter((o) => o.label !== NO_NODE || o.value === picked);
  return [{ value: "", label: "All nodes" }, ...all.sort((a, b) => a.label.localeCompare(b.label))];
}

/** The tail of one service's log, read from its node while its row is open. */
export function serviceLogBlocks(name: string, snap: ServiceLogsSnapshot | undefined): Block[] {
  if (waiting(snap, snap?.log ? 1 : 0)) return [{ type: "loading", label: "Loading its log…", rows: 3 }];
  const note = (said: string): Block[] => [{ type: "text", text: said, quiet: true }];
  if (snap?.status === "error") return note(`Unable to read its log: ${snap.error ?? "unknown error"}`);
  const log = snap?.log?.text ?? null;
  if (log === null) return note(snap?.log?.unavailable ?? "No log from its node.");
  if (log.trim() === "") return note("Its log is empty.");
  return [{ type: "log", label: `Log of ${name}`, text: log.replace(/\n$/, "") }, ...note(`The last ${SERVICE_LOG_LINES} lines, from its node.`)];
}

export const services = described<ServicesData>()({
  id: "axe.services",
  title: "Services",
  icon: kindIcons.services,
  search: { hint: "Long-running and scheduled services", words: "services service daemons cron scheduled logs" },
  overview: true,
  tileSizes: TILE_SIZES,
  heading: () => "All services",
  inputs: NO_VALUES,
  settings: {
    type: "object",
    additionalProperties: false,
    properties: {
      filter: { type: "string", enum: ["all", "daemon", "cron", "failing"] },
      node: { type: "string", maxLength: 128 },
    },
  },
  defaults: { filter: "all" },
  views: ["services.list", "service.logs", "nodes.list"],

  reads: (s, d) => {
    const { open } = read(s);
    return {
      services: { kind: "services.list" },
      nodes: { kind: "nodes.list" },
      ...(open && rowsOf(d, s).some((x) => x.name === open) ? { [`log:${open}`]: { kind: "service.logs", name: open, lines: SERVICE_LOG_LINES } } : {}),
    };
  },

  tick: () => 30_000,

  head: (d, s) => {
    const { filter, node } = read(s);
    const title = [filter.label, node && nodeLabel(d, node)].filter(Boolean).join(" · ");
    const snap = d.services;
    const spoken = snap?.status === "ready" ? `${rowsOf(d, s).length} services` : "";
    if (waiting(snap, snap?.services.length ?? 0)) return { title, state: "loading", spoken };
    if (snap?.status === "error") return { title, state: "error", error: snap.error ?? "Failed to load services", badge: { text: "Error", tone: "danger" }, spoken };
    const failing = snap?.status === "ready" ? serviceCounts(snap.services).failing : 0;
    return { title, state: "ready", spoken, ...(failing > 0 ? { badge: { text: `${failing} failing`, tone: "danger" } } : {}) };
  },

  describe: (d, s, now) => {
    const { filter, node, open } = read(s);
    const snap = d.services;
    const all = snap?.services ?? [];
    const counts = snap?.status === "ready" ? serviceCounts(all) : null;
    // A zero count needs no attention: its mark goes quiet whatever it counts.
    const stat = (label: string, value: number | undefined, tone: Tone) => ({ label, value: value ?? null, mark: { tone: value === 0 ? "idle" : tone } as const });
    const out: Block[] = [
      {
        type: "stats",
        label: "Services",
        items: [
          stat("Running", counts?.running, "ok"),
          stat("Scheduled", counts?.scheduled, "idle"),
          stat("Failing", counts?.failing, "failed"),
          stat("Stopped", counts?.stopped, "idle"),
        ],
      },
      {
        type: "filters",
        items: [
          { kind: "pills", key: "filter", label: "Show", value: filter.value, options: FILTERS },
          { kind: "select", key: "node", label: "Node", value: node, options: nodeChoices(d, node) },
        ],
      },
    ];
    const rows = rowsOf(d, s);
    if (waiting(snap, all.length)) out.push({ type: "loading", label: "Loading services…", rows: 4 });
    else if (snap?.status === "error")
      out.push({
        type: "notice",
        kind: "error",
        text: `Unable to load services: ${snap.error ?? "unknown error"}`,
        action: { label: "Retry", action: { reload: "services" } },
      });
    else if (rows.length === 0)
      out.push({
        type: "notice",
        kind: "empty",
        text: filter.value === "failing" ? "No service is failing." : all.length === 0 ? "No services yet." : "No services match.",
        ...((filter.value !== "all" || node) && all.length > 0 ? { action: { label: "Show all services", action: { set: { filter: "all", node: "" } } } } : {}),
      });
    else
      out.push({
        type: "list",
        label: "Services",
        rows: rows.map(
          (x): Row => ({
            key: x.name,
            mark: { tone: serviceTone(x) },
            state: stateWord(x),
            title: x.name,
            by: x.bot || botName(x.owner),
            detail: serviceDetail(x),
            where: x.node ? nodeLabel(d, x.node) : "",
            time: { text: serviceTime(x, now) },
            action: { set: { open: open === x.name ? undefined : x.name } },
            inside: open === x.name ? serviceLogBlocks(x.name, d[`log:${x.name}`]) : null,
          }),
        ),
      });
    return out;
  },
});
