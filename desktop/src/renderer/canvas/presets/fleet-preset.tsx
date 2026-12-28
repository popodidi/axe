/**
 * Bundled `axe.fleet` preset (`canvas.widget.v1`, Tier 1, read-only in v1).
 *
 * The nodes (`nodes.list`) each as a card: online, draining or offline as a
 * dot and text tone, CPU, memory and disk now as quiet bars, and the runs on
 * it (task runs, bot runs, services) from its latest sample
 * (`node.metrics`, `GET /api/node/metrics?node=`); then the runtimes
 * of every node (`runtimes.list` per node) with their login and health. No actions and no CLI
 * hints: chat stays the mutation surface.
 */
import { useEffect, useMemo, useState } from "react";
import type { NodeSample, NodeSummary, RuntimeReport } from "@axe-os/api-types";
import { Alert, Button, Skeleton } from "@axe-os/ui";
import type { NodeMetricsSnapshot, NodesListSnapshot } from "@axe-os/data-hub";
import type { CanvasBoxHost, PaneInstance } from "../../../shared/canvas/contract";
import { GROUP_NOTE, useNodeRuntimes, type NodeRuntimes } from "./node-runtimes";
import { Stat, type Tone } from "./overview-parts";
import styles from "./overview-preset.module.css";

/** A node as the fleet reads it: online, draining or offline. */
export function nodeStatus(n: NodeSummary): { word: "Online" | "Draining" | "Offline"; tone: Tone } {
  if (!n.connected) return { word: "Offline", tone: "failed" };
  if (n.state === "draining") return { word: "Draining", tone: "warn" };
  return { word: "Online", tone: "ok" };
}

