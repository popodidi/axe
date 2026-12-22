"use client";
// The Nodes view (multi-node phase 3, task 3644; store doc
// harvis/docs/decisions/axe-multi-node-ux.md §1 and the owner-signed-off
// Quiet mockup): the fleet table with an offline/skew alert, Add node (a
// 10-minute `axe node join` code), and a node's pane with its Overview,
// Metrics (`?node=`), Runtimes (managed on that node) and Daemon logs, and
// its actions: Drain or Undrain (soft drain, decision A), Rotate key,
// Reconcile and Remove, and its speech-to-text model (node-stt.tsx). Every
// action is a portal write (`portal_write` in server.rs) the owner's
// session makes.
import { useEffect, useId, useState } from "react";
import { useLive } from "../../lib/live-load";
import { getJson } from "../../lib/store";
import { errorText, portalWrite, readError } from "../../lib/portal-write";
import {
  alertTitle,
  botNodes,
  buildVersion,
  drifted,
  enrolled,
  fleetAlerts,
  isGeneratedName,
  keyText,
  lastSeen,
  liveRuns,
  nodeList,
  nodeStatus,
  nodeTitle,
  platform,
  release,
  shortVersion,
  skewed,
  minProtocol,
  type NodeView,
  type ServerLevels,
} from "../../lib/nodes";
import {
  age,
  cores,
  currentCores,
  diskUsedBytes,
  gib,
  load as loadText,
  pct,
  sparkPaths,
  type NodeSeries,
} from "../../lib/node";
import { localDateTime } from "../../lib/local-time";
import {
  Alert,
  AlertDialog,
  Button,
  CopyButton,
  Dialog,
  EmptyState,
  Input,
  Panel,
  PanelHead,
  Select,
  Skeleton,
  Table,
  Tabs,
  Td,
  Th,
  cx,
  useToast,
} from "../ui";
import { useCopy } from "./copy-actions";
import { Chips, Facts, ItemPane, ListEmpty, PaneSection, StateBadge } from "./side-pane";
import { Runtimes } from "./runtimes";
import { NodeStt } from "./node-stt";
import { onNode, type RuntimesView } from "../../lib/runtimes";
import stats from "./stats.module.css";
import styles from "./nodes.module.css";

/** How often the fleet is read again besides server changes: last seen moves on its own. */
const REFRESH_MS = 15000;
/** How often each node's runtimes are read again (logins finish on the node). */
const RUNTIMES_MS = 10000;

export type Fleet = {
  nodes: NodeView[] | null;
  server: ServerLevels | null;
  error: string;
  refresh: () => void;
};

/** The enrolled nodes (`GET /api/nodes`) and the server's levels, read again on each change. */
export function useFleet(base: string, enabled: boolean, revision: number): Fleet {
  const live = useLive(
    (signal) => getJson<unknown>(`${base}/api/nodes`, { signal }).then(nodeList),
    base,
    revision,
    enabled,
  );
  const { refresh } = live;
  useEffect(() => {
    if (!enabled) return;
    const t = setInterval(refresh, REFRESH_MS);
    return () => clearInterval(t);
  }, [enabled, refresh]);
  const [server, setServer] = useState<ServerLevels | null>(null);
  useEffect(() => {
    if (!enabled) return;
    const c = new AbortController();
    getJson<ServerLevels>(`${base}/api/version`, { signal: c.signal })
      .then((v) => setServer(v && typeof v === "object" ? v : null))
      .catch(() => {});
    return () => c.abort();
  }, [base, enabled]);
  return { nodes: live.value, server, error: live.error, refresh };
}

/** Each bot's allowed node ids in order, by bot name (`GET /api/bots`): Tasks and Rules read them; null while loading. */
export function useBotNodes(base: string, enabled: boolean, revision: number): Map<string, string[]> | null {
  const live = useLive(
    (signal) =>
      getJson<unknown>(`${base}/api/bots`, { signal }).then((v) =>
        botNodes(Array.isArray(v) ? (v as Parameters<typeof botNodes>[0] & object) : []),
      ),
    base,
    revision,
    enabled,
  );
  return live.value;
}

/** Each node's runtimes (`GET /api/runtimes?node=`), by node name, read again every few seconds. */
export function useNodeRuntimes(base: string, names: string[], enabled = true): Record<string, RuntimesView | undefined> {
  const [views, setViews] = useState<Record<string, RuntimesView | undefined>>({});
  const key = names.join(",");
  useEffect(() => {
    if (!enabled || !key) return;
    const c = new AbortController();
    const load = () =>
      Promise.all(
        key.split(",").map((n) =>
          getJson<RuntimesView>(`${base}${onNode("/api/runtimes", n)}`, { signal: c.signal }).then(
            (v) => [n, v && typeof v === "object" ? v : undefined] as const,
            () => [n, undefined] as const,
          ),
        ),
      ).then((pairs) => {
        if (!c.signal.aborted) setViews(Object.fromEntries(pairs));
      });
    void load();
    const t = setInterval(load, RUNTIMES_MS);
    return () => {
      c.abort();
      clearInterval(t);
    };
  }, [base, key, enabled]);
  return views;
}

