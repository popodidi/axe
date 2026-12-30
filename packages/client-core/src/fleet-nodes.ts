/**
 * Nodes as every client's management view shows them, over `GET /api/nodes`
 * (crates/axe-server/src/server/nodes_api.rs `view`): each node's state as
 * people read it, its build and protocol drift against the server, the
 * fleet's alerts, and what draining, reconciling or removing one asks first.
 */
import type { Ask } from "./ask";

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
  /** Its speech-to-text models and setting (`stt.ts`). */
  stt?: unknown;
};

/** The server's own build and protocol levels (`GET /api/version`). */
export type ServerLevels = { version?: string; protocol?: number; min_protocol?: number; min_node_protocol?: number };

/** A node's state as the list shows it: a word and its tone. */
export type NodeStatus = { word: "Active" | "Draining" | "Offline" | "Removed"; tone: "ok" | "warn" | "bad" | "neutral" };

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
 * generated id and the host is known (`build-vm` for `9bdededb-…`).
 */
export const nodeTitle = (n: Pick<NodeView, "name" | "host">): string =>
  isGeneratedName(n.name) && n.host ? n.host : n.name;

/** A node id's title among `nodes` (its host for a generated id); the id when it is not listed. */
export function titleOf(id: string, nodes: Pick<NodeView, "name" | "host">[] | null | undefined): string {
  const n = nodes?.find((x) => x.name === id);
  return n ? nodeTitle(n) : id;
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

/** Seconds as a short age, rounded down: 12s, 4m, 3h, 2d. */
export function age(secs: number): string {
  const s = Math.max(0, Math.round(secs));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** What a drain asks first; stopping its services too is a choice beside it. */
export const drainAsk = (name: string): Ask => ({
  title: `Drain ${name}?`,
  description:
    "A soft drain: no new task or wake starts here and scheduled service runs pause; live runs finish, its bots are told and keep answering, and long-running services and tunnels stay up until maintenance.",
  confirm: "Start drain",
});

/** What settling a dead node's open work asks first (it also needs a reason). */
export const reconcileAsk = (name: string, runs: number): Ask => ({
  title: `Reconcile ${name}?`,
  description: `Resolves what the dead node left open: its claimed tasks are escalated and its ${runs || ""} open run${runs === 1 ? "" : "s"} end, so its bots can move. Refused while it is live.`,
  confirm: "Reconcile",
});

/** What removing a node asks first: what the server refuses it for, with `bots` on it and `runs` open. */
export function removeNodeAsk(name: string, bots: number, runs: number, force: boolean): Ask {
  const held = [
    ...(bots ? [`${plural(bots, "bot lives", "bots live")} on it`] : []),
    ...(runs ? [`it holds ${plural(runs, "open run", "open runs")}`] : []),
  ];
  return {
    title: `Remove ${name}?`,
    description: held.length
      ? `Revokes its keys, ends its link and closes its tunnels. Refused while ${held.join(" and ")}: move them first, or force.`
      : "Revokes its keys, ends its link and closes its tunnels. Its history stays.",
    confirm: `${force ? "Force remove" : "Remove"} ${name}`,
  };
}

/** What a new key means for this node, before one is made. */
export const rotateKeyNote = (n: Pick<NodeView, "pubkey">): string =>
  n.pubkey
    ? "This node signs with its own Ed25519 key, which stays pinned. A new key here is only for a legacy start with a key file."
    : "Mints a new key for the node, shown once. Its old keys keep working for the grace period so it can restart on the new one.";
