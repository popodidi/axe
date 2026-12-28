// The Nodes view's model (multi-node phase 3, task 3644; store doc
// harvis/docs/decisions/axe-multi-node-ux.md) over `GET /api/nodes`
// (crates/axe-server/src/server/nodes_api.rs `view`): each node's state as
// people read it, its build and protocol drift against the server, the
// fleet's alerts, and which node a bot, task or rule runs on.
import { age } from "./node";
import { taskNodeOf } from "@axe-os/ui";
import { botNodeId, type RuntimeReport, type RuntimesView } from "./runtimes";

/** A node as `GET /api/nodes` lists it (`node_bind::Node` plus what the server holds in memory). */
export type NodeView = {
  name: string;
  /** `active`, `draining` or `removed`. */
  state: string;
  created_at?: string;
  last_seen_at?: string | null;
  connected?: boolean;
  leased?: boolean;
  bots?: string[];
  archived_bots?: string[];
  live_runs?: number;
  live_bot_runs?: number;
  services?: string[];
  tunnels?: number;
  keys?: number;
  /** `version::build()` from its register: `{version, commit, artifact}`. */
  build?: { version?: string; commit?: string | null } | string | null;
  protocol?: number | null;
  /** The oldest protocol the server serves this node at; absent from older servers. */
  min_protocol?: number | null;
  os?: string | null;
  arch?: string | null;
  labels?: string[];
  /** Its pinned Ed25519 key (base64url), when it joined with one. */
  pubkey?: string | null;
  machine_id?: string | null;
  /** Its host name as its last register said it (held in memory; older nodes send none). */
  host?: string | null;
  reconnect_epoch?: number;
  removed_at?: string | null;
  /** Its drain stops its services too (`--stop-services`). */
  stop_services?: boolean;
  /** Its speech-to-text models and setting (`lib/stt.ts`). */
  stt?: unknown;
};

/** The server's own build and protocol levels (`GET /api/version`). */
export type ServerLevels = { version?: string; protocol?: number; min_protocol?: number; min_node_protocol?: number };

/** A node's state as the list shows it: a word and its tone. */
export type NodeStatus = { word: "Active" | "Draining" | "Offline" | "Removed"; tone: "ok" | "warn" | "bad" | "neutral" };

/** The nodes `GET /api/nodes` gave; an answer that is not a list is none. */
export const nodeList = (v: unknown): NodeView[] =>
  Array.isArray(v) ? (v as NodeView[]).filter((n) => n && typeof n.name === "string") : [];

/** Enrolled nodes: every one not removed. */
export const enrolled = (nodes: NodeView[]) => nodes.filter((n) => n.state !== "removed");

export function nodeStatus(n: NodeView): NodeStatus {
  if (n.state === "removed") return { word: "Removed", tone: "neutral" };
  if (!n.connected) return { word: "Offline", tone: "bad" };
  if (n.state === "draining") return { word: "Draining", tone: "warn" };
  return { word: "Active", tone: "ok" };
}

/** Its build's version as `axe --version` prints it (`0.19.4 (1a2b3c4d5e6f)`); null before its first register. */
export function buildVersion(n: NodeView): string | null {
  const b = n.build;
  if (!b) return null;
  if (typeof b === "string") return b || null;
  return b.version || null;
}

/** A version with its commit cut to 7 characters, as git shows it: `0.19.4 (1a2b3c4)`. */
export const shortVersion = (v: string | null | undefined): string | null =>
  v ? v.replace(/\(([0-9a-f]{7})[0-9a-f]+\)/, "($1)") : null;

/** A node id the server made (a UUID) rather than a name someone gave or its host had. */
export const isGeneratedName = (name: string) =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(name);

/**
 * What people call the node: its name, or its host name when the name is a
 * generated id and the host is known (`hlab-vm` for `9bdededb-…`).
 */
export const nodeTitle = (n: Pick<NodeView, "name" | "host">): string =>
  isGeneratedName(n.name) && n.host ? n.host : n.name;

/** A node id's title among `nodes` (its host for a generated id); the id when it is not listed. */
export function titleOf(id: string, nodes: Pick<NodeView, "name" | "host">[] | null | undefined): string {
  const n = nodes?.find((x) => x.name === id);
  return n ? nodeTitle(n) : id;
}