/** A node's state as the shared badge: text always, colour second. */
export function NodeState({ node }: { node: NodeView }) {
  const s = nodeStatus(node);
  return <StateBadge tone={s.tone}>{s.word}</StateBadge>;
}

/** A node as a small chip (Bots, Tasks, Rules): its title (default its id). */
export function NodeChip({ name, title }: { name: string; title?: string }) {
  return (
    <span className={styles.chip} data-node={name}>
      {title ?? name}
    </span>
  );
}

/**
 * Node filter pills (Bots, Tasks): `Node: All (5) cloud (2) …`, one pressed.
 * Shown only when the list spans two nodes or more (`nodePills`).
 */
export function NodePills({
  pills,
  value,
  onChange,
}: {
  pills: { value: string; label: string; count: number }[];
  value: string;
  onChange: (v: string) => void;
}) {
  if (!pills.length) return null;
  return (
    <div className={styles.pills} role="group" aria-label="Filter by node">
      <span className={styles.pillsLabel} aria-hidden>
        Node:
      </span>
      {pills.map((p) => (
        <button
          key={p.value || "all"}
          type="button"
          className={styles.pill}
          aria-pressed={value === p.value}
          onClick={() => onChange(p.value)}
        >
          {p.label} <span className={styles.pillCount}>({p.count})</span>
        </button>
      ))}
    </div>
  );
}

function VersionCell({ node, server }: { node: NodeView; server: ServerLevels | null }) {
  const v = buildVersion(node);
  const skew = skewed(node, server);
  const drift = !skew && drifted(node, server);
  return (
    <span
      className={cx(styles.mono, skew && styles.bad, drift && styles.warn)}
      title={
        skew
          ? `Protocol v${node.protocol} is below the server's oldest (v${minProtocol(node, server)}): it finishes its runs and gets no new work until it is upgraded`
          : drift
            ? `Server runs ${release(server?.version)}`
            : (v ?? undefined)
      }
    >
      {release(v) ?? "–"}
      {(skew || drift) && <span className={styles.srOnly}>{skew ? " (protocol too old)" : " (differs from the server)"}</span>}
    </span>
  );
}

/** The fleet's alert: offline or skewed nodes, each with Inspect. */
function FleetAlert({ fleet, onInspect }: { fleet: Fleet; onInspect: (name: string) => void }) {
  const nodes = fleet.nodes ?? [];
  const alerts = fleetAlerts(nodes, fleet.server);
  if (!alerts.length) return null;
  return (
    <div className={styles.banner} role="alert" aria-label="Node alerts">
      <p className={styles.bannerText}>
        <strong>{alertTitle(nodes, fleet.server)}</strong>
        {alerts.map((a) => (
          <span key={a.node} className={styles.bannerLine}>
            <code>{a.node}</code> {a.text}.
          </span>
        ))}
      </p>
      <span className={styles.bannerActions}>
        {alerts.slice(0, 3).map((a) => (
          <Button key={a.node} onClick={() => onInspect(a.node)}>
            {alerts.length > 1 ? `Inspect ${a.node}` : "Inspect"}
          </Button>
        ))}
      </span>
    </div>
  );
}

/** A join code as `POST /api/nodes/join-codes` answers it. */
type JoinCode = { code: string; expires_at: string | number; name?: string | null; server?: string | null; command: string };

/** `expires_at` as the server sends it (RFC 3339 text or unix seconds) in local time. */
function expiry(at: string | number): string {
  const ms = typeof at === "number" ? at * 1000 : Date.parse(at);
  return Number.isFinite(ms) ? localDateTime(ms) : String(at);
}

/**
 * Add node (decision C): an optional name, then a single-use 10-minute
 * `axe node join <server> <code>` to run on the new host. The host makes
 * its own Ed25519 key; no secret is shown here.
 */
