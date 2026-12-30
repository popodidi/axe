/**
 * What Settings → Nodes shows: this Mac's node first, then the others, and
 * what each one says of itself. The last data of each profile is kept in
 * memory with its time, so it stays readable while the server is away.
 */
import { isGeneratedName, nodeStatus as fleetStatus, skewed, type NodeView } from "@axe-os/client-core/fleet-nodes";
import { nodeLoad, nodeTitle } from "@axe-os/client-core";
import type { NodeSample, NodeSeries } from "@axe-os/api-types";
import type { NodeDetail } from "@axe-os/api-types";
import { useMemo } from "react";
import type { NodeSummary } from "../shared/api-types";
import type { ProfileView } from "../shared/profiles";
import { useLast, useView } from "./bots-data";
import { useHubNodes } from "./hub-client";
import { useConnection } from "./use-connection";

export type NodesData = {
  /** This Mac's first, then those that are connected, each by its title. */
  nodes: NodeSummary[];
  /** This Mac's, when the server has one. */
  mine: NodeSummary | null;
  loading: boolean;
  error: string | null;
  /** When this was last true (ms); null while connected. */
  since: number | null;
  connected: boolean;
  /** Its title; two with the same one also show their ids. */
  title: (node: string) => string;
};

/** Which of `nodes` is this Mac's: the one the app enrolled for the profile (`own`), else the only one that says it runs on this computer. */
export function mineOf(nodes: readonly NodeSummary[], own: string | null | undefined): NodeSummary | null {
  if (own) return nodes.find((n) => n.name === own) ?? null;
  const here = nodes.filter((n) => n.here);
  const up = here.filter((n) => n.connected);
  // Several on one computer: which of them the app runs is not known.
  return (up.length > 0 ? up : here).length === 1 ? (up[0] ?? here[0]!) : null;
}

/** A node's title among `nodes`: with its id where two have the same one. */
export function titleAmong(nodes: readonly NodeSummary[], node: string): string {
  const n = nodes.find((x) => x.name === node);
  if (!n) return isGeneratedName(node) ? node.slice(0, 8) : node;
  const title = nodeTitle(n);
  return title !== node && nodes.some((x) => x.name !== node && nodeTitle(x) === title) ? `${title} (${node.slice(0, 8)})` : title;
}

export function useNodes(p: ProfileView, enabled: boolean): NodesData {
  const connected = useConnection().status === "connected";
  const listed = useHubNodes(enabled);
  const last = useLast(`${p.id} nodes`, enabled ? listed.data : undefined, connected);
  const all = last.value;
  const own = p.node.enrollment?.name;
  const mine = useMemo(() => mineOf(all ?? [], own), [all, own]);
  const nodes = useMemo(
    () => [...(all ?? [])].sort((a, b) => Number(b === mine) - Number(a === mine) || Number(b.connected) - Number(a.connected) || nodeTitle(a).localeCompare(nodeTitle(b)) || a.name.localeCompare(b.name)),
    [all, mine],
  );
  return {
    nodes,
    mine,
    loading: enabled && connected && !all && !listed.isError,
    error: all ? null : (listed.error?.message ?? null),
    since: last.since,
    connected,
    title: (node) => titleAmong(nodes, node),
  };
}

export type NodeNow = {
  detail: NodeDetail | undefined;
  /** Its last sample, while it is connected. */
  sample: NodeSample | null;
  server: string | null;
  since: number | null;
  /** Why it could not be read. */
  error: string | null;
};

/** What `node` says of itself. */
export function useNode(profile: string, node: string | null, connected: boolean): NodeNow {
  const detail = useView(node ? { kind: "node.detail", node } : null);
  const metrics = useView(node ? { kind: "node.metrics", node, range: "1h" } : null);
  const d = useLast<NodeDetail>(`${profile} node ${node}`, detail?.detail ?? undefined, connected);
  const m = useLast<NodeSeries>(`${profile} metrics ${node}`, metrics?.series ?? undefined, connected);
  return { detail: d.value, sample: m.value?.current ?? null, server: m.value?.server_version ?? null, since: d.since, error: d.value ? null : (detail?.error ?? null) };
}

const OS: Record<string, string> = { macos: "macOS", darwin: "macOS", linux: "Linux", windows: "Windows" };
export const osName = (os: string | null | undefined) => (os ? (OS[os.toLowerCase()] ?? os) : null);

/** Its state in a word and the colour of its dot. */
export function stateOf(n: NodeSummary, detail: NodeDetail | undefined): { word: "Online" | "Draining" | "Offline"; tone: "ok" | "warn" | "idle" } {
  const { word } = fleetStatus({ name: n.name, state: n.state, connected: n.connected });
  if (word === "Offline") return { word, tone: "idle" };
  if (word === "Draining") return { word, tone: "warn" };
  return { word: "Online", tone: detail && skewed(detail as NodeView, null) ? "warn" : "ok" };
}

/** Since when it is connected (s), while it is. The server writes a date; its type says a number. */
export function connectedSince(d: NodeDetail): number | null {
  const at: unknown = d.registered_at;
  const s = typeof at === "string" ? Date.parse(at) / 1000 : typeof at === "number" ? at : NaN;
  return d.connected && Number.isFinite(s) ? s : null;
}

const ages: [number, string][] = [
  [86_400, "day"],
  [3600, "hour"],
  [60, "minute"],
];
/** `2 days ago`; null when it was never seen. */
export function seenAgo(at: string | null | undefined, now = Date.now()): string | null {
  const s = at ? (now - Date.parse(at)) / 1000 : NaN;
  if (!Number.isFinite(s)) return null;
  const [len, unit] = ages.find(([l]) => s >= l) ?? [0, ""];
  if (!len) return "just now";
  const n = Math.floor(s / len);
  return `${n} ${unit}${n === 1 ? "" : "s"} ago`;
}

/** Processor, memory and disk now. */
export const loadOf = (sample: NodeSample | null) => (sample ? nodeLoad(sample) : null);
