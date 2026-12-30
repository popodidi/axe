// The portal's own part of nodes: its filters, and which node a bot or a
// task runs on. A node's state, alerts and rules are shared by every client
// (`@axe-os/client-core/fleet-nodes`, `/rules`).
import type { NodeView } from "@axe-os/client-core/fleet-nodes";
import { taskNodeOf } from "@axe-os/ui";

/** The nodes `GET /api/nodes` gave; an answer that is not a list is none. */
export const nodeList = (v: unknown): NodeView[] =>
  Array.isArray(v) ? (v as NodeView[]).filter((n) => n && typeof n.name === "string") : [];

/** A listed node's link state: `live`, `offline`, `draining`, `removed`; null when not listed. */
export function linkOf(id: string, nodes: NodeView[] | null | undefined): "live" | "offline" | "draining" | "removed" | null {
  const n = nodes?.find((x) => x.name === id);
  if (!n) return null;
  if (n.state === "removed") return "removed";
  if (!n.connected) return "offline";
  return n.state === "draining" ? "draining" : "live";
}

/** The node id of a bot's `node` (`node:<id>`); none for `node:default` or `node:none`. */
export function botNodeId(node?: string | null): string | null {
  const id = node?.startsWith("node:") ? node.slice("node:".length) : null;
  return id && id !== "default" && id !== "none" ? id : null;
}

/**
 * Each bot's allowed node ids in order, by bot name (`allowed_nodes`, v60;
 * `node` alone from older servers). Unplaced bots have none.
 */
export function botNodes(
  bots: { name: string; node?: string | null; allowed_nodes?: string[] | null }[] | null | undefined,
): Map<string, string[]> {
  const m = new Map<string, string[]>();
  for (const b of bots ?? []) {
    const ids = (b.allowed_nodes?.length ? b.allowed_nodes : [b.node]).map(botNodeId).filter((x): x is string => !!x);
    if (ids.length) m.set(b.name, [...new Set(ids)]);
  }
  return m;
}

/**
 * A task's node as Tasks show it (store doc
 * harvis/docs/decisions/axe-multi-node-affinity-dispatch.md §6.2): its pinned
 * node, else its requested node, else its owner bot's node when the bot
 * allows only one; null is `auto` (its first usable tuple picks at dispatch).
 */
export function taskNode(
  t: { owner?: string | null; pinned_node?: string | null; requested_node?: string | null },
  nodes: Map<string, string[]>,
): string | null {
  const own = taskNodeOf(t).node;
  if (own) return own;
  const allowed = t.owner?.startsWith("bot:") ? nodes.get(t.owner.slice(4)) : undefined;
  return allowed?.length === 1 ? allowed[0] : null;
}

/** A pending task pinned (or sent) to a node that is not connected: the node it waits for. */
export function taskWaitsFor(
  t: { status?: string; state?: string; pinned_node?: string | null; requested_node?: string | null },
  nodes: NodeView[] | null | undefined,
): string | null {
  if ((t.status ?? t.state) !== "pending" || !nodes) return null;
  const own = taskNodeOf(t).node;
  if (!own) return null;
  const n = nodes.find((x) => x.name === own);
  return !n || !n.connected || n.state !== "active" ? own : null;
}

/** The node filter's pills: All, then each node with its count, most first; none for one node or fewer. */
export function nodePills(items: (string | null)[]): { value: string; label: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const n of items) if (n) counts.set(n, (counts.get(n) ?? 0) + 1);
  if (counts.size < 2) return [];
  const each = [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  return [
    { value: "", label: "All", count: items.length },
    ...each.map(([value, count]) => ({ value, label: value, count })),
  ];
}