function AddNode({ base, open, onOpenChange, onCreated }: { base: string; open: boolean; onOpenChange: (o: boolean) => void; onCreated: () => void }) {
  const [name, setName] = useState("");
  const [code, setCode] = useState<JoinCode | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const copy = useCopy();
  const nameId = useId();
  const create = async () => {
    setBusy(true);
    setError(null);
    try {
      const n = name.trim();
      setCode(await portalWrite<JoinCode>(base, "POST", "/api/nodes/join-codes", n ? { name: n } : {}));
      onCreated();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title="Add node"
      description="Run the command on the new host. The join code expires in 10 minutes and binds the host's own Ed25519 key to this node; no key is copied."
      busy={busy}
      onClosed={() => {
        setName("");
        setCode(null);
        setError(null);
      }}
      footer={
        code ? (
          <Button size="md" variant="primary" onClick={() => onOpenChange(false)}>
            Done
          </Button>
        ) : (
          <>
            <Button size="md" disabled={busy} onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button size="md" variant="primary" busy={busy} onClick={create}>
              Create join code
            </Button>
          </>
        )
      }
    >
      <div className={styles.dialogBody}>
        {!code ? (
          <label className={styles.field} htmlFor={nameId}>
            <span>Node name (optional)</span>
            <Input
              id={nameId}
              value={name}
              placeholder="the host's name"
              autoComplete="off"
              spellCheck={false}
              onChange={(e) => setName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  void create();
                }
              }}
            />
            <span className={styles.hint}>A name in use gets a -2 suffix; an enrolled node is never reused.</span>
          </label>
        ) : (
          <div className={styles.join} role="group" aria-label="Join command">
            <div className={styles.command}>
              <code data-join-command="">{code.command}</code>
              <CopyButton text={code.command} label="Copy the join command" onCopy={copy} />
            </div>
            <p className={styles.hint}>
              Single-use code, expires {expiry(code.expires_at)}
              {code.name ? `; joins as ${code.name}` : ""}. Then start the node there with <code>axe node</code>.
            </p>
          </div>
        )}
        {error && <Alert>{error}</Alert>}
      </div>
    </Dialog>
  );
}

/** A pairing code as `POST /api/tokens/pairing` answers it. */
type PairingCode = { id: number; code: string; expires_at: string | number; server?: string | null; link?: string | null };

/**
 * Connect Axe Desktop (task 3715): the owner's single-use, 10-minute
 * `axe-desktop://connect` link. Desktop trades its pairing code for its
 * own API key, so no key is typed or copied.
 */
