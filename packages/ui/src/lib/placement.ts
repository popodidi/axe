// Two-stage placement as the Web Portal and Axe Desktop show it, read-only
// (store doc harvis/docs/decisions/axe-multi-node-affinity-dispatch.md §2.4,
// §6.2): a bot's ordered allowed nodes, a task's pinned or requested node,
// and Stage 1's candidate chain from `GET /api/runtime-config?task=|?bot=`
// (`stage1`, crates/axe-server/src/server.rs `runtime_config_view`).

/** A candidate node's state as Stage 1 reads it. */
export type NodeLink = "live" | "offline" | "draining" | "removed";

/** One Stage 1 candidate: its node (`node:<id>`), state, dispatch mode and Stage 2 health. */
export type Stage1Candidate = {
  node: string;
  state: NodeLink;
  /** `push` or `pull` from its last register; null when it never said. */
  mode: "push" | "pull" | null;
  /** A runtime the work can use is healthy there; null when it has not reported. */
  healthy: boolean | null;
};

/** Stage 1 of a task or bot (`placement::Stage1` plus the server's per-candidate view). */
export type Stage1View = {
  allowed: string[];
  requested: string | null;
  pinned: string | null;
  /** The winning `--on` rule (`rule:N (match)`), if any. */
  rule: string | null;
  on: string[];
  candidates: Stage1Candidate[];
  /** Locked to its pinned node: it waits there and never moves (OD-2). */
  held: boolean;
  /** The node Stage 1 picks now; null when none takes it. */
  chosen: string | null;
};

const LINKS: NodeLink[] = ["live", "offline", "draining", "removed"];
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);

/** Stage 1 of a `GET /api/runtime-config` reply; null when the server sent none (before v60). */
export function stage1From(reply: unknown): Stage1View | null {
  const s = reply && typeof reply === "object" ? (reply as { stage1?: unknown }).stage1 : null;
  if (!s || typeof s !== "object") return null;
  const r = s as Record<string, unknown>;
  const candidates: Stage1Candidate[] = [];
  for (const c of Array.isArray(r.candidates) ? r.candidates : []) {
    if (!c || typeof c !== "object" || typeof (c as { node?: unknown }).node !== "string") continue;
    const x = c as Record<string, unknown>;
    candidates.push({
      node: x.node as string,
      state: LINKS.includes(x.state as NodeLink) ? (x.state as NodeLink) : "offline",
      mode: x.mode === "push" || x.mode === "pull" ? x.mode : null,
      healthy: typeof x.healthy === "boolean" ? x.healthy : null,
    });
  }
  return {
    allowed: strings(r.allowed),
    requested: str(r.requested),
    pinned: str(r.pinned),
    rule: str(r.rule),
    on: strings(r.on),
    candidates,
    held: r.held === true,
    chosen: str(r.chosen),
  };
}

/** A node principal's id: `mac` of `node:mac`; null for none (`node:default`, `node:none`). */
export function nodeIdOf(principal: string | null | undefined): string | null {
  if (!principal) return null;
  const id = principal.startsWith("node:") ? principal.slice("node:".length) : principal;
  return id && id !== "default" && id !== "none" ? id : null;
}

/** An `--on` target as people read it: `mac`, `label:local`, `any`. */
export const onTargetText = (t: string) => (t.startsWith("node:") ? t.slice("node:".length) : t);

/** How a task's node was set: stamped by its first run, asked for before it, or left to Stage 1. */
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
 * The node a held task waits for: its pinned (or requested) node when that
 * is its only candidate and it is not live. Null when it can run, or moves.
 */
export function waitingFor(s: Stage1View | null | undefined): string | null {
  if (!s) return null;
  const only = s.pinned ?? s.requested;
  if (!only) return null;
  const c = s.candidates.find((x) => x.node === only);
  return !c || c.state !== "live" ? nodeIdOf(only) : null;
}
