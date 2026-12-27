/**
 * Bundled `axe.services` preset (`canvas.widget.v1`, Tier 1, read-only in v1).
 *
 * Every service (`GET /api/services`, the data hub's `services.list`): counts
 * of running, scheduled, failing and stopped services, a filter row
 * (all, long-running, scheduled, failing; one node) and a list with each
 * service's owner, state as a dot and text tone, node and uptime or next run.
 * Clicking a service opens the tail of its log below it (`service.logs`,
 * read on its node). No actions and no CLI hints: chat stays the mutation
 * surface.
 */
import { useEffect, useMemo, useState } from "react";
import type { NodeSummary, ServiceSummary } from "@axe-os/api-types";
import { Alert, Button, Select, Skeleton, type Option } from "@axe-os/ui";
import { serviceFailing, serviceState, type NodesListSnapshot, type ServiceLogsSnapshot, type ServicesListSnapshot } from "@axe-os/data-hub";
import type { CanvasBoxHost, PaneInstance } from "../../../shared/canvas/contract";
import { nodeTitle } from "./fleet-preset";
import { Chevron, Pills, Stat, useConfigure, useNow, type Tone } from "./overview-parts";
import styles from "./overview-preset.module.css";

export type ServicesFilter = "all" | "daemon" | "cron" | "failing";

/** Lines of log the drawer shows. */
export const SERVICE_LOG_LINES = 100;

const FILTERS: { id: ServicesFilter; label: string }[] = [
  { id: "all", label: "All" },
  { id: "daemon", label: "Long-running" },
  { id: "cron", label: "Scheduled" },
  { id: "failing", label: "Failing" },
];