function ConnectDesktop({ base, open, onOpenChange }: { base: string; open: boolean; onOpenChange: (o: boolean) => void }) {
  const [code, setCode] = useState<PairingCode | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const copy = useCopy();
  const create = async () => {
    setBusy(true);
    setError(null);
    try {
      setCode(await portalWrite<PairingCode>(base, "POST", "/api/tokens/pairing", {}));
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  // Without `[server] domain` the server names no address: the one this page reaches it on.
  const link = code && (code.link ?? `axe-desktop://connect?server=${encodeURIComponent(base || window.location.origin)}&pair=${code.code}`);
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title="Connect Axe"
      description="A one-time link for Axe on your Mac: it connects to this server and gets its own API key. The link works once and expires in 10 minutes."
      busy={busy}
      onClosed={() => {
        setCode(null);
        setError(null);
      }}
      footer={
        link ? (
          <>
            <Button size="md" onClick={() => onOpenChange(false)}>
              Done
            </Button>
            <Button size="md" variant="primary" onClick={() => window.location.assign(link)}>
              Open in Axe
            </Button>
          </>
        ) : (
          <>
            <Button size="md" disabled={busy} onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button size="md" variant="primary" busy={busy} onClick={create}>
              Create link
            </Button>
          </>
        )
      }
    >
      <div className={styles.dialogBody}>
        {code && link && (
          <div className={styles.join} role="group" aria-label="Desktop link">
            <div className={styles.command}>
              <code data-desktop-link="">{link}</code>
              <CopyButton text={link} label="Copy the Desktop link" onCopy={copy} />
            </div>
            <p className={styles.hint}>
              Single use, expires {expiry(code.expires_at)}. Opened on another Mac, copy it there; anyone holding it until then can connect as you.
            </p>
          </div>
        )}
        {error && <Alert>{error}</Alert>}
      </div>
    </Dialog>
  );
}

/** The Nodes view's list: the alert, the fleet table and Add node. */
export function NodeList({
  base,
  fleet,
  params,
  onOpen,
  onClearFilters,
}: {
  base: string;
  fleet: Fleet;
  params: NodeParams;
  onOpen: (name: string, keyboard: boolean) => void;
  onClearFilters?: () => void;
}) {
  const [adding, setAdding] = useState(false);
  const [desktop, setDesktop] = useState(false);
  const selected = params.get("node");
  const q = (params.get("q") || "").toLowerCase();
  const all = fleet.nodes ? enrolled(fleet.nodes) : null;
  const rows = all?.filter((n) => `${n.name} ${(n.labels ?? []).join(" ")} ${platform(n) ?? ""}`.toLowerCase().includes(q));
  const active = all?.filter((n) => n.connected && n.state === "active").length ?? 0;
  return (
    <div className={styles.stack}>
      {fleet.error && (
        <Alert>
          Unable to load nodes: {fleet.error}; {all ? "showing the last list and retrying" : "retrying"} automatically.
        </Alert>
      )}
      <FleetAlert fleet={fleet} onInspect={(name) => onOpen(name, false)} />
      {!rows || !all ? (
        !fleet.error && <Skeleton label="Loading nodes…" lines={4} />
      ) : (
        <Panel aria-label="Nodes">
          <PanelHead label="Fleet" meta={`${all.length} enrolled · ${active} active`}>
            <Button onClick={() => setDesktop(true)}>Connect Axe</Button>
            <Button variant="primary" onClick={() => setAdding(true)}>
              Add node
            </Button>
          </PanelHead>
          {!rows.length ? (
            <ListEmpty
              total={all.length}
              noun="nodes"
              empty="No node yet. Add one: it runs your bots' tasks, services and tunnels."
              onClear={onClearFilters}
            />
          ) : (
            <Table className={styles.fleet}>
              <thead>
                <tr>
                  <Th>Node</Th>
                  <Th>State</Th>
                  <Th>Version</Th>
                  <Th className={styles.optional}>Labels</Th>
                  <Th numeric className={styles.optional}>
                    Bots
                  </Th>
                  <Th numeric>Runs</Th>
                  <Th numeric className={styles.optional}>
                    Last seen
                  </Th>
                </tr>
              </thead>
              <tbody>
                {rows.map((n) => (
                  <tr
                    key={n.name}
                    id={"node-" + n.name}
                    data-interactive=""
                    data-node={n.name}
                    aria-selected={n.name === selected}
                    onClick={(e) => onOpen(n.name, e.detail === 0)}
                  >
                    <Td data-label="Node">
                      {/* Keyboard target; clicks bubble to the row. */}
                      <button type="button" className={cx(styles.rowButton, isGeneratedName(nodeTitle(n)) && styles.mono)} title={n.name}>
                        {nodeTitle(n)}
                      </button>
                      {platform(n) && <div className={cx(styles.sub, styles.mono)}>{platform(n)}</div>}
                    </Td>
                    <Td data-label="State">
                      <NodeState node={n} />
                    </Td>
                    <Td data-label="Version">
                      <VersionCell node={n} server={fleet.server} />
                    </Td>
                    <Td data-label="Labels" className={styles.optional}>
                      <Chips items={n.labels ?? []} />
                    </Td>
                    <Td numeric data-label="Bots" className={styles.optional}>
                      {(n.bots ?? []).length}
                    </Td>
                    <Td numeric data-label="Runs">
                      {liveRuns(n)}
                    </Td>
                    <Td numeric data-label="Last seen" className={cx(styles.optional, styles.muted)}>
                      {lastSeen(n)}
                    </Td>
                  </tr>
                ))}
              </tbody>
            </Table>
          )}
        </Panel>
      )}
      <AddNode base={base} open={adding} onOpenChange={setAdding} onCreated={fleet.refresh} />
      <ConnectDesktop base={base} open={desktop} onOpenChange={setDesktop} />
    </div>
  );
}

type NodeParams = Pick<URLSearchParams, "get">;

/** The pane's tabs and their `ntab` values. */
const TABS = ["Overview", "Metrics", "Runtimes", "Daemon logs"] as const;
const TAB_PARAM = ["overview", "metrics", "runtimes", "logs"];
const tabOf = (p: NodeParams) => {
  const i = TAB_PARAM.indexOf(p.get("ntab") || "");
  return i < 0 ? 0 : i;
};

/** Node `name`'s last hour of samples (`GET /api/node/metrics?range=1h&node=`), read again every few seconds. */
function useNodeHour(base: string, name: string) {
  const [state, setState] = useState<{ data?: NodeSeries; error?: string } | null>(null);
  useEffect(() => {
    const c = new AbortController();
    const load = () =>
      getJson<NodeSeries>(`${base}/api/node/metrics?range=1h&node=${encodeURIComponent(name)}`, { signal: c.signal })
        .then((data) => setState({ data }))
        .catch((e) => {
          if (!c.signal.aborted) setState((s) => ({ data: s?.data, error: readError(e) }));
        });
    void load();
    const t = setInterval(load, REFRESH_MS);
    return () => {
      c.abort();
      clearInterval(t);
    };
  }, [base, name]);
  return state;
}

/** One glance cell: label and value, the last hour as a filled sparkline against capacity, then of what. */
function GlanceMeter({
  label,
  value,
  detail,
  values,
  max,
}: {
  label: string;
  value: string;
  detail: string;
  values: (number | null | undefined)[];
  max: number | null;
}) {
  const { line, area } = max ? sparkPaths(values, max) : { line: "", area: "" };
  return (
    <div className={styles.meter} data-glance={label}>
      <span className={styles.meterLabel}>{label}</span>
      <span className={styles.meterValue}>{value}</span>
      <svg
        className={styles.spark}
        viewBox="0 0 100 24"
        preserveAspectRatio="none"
        role="img"
        aria-label={`${label}, the last hour`}
      >
        <path className={styles.sparkArea} d={area} />
        <path className={styles.sparkLine} d={line} vectorEffect="non-scaling-stroke" />
      </svg>
      <span className={styles.meterDetail}>{detail}</span>
    </div>
  );
}

/**
 * The Overview's live glance (task 3724): CPU, memory and disk now, each
 * with its last hour against the host's capacity, from the node's own
 * samples (the Metrics tab and Stats → Node read the same).
 */
function Glance({ base, node }: { base: string; node: NodeView }) {
  const state = useNodeHour(base, node.name);
  const s = state?.data;
  const cur = s?.current ?? null;
  if (!s) return state?.error ? null : <Skeleton label="Loading its load…" lines={1} />;
  if (!cur) return null;
  const memTotal = cur.mem_total_bytes ?? null;
  const diskTotal = cur.disk_total_bytes ?? null;
  const diskUsed = diskUsedBytes(cur.disk_free_bytes ?? null, diskTotal);
  return (
    <section className={styles.glance} aria-label="Load now">
      <GlanceMeter
        label="CPU"
        value={pct(cur.cpu_percent)}
        detail={cur.cpu_cores ? `${cores(currentCores(cur))} of ${cur.cpu_cores} cores` : "of the host"}
        values={s.points.map((p) => p.cpu_avg)}
        max={100}
      />
      <GlanceMeter
        label="Memory"
        value={memTotal && cur.mem_used_bytes !== null && cur.mem_used_bytes !== undefined ? pct((100 * cur.mem_used_bytes) / memTotal) : gib(cur.mem_used_bytes)}
        detail={`${gib(cur.mem_used_bytes)} of ${gib(memTotal)}`}
        values={s.points.map((p) => p.mem_used_avg)}
        max={memTotal}
      />
      <GlanceMeter
        label="Disk"
        value={diskTotal && diskUsed !== null ? pct((100 * diskUsed) / diskTotal) : gib(diskUsed)}
        detail={`${gib(diskUsed)} of ${gib(diskTotal)}`}
        values={diskTotal ? s.points.map((p) => diskUsedBytes(p.disk_free_min, diskTotal)) : []}
        max={diskTotal}
      />
    </section>
  );
}

/** The node's metrics now (`GET /api/node/metrics?node=`): the Stats Node tab has its charts. */
function Metrics({ base, node, onOpenCharts }: { base: string; node: NodeView; onOpenCharts: () => void }) {
  const state = useNodeHour(base, node.name);
  const s = state?.data;
  const cur = s?.current ?? null;
  return (
    <PaneSection
      title="Metrics"
      note={
        <>
          This node&apos;s own samples (<code>?node={node.name}</code>).{" "}
          <Button variant="link" onClick={onOpenCharts}>
            Open charts
          </Button>
        </>
      }
    >
      {state?.error && !s ? (
        <Alert>Could not load its metrics: {state.error}</Alert>
      ) : !s ? (
        <Skeleton label="Loading metrics…" lines={2} />
      ) : !cur ? (
        <EmptyState>No sample from {node.name} yet: it reports once connected.</EmptyState>
      ) : (
        <div className={cx(stats.kpis, styles.kpis)}>
          <Kpi
            label="CPU"
            value={pct(cur.cpu_percent)}
            detail={cur.cpu_cores ? `${cores(currentCores(cur))} of ${cur.cpu_cores}` : "of the host"}
          />
          <Kpi
            label="Memory"
            value={gib(cur.mem_used_bytes)}
            detail={`of ${gib(cur.mem_total_bytes)}`}
          />
          <Kpi
            label="Disk"
            value={gib(
              cur.disk_total_bytes && cur.disk_free_bytes !== null && cur.disk_free_bytes !== undefined
                ? cur.disk_total_bytes - cur.disk_free_bytes
                : null,
            )}
            detail={`of ${gib(cur.disk_total_bytes)}`}
          />
          <Kpi label="Load" value={loadText(cur.load1)} detail={`sampled ${age(s.now - cur.at)} ago`} />
        </div>
      )}
    </PaneSection>
  );
}

function Kpi({ label, value, detail }: { label: string; value: string; detail: string }) {
  return (
    <div className={stats.kpi}>
      <div className={stats.kpiLabel}>{label}</div>
      <div className={stats.kpiValue}>{value}</div>
      <div className={stats.kpiDetail}>{detail}</div>
    </div>
  );
}

/** The node's own process log, relayed (`GET /api/nodes/<name>/logs`). */
function DaemonLogs({ base, node }: { base: string; node: NodeView }) {
  const [state, setState] = useState<{ lines?: string[]; error?: string; at?: number } | null>(null);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const c = new AbortController();
    getJson<{ lines: string[] }>(`${base}/api/nodes/${encodeURIComponent(node.name)}/logs?lines=200`, { signal: c.signal })
      .then((v) => setState({ lines: Array.isArray(v?.lines) ? v.lines : [], at: Date.now() }))
      .catch((e) => {
        if (!c.signal.aborted) setState((s) => ({ lines: s?.lines, error: readError(e) }));
      });
    return () => c.abort();
  }, [base, node.name, tick]);
  return (
    <PaneSection
      title="Daemon logs"
      note={
        <>
          The node&apos;s last 200 lines, relayed from it.{" "}
          <Button variant="link" onClick={() => setTick((n) => n + 1)}>
            Refresh
          </Button>
        </>
      }
    >
      {state?.error && <Alert>Could not read its log: {state.error}</Alert>}
      {!state ? (
        <Skeleton label="Reading the node's log…" lines={3} />
      ) : state.lines ? (
        state.lines.length ? (
          <pre className={styles.log} tabIndex={0} aria-label={`${node.name} log`}>
            {state.lines.join("\n")}
          </pre>
        ) : (
          <EmptyState>Its log is empty.</EmptyState>
        )
      ) : null}
    </PaneSection>
  );
}