/** A listed node's link state: `live`, `offline`, `draining`, `removed`; null when not listed. */
export function linkOf(id: string, nodes: NodeView[] | null | undefined): "live" | "offline" | "draining" | "removed" | null {
  const n = nodes?.find((x) => x.name === id);
  if (!n) return null;
  if (n.state === "removed") return "removed";
  if (!n.connected) return "offline";
  return n.state === "draining" ? "draining" : "live";
}

/** Nodes with the server's own (`own`) first, then by title. */
export function byOwnFirst<T extends Pick<NodeView, "name" | "host">>(nodes: T[], own: string | null | undefined): T[] {
  return [...nodes].sort(
    (a, b) => Number(b.name === own) - Number(a.name === own) || nodeTitle(a).localeCompare(nodeTitle(b)),
  );
}

/** The release part of a version string: `0.19.4` of `0.19.4 (1a2b3c4d5e6f)`. */
export const release = (v: string | null | undefined) => (v ? v.split(" ")[0] : null);

/** The oldest protocol the server serves this node at: what it says of the node, else of any node. */
export const minProtocol = (n: NodeView, s: ServerLevels | null | undefined): number | undefined =>
  n.min_protocol ?? s?.min_node_protocol ?? s?.min_protocol;

/** Below the server's oldest protocol: it finishes its runs and gets no new work (426) until it upgrades. */
export function skewed(n: NodeView, s: ServerLevels | null | undefined): boolean {
  const min = minProtocol(n, s);
  return typeof n.protocol === "number" && typeof min === "number" && n.protocol < min;
}

/** Another release than the server's (it still connects while its protocol is served). */
export function drifted(n: NodeView, s: ServerLevels | null | undefined): boolean {
  const mine = release(buildVersion(n));
  const theirs = release(s?.version);
  return !!mine && !!theirs && mine !== theirs;
}

/** `linux/amd64`, or null when it never said. */
export const platform = (n: NodeView) => (n.os || n.arch ? `${n.os ?? "?"}/${n.arch ?? "?"}` : null);

/** Open runs it holds: task runs and bot runs. */
export const liveRuns = (n: NodeView) => (n.live_runs ?? 0) + (n.live_bot_runs ?? 0);

/** When it was last heard from, as the list says it: `just now`, `4m ago`, `never`. */
export function lastSeen(n: NodeView, now = Date.now()): string {
  if (n.connected) return "now";
  if (!n.last_seen_at) return "never";
  const secs = Math.max(0, Math.round((now - Date.parse(n.last_seen_at)) / 1000));
  return Number.isFinite(secs) ? (secs < 10 ? "just now" : `${age(secs)} ago`) : "never";
}

/** Its pinned key, shortened as the Overview shows it: `ed25519:3a9f…12d4`. */
export function keyText(n: NodeView): string {
  if (!n.pubkey) return n.keys ? `legacy key (${n.keys} live)` : "none";
  const k = n.pubkey;
  return `ed25519:${k.length > 12 ? `${k.slice(0, 6)}…${k.slice(-4)}` : k}`;
}

/** One alert above the fleet: an offline or skewed node and what it holds. */
export type NodeAlert = { node: string; text: string };

/**
 * The fleet's alerts: a node that is offline (with the runs it still holds
 * open), or below the server's oldest protocol. Removed nodes raise none.
 */
export function fleetAlerts(nodes: NodeView[], s: ServerLevels | null | undefined, now = Date.now()): NodeAlert[] {
  return enrolled(nodes).flatMap((n) => {
    const skew = skewed(n, s);
    if (n.connected && !skew) return [];
    const parts: string[] = [];
    if (!n.connected) parts.push(n.last_seen_at ? `disconnected ${lastSeen(n, now)}` : "has not connected yet");
    if (skew) parts.push(`protocol v${n.protocol} < min v${minProtocol(n, s)}`);
    const runs = liveRuns(n);
    const held = runs ? ` with ${runs} unresolved run${runs === 1 ? "" : "s"}` : "";
    return [{ node: n.name, text: `${parts.join(", ")}${held}` }];
  });
}

