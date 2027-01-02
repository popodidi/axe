/** `axe.fleet`: each node's state, load and runs, then every node's runtimes with their login and health. */
import type { NodeSummary, RuntimeReport } from "@axe-os/api-types";
import type { NodeMetricsSnapshot, NodesListSnapshot, RuntimesListSnapshot } from "@axe-os/data-hub";
import { kindIcons } from "@axe-os/tokens";
import type { Block, Card, Row, Tone } from "./blocks";
import { GROUP_NOTE, nodeLoad, nodeRuns, nodeStatus, nodeTitle, pctText, runtimeGroups, runtimeNodes, runtimeStatus } from "./nodes";
import { described, NO_VALUES, waiting } from "./widget";
import { TILE_SIZES } from "./widget-contract";

export type FleetData = {
  nodes?: NodesListSnapshot;
  [metrics: `metrics:${string}`]: NodeMetricsSnapshot | undefined;
  [runtimes: `runtimes:${string}`]: RuntimesListSnapshot | undefined;
};

/** The nodes, connected ones first, then by title. */
const nodesOf = (d: FleetData): NodeSummary[] =>
  [...(d.nodes?.nodes ?? [])].sort((a, b) => Number(b.connected) - Number(a.connected) || nodeTitle(a).localeCompare(nodeTitle(b)));

/** Task and bot runs on a node, or null before its samples were read. */
function runsOn(d: FleetData, node: string): number | null {
  const snap = d[`metrics:${node}`];
  if (!snap || waiting(snap, snap.series ? 1 : 0)) return null;
  const runs = nodeRuns(snap.series?.current);
  return runs.task + runs.bot;
}

const some = (n: number, what: string) => `${n} ${what}${n === 1 ? "" : "s"}`;

/** One node: its status, load now and runs, from its latest sample. */
function cardOf(node: NodeSummary, snap: NodeMetricsSnapshot | undefined): Card {
  const { word, tone } = nodeStatus(node);
  const now = snap?.series?.current ?? null;
  const runs = nodeRuns(now);
  return {
    key: node.name,
    mark: { tone },
    state: word,
    title: nodeTitle(node),
    manages: { node: node.name },
    note: now?.node_version?.replace(/\s*\(.*\)$/, "") ?? "",
    blocks: waiting(snap, snap?.series ? 1 : 0)
      ? [{ type: "loading", label: "Loading its load…", rows: 1 }]
      : !now
        ? [{ type: "text", text: node.connected ? "No sample yet." : "No recent sample: it reports once connected.", quiet: true }]
        : [
            {
              type: "bars",
              items: nodeLoad(now).map((m) => ({
                label: m.label,
                about: `${m.label} in use`,
                percent: m.pct,
                text: pctText(m.pct),
                detail: m.detail,
                high: (m.pct ?? 0) >= 85,
              })),
            },
            { type: "text", text: [some(runs.task, "task run"), some(runs.bot, "bot run"), some(runs.service, "service")].join(" · ") },
          ],
  };
}

/** One runtime with its login, health and last failure. */
function rowOf(r: RuntimeReport, node: string, prefix: string): Row {
  const { word, tone } = runtimeStatus(r);
  return {
    key: `${prefix}${r.name}`,
    mark: { tone },
    state: word,
    title: r.display_name ?? r.name,
    whole: Boolean(r.display_name),
    by: r.harness,
    manages: { node, runtime: r.name },
    detail: (r.state !== "ok" && r.last_failure?.message) || "",
  };
}

function nodeBlocks(d: FleetData, list: readonly NodeSummary[]): Block[] {
  if (waiting(d.nodes, list.length)) return [{ type: "loading", label: "Loading nodes…", rows: 3 }];
  if (d.nodes?.status === "error")
    return [
      { type: "notice", kind: "error", text: `Unable to load nodes: ${d.nodes.error ?? "unknown error"}`, action: { label: "Retry", action: { reload: "nodes" } } },
    ];
  if (list.length === 0) return [{ type: "notice", kind: "empty", text: "No nodes yet." }];
  return [{ type: "cards", of: "node", items: list.map((n) => cardOf(n, d[`metrics:${n.name}`])) }];
}

