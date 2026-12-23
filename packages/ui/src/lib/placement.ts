// Placement as the Web Portal and Axe Desktop show it, read-only: a rule's
// ordered (node, runtime) tuples with each one's status and the one chosen
// now, from `GET /api/runtime-config?task=|?bot=` (`plan` and `tuples`,
// crates/axe-server/src/server.rs `runtime_config_view`; the walk is
// crates/axe-core/src/placement.rs `walk`).

/** A node's link state (fleet view): `live`, `offline`, `draining`, `removed`. */
export type NodeLink = "live" | "offline" | "draining" | "removed";

/** A tuple's status in the walk (`placement::Status`). */
export type TupleStatus = "live" | "offline" | "full" | "out" | "filtered";

/** One (node, runtime) tuple of the list, in walk order. */
export type TupleItem = {
  /** `node/runtime` as `axe rule explain` prints it. */
  tuple: string;
  /** Its node principal (`node:<id>`). */
  node: string;
  /** Its runtime; null when the node has not reported its runtimes. */
  runtime: string | null;
  /** The `--use` entry it comes from, as written. */
  entry: string;
  status: TupleStatus;
  /** Why it is out or filtered. */
  why: string | null;
  chosen: boolean;
  /** It holds the bot's session, so it went first. */
  session: boolean;
  /** Its node dispatches by legacy pull. */
  pull: boolean;
  draining: boolean;
};

/** A task's or bot's placement (`placement::Plan` plus the walk). */
export type PlacementView = {
  allowed: string[];
  requested: string | null;
  pinned: string | null;
  /** Locked to its pinned node: it waits there and never moves (OD-2). */
  held: boolean;
  /** Where its list comes from (`rule:N (match)`, a use layer, `no rule`). */
  source: string | null;
  tuples: TupleItem[];
  /** The tuple chosen now (`node/runtime`); null when none can run it. */
  chosen: string | null;
  /**
   * What becomes of it when none can run it (`unplaced` in server.rs):
   * null with one chosen, and from servers that do not say.
   */
  unplaced: Unplaced | null;
};

/** Work with no usable tuple: it waits, or `node` resumes or escalates it. */
export type Unplaced = { then: "wait" | "resume" | "escalate"; node: string | null };

const STATUSES: TupleStatus[] = ["live", "offline", "full", "out", "filtered"];
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" ? (v as Record<string, unknown>) : {});

function unplacedFrom(v: unknown): Unplaced | null {
  const { then, node } = obj(v);
  return then === "wait" || then === "resume" || then === "escalate" ? { then, node: str(node) } : null;
}

/** The placement of a `GET /api/runtime-config` reply; null when the server sent no tuple list. */
export function placementFrom(reply: unknown): PlacementView | null {
  const r = obj(reply);
  if (!Array.isArray(r.tuples)) return null;
  const tuples: TupleItem[] = [];
  for (const t of r.tuples) {
    const x = obj(t);
    if (typeof x.tuple !== "string" || typeof x.node !== "string") continue;
    tuples.push({
      tuple: x.tuple,
      node: x.node,
      runtime: str(x.runtime),
      entry: str(x.entry) ?? "",
      status: STATUSES.includes(x.status as TupleStatus) ? (x.status as TupleStatus) : "offline",
      why: str(x.why),
      chosen: x.chosen === true,
      session: x.session === true,
      pull: x.mode === "pull",
      draining: x.draining === true,
    });
  }
  const plan = obj(r.plan);
  return {
    allowed: strings(plan.allowed),
    requested: str(plan.requested),
    pinned: str(plan.pinned),
    held: plan.held === true,
    source: str(plan.source),
    tuples,
    chosen: str(r.chosen),
    unplaced: unplacedFrom(r.unplaced),
  };
}

/** The node principal of the chosen tuple, if any. */
export function chosenNode(s: PlacementView | null | undefined): string | null {
  return s?.tuples.find((t) => t.chosen)?.node ?? null;
}

/** A node principal's id: `mac` of `node:mac`; null for none (`node:default`, `node:none`). */
export function nodeIdOf(principal: string | null | undefined): string | null {
  if (!principal) return null;
  const id = principal.startsWith("node:") ? principal.slice("node:".length) : principal;
  return id && id !== "default" && id !== "none" ? id : null;
}

/** How a task's node was set: stamped by its first run, asked for before it, or picked at dispatch. */
export type TaskNodeHow = "pinned" | "requested" | "auto";

/** A task's node: `pinned_node ?? requested_node ?? auto` (ids, not principals). */
export function taskNodeOf(t: { pinned_node?: string | null; requested_node?: string | null }): {
  node: string | null;
  how: TaskNodeHow;
} {
  const pinned = nodeIdOf(t.pinned_node);
  if (pinned) return { node: pinned, how: "pinned" };
  const requested = nodeIdOf(t.requested_node);
  if (requested) return { node: requested, how: "requested" };
  return { node: null, how: "auto" };
}

/**
 * The node a held task waits for: its pinned (or requested) node while no
 * tuple there sees it live (connected and not draining). Null when it can
 * run, moves, or a live node there resumes or escalates it.
 */
export function waitingFor(s: PlacementView | null | undefined): string | null {
  if (!s || (s.unplaced && s.unplaced.then !== "wait")) return null;
  const only = s.pinned ?? s.requested;
  if (!only) return null;
  const up = s.tuples.some((t) => t.node === only && !t.draining && (t.status === "live" || t.status === "full" || t.status === "out"));
  return up ? null : nodeIdOf(only);
}

/** The live node that will escalate the task: it has no runtime for any entry. Null otherwise. */
export function escalatesOn(s: PlacementView | null | undefined): string | null {
  return s?.unplaced?.then === "escalate" ? nodeIdOf(s.unplaced.node) : null;
}