/** The alert banner's title: `1 node offline with version skew`, `2 nodes offline`. */
export function alertTitle(nodes: NodeView[], s: ServerLevels | null | undefined): string {
  const list = enrolled(nodes);
  const offline = list.filter((n) => !n.connected).length;
  const skew = list.filter((n) => skewed(n, s)).length;
  const count = (k: number, w: string) => `${k} node${k === 1 ? "" : "s"} ${w}`;
  if (offline && skew) return `${count(offline, "offline")} with version skew`;
  if (offline) return count(offline, "offline");
  return count(skew, "below the server's protocol");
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

/** A runtime is ready to take a run. */
export const ready = (r: RuntimeReport) => !r.pending && r.state === "ok";

/** A selection rule (`GET /api/rules`, `rule::Rule`). */
export type Rule = {
  id: number;
  match: Partial<Record<"workload" | "repo" | "goal" | "label" | "bot" | "owner" | "channel", string>>;
  /**
   * Its entries in order: `node` names a node id for one (node, runtime)
   * tuple (`harness` is then a runtime name, or a harness on that node);
   * without it the entry expands to every such runtime on the allowed nodes.
   */
  use: { node?: string; harness: string; model?: string; effort?: string }[];
  priority: number;
  created_at?: string;
  owner?: string;
};

/** The rule's match as `axe rule list` prints it: `bot=cos workload=review`, `* (default)`. */
export function matchText(r: Rule): string {
  const pairs = Object.entries(r.match ?? {}).filter(([, v]) => v);
  return pairs.length ? pairs.map(([k, v]) => `${k}=${v}`).join(" ") : "* (default)";
}

/** The nodes a rule's tuple entries name (ids), in order. */
export const ruleNodes = (r: Rule): string[] => [...new Set(r.use.flatMap((u) => (u.node ? [u.node] : [])))];

/** One `use` entry: `claude-code:opus:high`, `vm/claude-1` (`title` names a node id). */
export const entryText = (u: Rule["use"][number], title: (id: string) => string = (id) => id) =>
  (u.node ? `${title(u.node)}/` : "") + [u.harness, u.model ?? "", u.effort ?? ""].join(":").replace(/:+$/, "");

/** The bot a rule's runs belong to, when it names one: `bot=` or `owner=bot:`. */
export function ruleBot(r: Rule): string | null {
  if (r.match?.bot) return r.match.bot;
  const o = r.match?.owner;
  return o?.startsWith("bot:") ? o.slice(4) : null;
}

/** Whether runtime check on `node` passes for a rule's harnesses: the first ready one. */
export type RuleCheck = { tone: "ok" | "warn" | "bad" | "neutral"; text: string };

/**
 * A rule's runtime check on its target node: ready when a runtime one of
 * its entries names there (a harness, or a tuple's runtime) is ok; else why not (offline, draining, missing, or
 * the runtime's state). `node` null: the rule applies on any bot's node,
 * checked per node at claim time.
 */
export function ruleCheck(
  r: Rule,
  node: NodeView | null | undefined,
  runtimes: RuntimesView | undefined,
): RuleCheck {
  if (node === null) return { tone: "neutral", text: "Checked per node" };
  if (!node) return { tone: "bad", text: "Bot has no node" };
  if (!node.connected) return { tone: "bad", text: `${nodeTitle(node)} offline` };
  // Entries for this node: the shorthand ones, and tuples naming it.
  const uses = r.use.filter((u) => !u.node || u.node === node.name);
  const harnesses = [...new Set(uses.map((u) => u.harness))];
  const mine = (runtimes?.runtimes ?? []).filter(
    (x) => uses.some((u) => u.harness === x.harness || u.harness === x.name) && !x.pending,
  );
  const ok = mine.find(ready);
  if (node.state === "draining") return { tone: "warn", text: `${nodeTitle(node)} draining` };
  if (ok) return { tone: "ok", text: `Ready on ${nodeTitle(node)}` };
  if (!runtimes) return { tone: "neutral", text: "Checking…" };
  if (!mine.length) return { tone: "bad", text: `No ${harnesses.join(" or ")} on ${nodeTitle(node)}` };
  return { tone: "warn", text: `${mine[0].display_name ?? mine[0].name} ${mine[0].state.replace(/_/g, " ")} on ${nodeTitle(node)}` };
}
