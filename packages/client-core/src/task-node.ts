/** Which node a task runs on. */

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