/** A generated node id (a UUID) reads as its host name when it has one. */
const isGeneratedName = (name: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(name);
export const nodeTitle = (n: NodeSummary) => (isGeneratedName(n.name) && n.host ? n.host : n.name);

/** A runtime's state in a few words and its tone. */
export function runtimeStatus(r: RuntimeReport): { word: string; tone: Tone } {
  if (r.pending) return { word: "Checking", tone: "warn" };
  switch (r.state) {
    case "ok":
      return r.healthy === false ? { word: "Failing", tone: "failed" } : { word: "Ready", tone: "ok" };
    case "needs_login":
      return { word: r.never_logged_in ? "Not logged in" : "Needs login", tone: "failed" };
    case "limited":
      return { word: "Rate limited", tone: "warn" };
    case "degraded":
      return { word: "Failing", tone: "failed" };
    case "disabled":
      return { word: "Turned off", tone: "idle" };
    case "not_installed":
      return { word: "CLI not installed", tone: "idle" };
    case "installing":
      return { word: "Installing", tone: "warn" };
    default:
      return { word: r.state || "Unknown", tone: "idle" };
  }
}

const GIB = 2 ** 30;
const gibNum = (b: number) => (b / GIB).toFixed(b < 10 * GIB ? 1 : 0);
/** `21 of 32 GiB`: short enough for a third of a narrow card. */
const ofGib = (used: number, totalBytes: number) => `${gibNum(used)} of ${gibNum(totalBytes)} GiB`;

/** Sums a run-count map (`{ "bot:cos": 2 }`). */
const total = (m: Record<string, number> | undefined) => Object.values(m ?? {}).reduce((a, b) => a + (Number.isFinite(b) ? b : 0), 0);

/** Runs on a node now, from its latest sample. */
export function nodeRuns(s: NodeSample | null | undefined) {
  return { task: total(s?.runs?.task), bot: total(s?.runs?.bot), service: total(s?.runs?.service) + total(s?.runs?.scheduled) };
}

/** CPU, memory and disk now as percents with their detail (`2.1 of 8 cores`). */
export function nodeLoad(s: NodeSample) {
  const out: { label: string; pct: number | null; detail: string }[] = [];
  const cores = s.cpu_cores ?? null;
  const used = s.cpu_used_cores ?? (s.cpu_percent !== null && cores ? (s.cpu_percent / 100) * cores : null);
  out.push({
    label: "CPU",
    pct: s.cpu_percent,
    detail: cores && used !== null ? `${used.toFixed(1)} of ${Math.round(cores * 10) / 10} cores` : "",
  });
  const memPct = s.mem_used_bytes !== null && s.mem_total_bytes ? (100 * s.mem_used_bytes) / s.mem_total_bytes : null;
  out.push({ label: "Memory", pct: memPct, detail: s.mem_used_bytes !== null && s.mem_total_bytes ? ofGib(s.mem_used_bytes, s.mem_total_bytes) : "" });
  const diskUsed = s.disk_total_bytes && s.disk_free_bytes !== null ? s.disk_total_bytes - s.disk_free_bytes : null;
  out.push({
    label: "Disk",
    pct: diskUsed !== null && s.disk_total_bytes ? (100 * diskUsed) / s.disk_total_bytes : null,
    detail: diskUsed !== null && s.disk_total_bytes ? ofGib(diskUsed, s.disk_total_bytes) : "",
  });
  return out;
}

export const pctText = (n: number | null) => (n === null ? "–" : `${n.toFixed(n < 10 ? 1 : 0)}%`);

export function FleetPreset({ pane, host }: { pane: PaneInstance; host: CanvasBoxHost }) {
  const [nodes, setNodes] = useState<NodesListSnapshot | null>(null);
  useEffect(() => host.hub.subscribe({ kind: "nodes.list" }, (s) => setNodes(s)), [host]);
  // Each card reports its node's runs; the strip sums them.
  const [runsByNode, setRunsByNode] = useState<Record<string, number>>({});

  const list = useMemo(
    () => [...(nodes?.nodes ?? [])].sort((a, b) => Number(b.connected) - Number(a.connected) || nodeTitle(a).localeCompare(nodeTitle(b))),
    [nodes],
  );
  const groups = useNodeRuntimes(host, nodes, list);
  const rts = groups.flatMap((g) => g.runtimes);
  const known = groups.some((g) => g.state === "ready");
  const grouped = groups.length > 1;
  const online = list.filter((n) => n.connected).length;
  const ready = rts.filter((r) => runtimeStatus(r).tone === "ok").length;
  const trouble = rts.filter((r) => runtimeStatus(r).tone === "failed" || runtimeStatus(r).tone === "warn").length;
  const running = list.length > 0 && list.every((n) => n.name in runsByNode) ? list.reduce((a, n) => a + (runsByNode[n.name] ?? 0), 0) : undefined;
  const nodesReady = nodes?.status === "ready";

  useEffect(() => {
    const title = "Nodes and runtimes";
    if (!nodes || nodes.status === "idle" || (nodes.status === "loading" && nodes.nodes.length === 0)) {
      host.setReadiness("loading");
      host.setTitle(title);
    } else if (nodes.status === "error") {
      host.setReadiness("error", nodes.error ?? "Failed to load nodes");
      host.setTitle(title, { text: "Error", tone: "danger" });
    } else {
      host.setReadiness("ready");
      const offline = list.length - online;
      host.setTitle(title, offline > 0 ? { text: `${offline} offline`, tone: "danger" } : undefined);
    }
  }, [host, nodes, list.length, online]);

  const loading = !nodes || nodes.status === "idle" || (nodes.status === "loading" && nodes.nodes.length === 0);

  return (
    <div className={styles.root} data-testid={`fleet-preset-${pane.paneId}`}>
      <dl className={styles.strip} aria-label="Fleet" data-testid={`fleet-strip-${pane.paneId}`}>
        <Stat label="Nodes online" value={nodesReady ? `${online}/${list.length}` : undefined} tone="ok" />
        <Stat label="Running" value={running} tone="ok" />
        <Stat label="Runtimes" value={known ? `${ready}/${rts.length}` : undefined} tone="ok" />
        <Stat label="Need a look" value={known ? trouble : undefined} tone="failed" />
      </dl>

      <section className={styles.section} aria-label="Nodes">
        <h3 className={styles.sectionHead}>
          <span>Nodes</span>
          {nodesReady && <span className={styles.sectionCount}>{list.length}</span>}
        </h3>
        {loading ? (
          <div className={styles.stateBox}>
            <Skeleton label="Loading nodes…" lines={3} />
          </div>
        ) : nodes.status === "error" ? (
          <div className={styles.stateBox}>
            <Alert>Unable to load nodes: {nodes.error ?? "unknown error"}</Alert>
            <Button data-command="pane.press" size="sm" onClick={() => host.hub.touch("nodes", { force: true })}>
              Retry
            </Button>
          </div>
        ) : list.length === 0 ? (
          <div className={styles.empty} role="status">
            No nodes yet.
          </div>
        ) : (
          <div className={styles.cards} data-testid={`fleet-nodes-${pane.paneId}`}>
            {list.map((n) => (
              <NodeCard
                key={n.name}
                host={host}
                node={n}
                onRuns={(count) => setRunsByNode((m) => (m[n.name] === count ? m : { ...m, [n.name]: count }))}
              />
            ))}
          </div>
        )}
      </section>

      <section className={styles.section} aria-label="Runtimes">
        <h3 className={styles.sectionHead}>
          <span>Runtimes</span>
          {known && <span className={styles.sectionCount}>{rts.length}</span>}
        </h3>
        {groups.every((g) => g.state === "loading") ? (
          <div className={styles.stateBox}>
            <Skeleton label="Loading runtimes…" lines={2} />
          </div>
        ) : groups.every((g) => g.state === "failed") ? (
          <div className={styles.stateBox}>
            <Alert>Unable to load runtimes: {groups[0]?.error ?? "unknown error"}</Alert>
            <Button data-command="pane.press" size="sm" onClick={() => host.hub.touch("runtimes", { force: true })}>
              Retry
            </Button>
          </div>
        ) : rts.length === 0 && groups.every((g) => g.state === "ready") ? (
          <div className={styles.empty} role="status">
            No runtimes yet.
          </div>
        ) : (
          groups.map((g) => {
            const title = g.node ? nodeTitle(g.node) : g.key;
            return (
              <div key={g.key} className={styles.group} data-testid={grouped ? `fleet-runtimes-on-${g.key}` : undefined}>
                {grouped && (
                  <h4 className={styles.groupHead}>
                    <span>{title}</span>
                    {g.runtimes.length === 0 && <span>{GROUP_NOTE[g.state]}</span>}
                  </h4>
                )}
                {g.runtimes.length > 0 && <RuntimeList group={g} label={grouped ? `Runtimes on ${title}` : "Runtimes"} idPrefix={grouped ? `${g.key}-` : ""} />}
              </div>
            );
          })
        )}
      </section>
    </div>
  );
}

/** One node's runtimes with their login, health and last failure. */
function RuntimeList({ group, label, idPrefix }: { group: NodeRuntimes; label: string; idPrefix: string }) {
  return (
    <ul className={styles.list} aria-label={label}>
      {group.runtimes.map((r) => {
        const st = runtimeStatus(r);
        const failure = r.state !== "ok" && r.last_failure?.message ? r.last_failure.message : "";
        return (
          <li key={r.name} className={styles.staticRow} data-testid={`fleet-runtime-${idPrefix}${r.name}`}>
            <span className={styles.lead} aria-hidden="true">
              <span className={styles.dot} data-tone={st.tone} />
            </span>
            <span className={styles.main}>
              <span className={styles.line}>
                <span className={styles.rowTitle} data-named={r.display_name ? "" : undefined}>{r.display_name ?? r.name}</span>
                {r.harness && <span className={styles.who}>{r.harness}</span>}
              </span>
              {failure && <span className={styles.detail}>{failure}</span>}
            </span>
            <span className={styles.rowMeta}>
              <span className={styles.status} data-tone={st.tone}>
                {st.word}
              </span>
            </span>
          </li>
        );
      })}
    </ul>
  );
}

/** One node: its status, load now and runs, from its latest sample. */
function NodeCard({ host, node, onRuns }: { host: CanvasBoxHost; node: NodeSummary; onRuns: (count: number) => void }) {
  const [snap, setSnap] = useState<NodeMetricsSnapshot | null>(null);
  useEffect(() => host.hub.subscribe({ kind: "node.metrics", node: node.name, range: "1h" }, (s) => setSnap(s)), [host, node.name]);
  const status = nodeStatus(node);
  const cur = snap?.series?.current ?? null;
  const runs = nodeRuns(cur);
  const count = runs.task + runs.bot;
  const settled = snap !== null && snap.status !== "idle" && snap.status !== "loading";
  useEffect(() => {
    if (settled) onRuns(count);
  }, [settled, count, onRuns]);
  const version = cur?.node_version?.replace(/\s*\(.*\)$/, "") ?? "";
  return (
    <article className={styles.card} aria-label={nodeTitle(node)} data-testid={`fleet-node-${node.name}`}>
      <header className={styles.cardHead}>
        <span className={styles.dot} data-tone={status.tone} aria-hidden="true" />
        <span className={styles.cardTitle}>{nodeTitle(node)}</span>
        <span className={styles.status} data-tone={status.tone}>
          {status.word}
        </span>
        {version && <span className={styles.cardMeta}>{version}</span>}
      </header>
      {!snap || snap.status === "idle" || (snap.status === "loading" && !snap.series) ? (
        <Skeleton label="Loading its load…" lines={1} />
      ) : !cur ? (
        <p className={styles.drawerNote}>{node.connected ? "No sample yet." : "No recent sample: it reports once connected."}</p>
      ) : (
        <>
          <dl className={styles.meters}>
            {nodeLoad(cur).map((m) => (
              <div key={m.label} className={styles.meter}>
                <dt className={styles.meterLabel}>{m.label}</dt>
                <dd className={styles.meterValue}>{pctText(m.pct)}</dd>
                <div
                  className={styles.bar}
                  role="meter"
                  aria-label={`${m.label} in use`}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={m.pct === null ? undefined : Math.round(m.pct)}
                >
                  <span className={styles.barFill} data-high={(m.pct ?? 0) >= 85 || undefined} style={{ width: `${Math.min(100, Math.max(0, m.pct ?? 0))}%` }} />
                </div>
                {m.detail && <span className={styles.meterDetail}>{m.detail}</span>}
              </div>
            ))}
          </dl>
          <p className={styles.cardFoot}>
            {[
              `${runs.task} task run${runs.task === 1 ? "" : "s"}`,
              `${runs.bot} bot run${runs.bot === 1 ? "" : "s"}`,
              `${runs.service} service${runs.service === 1 ? "" : "s"}`,
            ].join(" · ")}
          </p>
        </>
      )}
    </article>
  );
}