function runtimeBlocks(groups: ReturnType<typeof runtimeGroups>): Block[] {
  if (groups.every((g) => g.state === "loading")) return [{ type: "loading", label: "Loading runtimes…", rows: 2 }];
  if (groups.every((g) => g.state === "failed"))
    return [
      {
        type: "notice",
        kind: "error",
        text: `Unable to load runtimes: ${groups[0]?.error ?? "unknown error"}`,
        action: { label: "Retry", action: { reload: "runtimes" } },
      },
    ];
  if (groups.every((g) => g.state === "ready" && g.runtimes.length === 0)) return [{ type: "notice", kind: "empty", text: "No runtimes yet." }];
  const list = (g: (typeof groups)[number], label: string, prefix: string): Block[] =>
    g.runtimes.length > 0 ? [{ type: "list", of: "runtime", label, rows: g.runtimes.map((r) => rowOf(r, g.key, prefix)) }] : [];
  // One node's runtimes need no heading.
  if (groups.length === 1) return list(groups[0]!, "Runtimes", "");
  return groups.map((g) => {
    const title = g.node ? nodeTitle(g.node) : g.key;
    return {
      type: "section",
      key: `runtimes-on-${g.key}`,
      title,
      ...(g.runtimes.length === 0 ? { aside: GROUP_NOTE[g.state] } : {}),
      blocks: list(g, `Runtimes on ${title}`, `${g.key}-`),
    };
  });
}

export const fleet = described<FleetData>()({
  id: "axe.fleet",
  title: "Fleet",
  icon: kindIcons.fleet,
  search: { hint: "Nodes and runtimes", words: "fleet nodes node machines runtimes logins load metrics" },
  overview: true,
  tileSizes: TILE_SIZES,
  heading: () => "Nodes and runtimes",
  inputs: NO_VALUES,
  settings: NO_VALUES,
  defaults: {},
  views: ["nodes.list", "node.metrics", "runtimes.list"],

  reads: (_s, d) => {
    const list = nodesOf(d);
    const settled = d.nodes?.status === "ready" || d.nodes?.status === "error";
    return {
      nodes: { kind: "nodes.list" },
      ...Object.fromEntries(list.map((n) => [`metrics:${n.name}`, { kind: "node.metrics", node: n.name, range: "1h" }])),
      ...Object.fromEntries(runtimeNodes(list, settled).map((node) => [`runtimes:${node}`, { kind: "runtimes.list", ...(node ? { node } : {}) }])),
    };
  },

  tick: () => null,

  head: (d) => {
    const title = "Nodes and runtimes";
    const snap = d.nodes;
    if (waiting(snap, snap?.nodes.length ?? 0)) return { title, state: "loading" };
    if (snap?.status === "error") return { title, state: "error", error: snap.error ?? "Failed to load nodes", badge: { text: "Error", tone: "danger" } };
    const offline = snap?.nodes.filter((n) => !n.connected).length ?? 0;
    return { title, state: "ready", ...(offline > 0 ? { badge: { text: `${offline} offline`, tone: "danger" } } : {}) };
  },

  describe: (d) => {
    const list = nodesOf(d);
    const nodesReady = d.nodes?.status === "ready";
    const groups = runtimeGroups(list, (node) => d[`runtimes:${node}`]);
    const runtimes = groups.flatMap((g) => g.runtimes);
    const tones = runtimes.map((r) => runtimeStatus(r).tone);
    const known = groups.some((g) => g.state === "ready");
    // Known once every node's samples were read.
    const running = list.length > 0 ? list.reduce<number | null>((sum, n) => {
      const on = runsOn(d, n.name);
      return sum === null || on === null ? null : sum + on;
    }, 0) : null;
    const stat = (label: string, value: number | string | null, tone: Tone) => ({ label, value, mark: { tone: value === 0 ? "idle" : tone } as const });
    return [
      {
        type: "stats",
        label: "Fleet",
        items: [
          stat("Nodes online", nodesReady ? `${list.filter((n) => n.connected).length}/${list.length}` : null, "ok"),
          stat("Running", running, "ok"),
          stat("Runtimes", known ? `${tones.filter((t) => t === "ok").length}/${runtimes.length}` : null, "ok"),
          stat("Need a look", known ? tones.filter((t) => t === "failed" || t === "warn").length : null, "failed"),
        ],
      },
      { type: "section", title: "Nodes", ...(nodesReady ? { aside: list.length } : {}), blocks: nodeBlocks(d, list) },
      { type: "section", title: "Runtimes", ...(known ? { aside: runtimes.length } : {}), blocks: runtimeBlocks(groups) },
    ];
  },
});