function filterOf(v: unknown): ServicesFilter {
  return v === "daemon" || v === "cron" || v === "failing" ? v : "all";
}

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
export function span(ms: number): string {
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

/** The quiet second line: why it fails, else its schedule, else how its last process ended. */
export function serviceDetail(s: ServiceSummary): string {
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

const NO_NODE = "No node";
const owner = (s: ServiceSummary) => s.bot || (s.owner?.startsWith("bot:") ? s.owner.slice(4) : (s.owner ?? ""));

type ServicesUiState = { open?: string };

export function ServicesPreset({ pane, host }: { pane: PaneInstance; host: CanvasBoxHost }) {
  const configure = useConfigure(pane, host);
  const filter = filterOf(pane.config.filter);
  const node = typeof pane.config.node === "string" ? pane.config.node : "";
  const now = useNow(30_000);
  const [snap, setSnap] = useState<ServicesListSnapshot | null>(null);
  useEffect(() => host.hub.subscribe({ kind: "services.list" }, (s) => setSnap(s)), [host]);
  const [nodesSnap, setNodesSnap] = useState<NodesListSnapshot | null>(null);
  useEffect(() => host.hub.subscribe({ kind: "nodes.list" }, (s) => setNodesSnap(s)), [host]);
  const nodeList = useMemo(() => nodesSnap?.nodes ?? [], [nodesSnap]);
  const nodesReady = nodesSnap?.status === "ready";
  const nodeLabel = (n: string) => serviceNodeLabel(n, nodeList, nodesReady);
  const [open, setOpenState] = useState<string | null>(() => host.getState<ServicesUiState>()?.open ?? null);
  const setOpen = (name: string | null) => {
    setOpenState(name);
    host.setState<ServicesUiState>({ ...(host.getState<ServicesUiState>() ?? {}), open: name ?? undefined });
  };

  const all = useMemo(() => snap?.services ?? [], [snap]);
  const ready = snap?.status === "ready";
  const counts = useMemo(() => (ready ? serviceCounts(all) : null), [ready, all]);
  const nodeOptions = useMemo<Option[]>(() => {
    const names = new Set<string>();
    for (const s of all) if (s.node) names.add(s.node);
    if (node) names.add(node);
    // A removed node is no choice; one still picked stays, so the filter can be cleared.
    const opts = [...names].map((n) => ({ value: n, label: serviceNodeLabel(n, nodeList, nodesReady) })).filter((o) => o.label !== NO_NODE || o.value === node);
    return [{ value: "", label: "All nodes" }, ...opts.sort((a, b) => a.label.localeCompare(b.label))];
  }, [all, node, nodeList, nodesReady]);
  const rows = useMemo(
    () =>
      all.filter(
        (s) =>
          (!node || s.node === node) &&
          (filter === "all" || (filter === "failing" ? serviceFailing(s) : s.kind === filter)),
      ),
    [all, filter, node],
  );

  const scopeTitle = [FILTERS.find((f) => f.id === filter)?.label ?? "All", node && nodeLabel(node)].filter(Boolean).join(" · ");
  useEffect(() => {
    if (!snap || snap.status === "idle" || (snap.status === "loading" && snap.services.length === 0)) {
      host.setReadiness("loading");
      host.setTitle(scopeTitle);
    } else if (snap.status === "error") {
      host.setReadiness("error", snap.error ?? "Failed to load services");
      host.setTitle(scopeTitle, { text: "Error", tone: "danger" });
    } else {
      host.setReadiness("ready");
      const failing = counts?.failing ?? 0;
      host.setTitle(scopeTitle, failing > 0 ? { text: `${failing} failing`, tone: "danger" } : undefined);
    }
  }, [host, snap, counts, scopeTitle]);

  const loading = !snap || snap.status === "idle" || (snap.status === "loading" && snap.services.length === 0);
  const narrowed = filter !== "all" || Boolean(node);

  return (
    <div className={styles.root} data-testid={`services-preset-${pane.paneId}`}>
      <dl className={styles.strip} aria-label="Services" data-testid={`services-strip-${pane.paneId}`}>
        <Stat label="Running" value={counts?.running} tone="ok" />
        <Stat label="Scheduled" value={counts?.scheduled} tone="idle" />
        <Stat label="Failing" value={counts?.failing} tone="failed" />
        <Stat label="Stopped" value={counts?.stopped} tone="idle" />
      </dl>

      <div className={styles.controls}>
        <Pills data-command="pane.settings" label="Show" options={FILTERS} value={filter} onChange={(id) => configure({ filter: id })} />
        <div className={styles.fields}>
          <Select data-command="pane.settings" ariaLabel="Node" value={node} options={nodeOptions} onChange={(v) => configure({ node: v })} />
        </div>
      </div>

      {loading ? (
        <div className={styles.stateBox}>
          <Skeleton label="Loading services…" lines={4} />
        </div>
      ) : snap.status === "error" ? (
        <div className={styles.stateBox}>
          <Alert>Unable to load services: {snap.error ?? "unknown error"}</Alert>
          <Button data-command="pane.press" size="sm" onClick={() => host.hub.touch("services", { force: true })}>
            Retry
          </Button>
        </div>
      ) : rows.length === 0 ? (
        <div className={styles.empty} role="status">
          <span>{filter === "failing" ? "No service is failing." : all.length === 0 ? "No services yet." : "No services match."}</span>
          {narrowed && all.length > 0 && (
            <Button data-command="pane.settings" size="sm" variant="ghost" onClick={() => configure({ filter: "all", node: "" })}>
              Show all services
            </Button>
          )}
        </div>
      ) : (
        <ul className={styles.list} aria-label="Services" data-testid={`services-list-${pane.paneId}`}>
          {rows.map((s) => {
            const tone = serviceTone(s);
            const isOpen = open === s.name;
            const detail = serviceDetail(s);
            return (
              <li key={s.name} className={styles.item}>
                <button data-command="pane.press"
                  type="button"
                  className={styles.row}
                  data-outcome={tone === "idle" ? "done" : undefined}
                  data-selected={isOpen || undefined}
                  aria-expanded={isOpen}
                  data-testid={`services-row-${s.name}`}
                  onClick={() => setOpen(isOpen ? null : s.name)}
                >
                  <span className={styles.lead} aria-hidden="true">
                    <span className={styles.dot} data-tone={tone} />
                  </span>
                  <span className={styles.main}>
                    <span className={styles.line}>
                      <span className={styles.rowTitle}>{s.name}</span>
                      {owner(s) && <span className={styles.who}>{owner(s)}</span>}
                    </span>
                    {detail && <span className={styles.detail}>{detail}</span>}
                  </span>
                  <span className={styles.rowMeta}>
                    <span className={styles.status} data-tone={tone}>
                      {stateWord(s)}
                    </span>
                    {s.node && <span className={styles.agent}>{nodeLabel(s.node)}</span>}
                    <span className={styles.time}>{serviceTime(s, now)}</span>
                    <Chevron open={isOpen} />
                  </span>
                </button>
                {isOpen && <ServiceLogDrawer host={host} name={s.name} />}
              </li>
            );
          })}
        </ul>
      )}
      <span className={styles.srOnly} aria-live="polite">
        {ready ? `${rows.length} services` : ""}
      </span>
    </div>
  );
}

/** The tail of one service's log, read from its node while the drawer is open. */
function ServiceLogDrawer({ host, name }: { host: CanvasBoxHost; name: string }) {
  const [snap, setSnap] = useState<ServiceLogsSnapshot | null>(null);
  useEffect(() => host.hub.subscribe({ kind: "service.logs", name, lines: SERVICE_LOG_LINES }, (s) => setSnap(s)), [host, name]);
  const text = snap?.log?.text ?? null;
  return (
    <div className={styles.drawer} data-testid={`services-log-${name}`}>
      {!snap || snap.status === "idle" || (snap.status === "loading" && !snap.log) ? (
        <Skeleton label="Loading its log…" lines={3} />
      ) : snap.status === "error" ? (
        <p className={styles.drawerNote}>Unable to read its log: {snap.error ?? "unknown error"}</p>
      ) : text === null ? (
        <p className={styles.drawerNote}>{snap.log?.unavailable ?? "No log from its node."}</p>
      ) : text.trim() === "" ? (
        <p className={styles.drawerNote}>Its log is empty.</p>
      ) : (
        <>
          <pre className={styles.logText} tabIndex={0} aria-label={`Log of ${name}`}>
            {text.replace(/\n$/, "")}
          </pre>
          <p className={styles.drawerNote}>The last {SERVICE_LOG_LINES} lines, from its node.</p>
        </>
      )}
    </div>
  );
}