/** A rotated key as `POST /api/nodes/<name>/rotate-key` answers it, shown once. */
type Rotated = { token: number; secret: string; old_tokens: number[]; grace_seconds: number; server?: string | null };

const GRACE = [
  { value: "3600", label: "Old keys work 1 more hour" },
  { value: "600", label: "Old keys work 10 more minutes" },
  { value: "0", label: "Revoke old keys now" },
];

/**
 * Rotate key: a new node key (shown once), its old ones kept for a grace
 * period so the node can restart on the new one. A node that joined with
 * its own Ed25519 key signs its requests and needs none.
 */
function RotateKey({ base, node, open, onOpenChange }: { base: string; node: NodeView; open: boolean; onOpenChange: (o: boolean) => void }) {
  const [grace, setGrace] = useState("3600");
  const [done, setDone] = useState<Rotated | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const copy = useCopy();
  const rotate = async () => {
    setBusy(true);
    setError(null);
    try {
      setDone(
        await portalWrite<Rotated>(base, "POST", `/api/nodes/${encodeURIComponent(node.name)}/rotate-key`, {
          grace_seconds: Number(grace),
        }),
      );
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const server = done?.server || (typeof location === "undefined" ? "" : location.origin);
  const start = done
    ? `install -m 600 /dev/stdin ~/.config/axe/node.token   # paste the key, then Ctrl-D\nAXE_SERVER=${server} AXE_TOKEN_FILE=~/.config/axe/node.token axe node`
    : "";
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={`Rotate key of ${node.name}`}
      description={
        node.pubkey
          ? "This node signs with its own Ed25519 key, which stays pinned. A new key here is only for a legacy start with a key file."
          : "Mints a new key for the node, shown once. Its old keys keep working for the grace period so it can restart on the new one."
      }
      busy={busy}
      onClosed={() => {
        setDone(null);
        setError(null);
        setGrace("3600");
      }}
      footer={
        done ? (
          <Button size="md" variant="primary" onClick={() => onOpenChange(false)}>
            Done
          </Button>
        ) : (
          <>
            <Button size="md" disabled={busy} onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button size="md" variant="primary" busy={busy} onClick={rotate}>
              Rotate key
            </Button>
          </>
        )
      }
    >
      <div className={styles.dialogBody}>
        {!done ? (
          <div className={styles.field}>
            <span>Old keys</span>
            <Select ariaLabel="Grace period" value={grace} options={GRACE} onChange={setGrace} />
          </div>
        ) : (
          <div className={styles.join} role="group" aria-label="New node key">
            <p className={styles.hint}>Key for node {node.name}, shown once; keep it only on that host.</p>
            <div className={styles.command}>
              <code data-secret="">{done.secret}</code>
              <CopyButton text={done.secret} label="Copy the new node key" onCopy={copy} />
            </div>
            <p className={styles.hint}>On the node&apos;s host, save it 0600 and start the node with it:</p>
            <pre className={styles.log}>{start}</pre>
            <p className={styles.hint}>
              {done.old_tokens.length
                ? done.grace_seconds
                  ? `Old keys stop working in ${age(done.grace_seconds)}.`
                  : "Old keys were revoked."
                : "It had no other key."}
            </p>
          </div>
        )}
        {error && <Alert>{error}</Alert>}
      </div>
    </Dialog>
  );
}

type Act = "drain" | "rotate" | "reconcile" | "remove" | null;

/** A node in the item pane: its actions, then Overview, Metrics, Runtimes and Daemon logs. */
export function NodePane({
  base,
  name,
  fleet,
  params,
  onChange,
  onClose,
  onOpenBot,
}: {
  base: string;
  name: string;
  fleet: Fleet;
  params: NodeParams;
  onChange: (patch: Record<string, string | null>) => void;
  onClose: () => void;
  onOpenBot: (bot: string) => void;
}) {
  const node = fleet.nodes?.find((n) => n.name === name);
  const toast = useToast();
  const copy = useCopy();
  const [act, setAct] = useState<Act>(null);
  const [stopServices, setStopServices] = useState(false);
  const [note, setNote] = useState("");
  const [force, setForce] = useState(false);
  const [undraining, setUndraining] = useState(false);
  const open = (a: Exclude<Act, null>) => {
    setStopServices(false);
    setNote("");
    setForce(false);
    setAct(a);
  };
  const tab = tabOf(params);
  const path = `/api/nodes/${encodeURIComponent(name)}`;
  const undrain = async () => {
    setUndraining(true);
    try {
      await portalWrite(base, "POST", `${path}/undrain`);
      toast.success(`${name} claims work again.`);
      fleet.refresh();
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setUndraining(false);
    }
  };
  if (!node)
    return (
      <ItemPane id="node-detail" label="Node detail" kind="Node" title={name} onClose={onClose}>
        {fleet.nodes ? <EmptyState>Node {name} is not enrolled (it may have been removed).</EmptyState> : <Skeleton label="Loading node…" lines={3} />}
      </ItemPane>
    );
  const removed = node.state === "removed";
  const offline = !node.connected && !removed;
  const runs = liveRuns(node);
  const bots = node.bots ?? [];
  const archived = node.archived_bots ?? [];
  const title = nodeTitle(node);
  const services = (node.services ?? []).length;
  const version = shortVersion(buildVersion(node));
  const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
  return (
    <ItemPane
      id="node-detail"
      label="Node detail"
      kind="Node"
      badge={<NodeState node={node} />}
      title={title}
      onClose={onClose}
    >
      <div className={styles.meta}>
        {title !== node.name && (
          <button
            type="button"
            className={styles.idLine}
            title="Copy the node id"
            aria-label={`Node id ${node.name}: copy`}
            onClick={() => void copy(node.name)}
          >
            {node.name}
          </button>
        )}
        <p className={styles.seen}>
          {node.connected ? "Connected now" : `Last seen ${lastSeen(node)}`}
          {platform(node) ? ` · ${platform(node)}` : ""}
        </p>
      </div>
      {!removed && (
        <div className={styles.actions} role="group" aria-label="Node actions">
          {offline && (
            <Button variant="primary" onClick={() => open("reconcile")}>
              Reconcile…
            </Button>
          )}
          {node.state === "draining" ? (
            <Button busy={undraining} onClick={undrain}>
              Undrain
            </Button>
          ) : (
            <Button onClick={() => open("drain")}>Drain…</Button>
          )}
          <Button variant="ghost" onClick={() => open("rotate")}>
            Rotate key…
          </Button>
          <Button variant="danger" onClick={() => open("remove")}>
            Remove…
          </Button>
        </div>
      )}
      {node.state === "draining" && (
        <p className={styles.note} role="status">
          Draining: no new task or scheduled service run starts here; live runs finish and bots keep answering.{" "}
          {node.stop_services ? "Its long-running services and tunnels are stopped too." : "Long-running services and tunnels stay up."}
        </p>
      )}
      <Tabs
        aria-label="Node"
        tabs={[...TABS]}
        value={TABS[tab]}
        onChange={(t) => {
          const i = TABS.indexOf(t as (typeof TABS)[number]);
          onChange({ ntab: i > 0 ? TAB_PARAM[i] : null });
        }}
      />
      {tab === 0 ? (
        <>
          {node.connected && <Glance base={base} node={node} />}
          <Facts
            items={[
              {
                label: "Version",
                value: version ? (
                  <span title={buildVersion(node) ?? undefined}>
                    {release(version)}
                    {version.includes("(") && <span className={styles.mono}> {version.slice(version.indexOf("("))}</span>}
                  </span>
                ) : (
                  "–"
                ),
              },
              {
                label: "Live runs",
                value: (
                  <span className={styles.links}>
                    <Button
                      variant="link"
                      title={`Tasks in progress on ${title}`}
                      onClick={() => onChange({ view: "tasks", node: node.name, state: "in_progress", ntab: null })}
                    >
                      {count(node.live_runs ?? 0, "task", "tasks")}
                    </Button>
                    <span className={styles.muted}>·</span>
                    <Button
                      variant="link"
                      title={`Bots on ${title}`}
                      onClick={() => onChange({ view: "bots", node: node.name, ntab: null })}
                    >
                      {count(node.live_bot_runs ?? 0, "bot run", "bot runs")}
                    </Button>
                  </span>
                ),
              },
              {
                label: "Services",
                value: (
                  <span className={styles.links}>
                    <Button
                      variant="link"
                      title={`Services on ${title}`}
                      onClick={() => onChange({ view: "services", node: node.name, ntab: null })}
                    >
                      {count(services, "service", "services")}
                    </Button>
                    <span className={styles.muted}>· {count(node.tunnels ?? 0, "tunnel", "tunnels")}</span>
                  </span>
                ),
              },
              !!node.created_at && { label: "Enrolled", value: localDateTime(Date.parse(node.created_at)) },
              (node.labels ?? []).length > 0 && { label: "Labels", value: <Chips items={node.labels ?? []} /> },
            ]}
          />
          <p className={styles.quiet} aria-label="Identity">
            <span>Protocol {typeof node.protocol === "number" ? `v${node.protocol}` : "–"}</span>
            <span title={node.pubkey ? `Ed25519 public key ${node.pubkey}` : "A key file, not a pinned Ed25519 key"}>
              {node.pubkey ? `Key ${keyText(node)}` : node.keys ? `Legacy key (${node.keys} live)` : "No key"}
            </span>
            <span title="Rises each time the node reconnects from a new start">Reconnect #{node.reconnect_epoch ?? 0}</span>
          </p>
          <NodeStt base={base} node={node} title={title} onChanged={fleet.refresh} />
          <PaneSection title={`Allowed bots (${bots.length})`} label="Allowed bots">
            {bots.length ? (
              <span className={styles.botChips}>
                {bots.map((b) => (
                  <button key={b} type="button" className={styles.botChip} title={`Open bot ${b}`} onClick={() => onOpenBot(b)}>
                    {b}
                  </button>
                ))}
              </span>
            ) : (
              <p className={styles.muted}>No bot is allowed to run here.</p>
            )}
            {archived.length > 0 && (
              <p className={styles.archived} title={archived.join(", ")}>
                {count(archived.length, "archived bot", "archived bots")}: {archived.join(", ")}
              </p>
            )}
          </PaneSection>
        </>
      ) : tab === 1 ? (
        <Metrics base={base} node={node} onOpenCharts={() => onChange({ view: "stats", section: "node", node: node.name })} />
      ) : tab === 2 ? (
        node.connected ? (
          <Runtimes base={base} node={node.name} />
        ) : (
          <EmptyState>{node.name} is offline: its runtimes are listed and changed once it connects.</EmptyState>
        )
      ) : (
        <DaemonLogs base={base} node={node} />
      )}
      <AlertDialog
        open={act === "drain"}
        onOpenChange={(o) => !o && setAct(null)}
        danger={false}
        title={`Drain ${node.name}?`}
        description="A soft drain: no new task or wake starts here and scheduled service runs pause; live runs finish, its bots are told and keep answering, and long-running services and tunnels stay up until maintenance."
        confirmLabel="Start drain"
        errorText={errorText}
        onConfirm={async () => {
          await portalWrite(base, "POST", `${path}/drain`, { stop_services: stopServices });
          toast.success(`${node.name} is draining${stopServices ? "; its services stop too" : ""}.`);
          fleet.refresh();
        }}
      >
        <label className={styles.toggle}>
          <input type="checkbox" checked={stopServices} onChange={(e) => setStopServices(e.target.checked)} />
          <span>
            Also stop long-running services and close tunnels (<code>--stop-services</code>)
            <span className={styles.hint}>They start again when it is undrained.</span>
          </span>
        </label>
      </AlertDialog>
      <AlertDialog
        open={act === "reconcile"}
        onOpenChange={(o) => !o && setAct(null)}
        danger={false}
        title={`Reconcile ${node.name}?`}
        description={`Resolves what the dead node left open: its claimed tasks are escalated and its ${runs || ""} open run${runs === 1 ? "" : "s"} end, so its bots can move. Refused while it is live.`}
        confirmLabel="Reconcile"
        confirmDisabled={!note.trim()}
        errorText={errorText}
        onConfirm={async () => {
          await portalWrite(base, "POST", `${path}/reconcile`, { note: note.trim() });
          toast.success(`Reconciled ${node.name}.`);
          fleet.refresh();
        }}
      >
        <label className={styles.field}>
          <span>Why (for the audit log)</span>
          <Input value={note} autoComplete="off" onChange={(e) => setNote(e.target.value)} placeholder="host lost its disk" />
        </label>
      </AlertDialog>
      <AlertDialog
        open={act === "remove"}
        onOpenChange={(o) => !o && setAct(null)}
        title={`Remove ${node.name}?`}
        description={
          bots.length || runs
            ? `Revokes its keys, ends its link and closes its tunnels. Refused while ${bots.length ? `${bots.length} bot${bots.length === 1 ? " lives" : "s live"} on it` : ""}${bots.length && runs ? " and " : ""}${runs ? `it holds ${runs} open run${runs === 1 ? "" : "s"}` : ""}: move them first, or force.`
            : "Revokes its keys, ends its link and closes its tunnels. Its history stays."
        }
        confirmLabel={force ? `Force remove ${node.name}` : `Remove ${node.name}`}
        errorText={errorText}
        onConfirm={async () => {
          await portalWrite(base, "DELETE", path, { force, ...(note.trim() ? { note: note.trim() } : {}) });
          toast.success(`Removed ${node.name}.`);
          fleet.refresh();
          onClose();
        }}
      >
        <label className={styles.field}>
          <span>Why (optional, for the audit log)</span>
          <Input value={note} autoComplete="off" onChange={(e) => setNote(e.target.value)} />
        </label>
        <label className={styles.toggle}>
          <input type="checkbox" checked={force} onChange={(e) => setForce(e.target.checked)} />
          <span>
            Force (a dead or compromised host)
            <span className={styles.hint}>Reconciles its runs and pauses and unbinds its bots; you place them again.</span>
          </span>
        </label>
      </AlertDialog>
      <RotateKey base={base} node={node} open={act === "rotate"} onOpenChange={(o) => !o && setAct(null)} />
    </ItemPane>
  );
}
