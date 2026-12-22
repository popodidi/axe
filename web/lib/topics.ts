/**
 * What a server change touched, as the change stream names it
 * (crates/axe-core/src/topic.rs), and two of the portal's own: `bot` stands
 * for every `bot:<id>`, and `window` is a time range that ends now, which
 * moves on without a change: read again once a minute, as samples arrive.
 */
export type Topic =
  | "activity"
  | "blobs"
  | "bot"
  | "bots"
  | "chats"
  | "docs"
  | "forms"
  | "goals"
  | "node"
  | "node_samples"
  | "runtimes"
  | "services"
  | "tasks"
  | "tunnels"
  | "window";

/**
 * What a live read shows, so what makes it read again. `"*"`: only a change
 * that names no topic (rules, identities, tokens), which every read follows.
 */
export type Topics = readonly [Topic, ...Topic[]] | readonly ["*"];

/** The least time between two reads a topic causes. */
export const PACE_MS = 1000;
/**
 * Samples come from every node every 15 s. A chart follows them at that
 * pace, whatever the number of nodes.
 */
export const SAMPLES_PACE_MS = 15_000;

/** The pace of a `window`. */
export const WINDOW_PACE_MS = 60_000;

const paceOf = (t: Topic): number =>
  t === "window" ? WINDOW_PACE_MS : t === "node_samples" ? SAMPLES_PACE_MS : PACE_MS;

/**
 * How soon a read of `topics` follows a change of `changed` (the stream's
 * names): the least time since its last read, or null when the change is not
 * its own.
 */
export function paceFor(topics: Topics, changed: readonly string[]): number | null {
  if (changed.includes("*")) return PACE_MS;
  const names = changed.flatMap((c) =>
    c.startsWith("bot:") ? ["bot"] : c === "node_samples" ? [c, "window"] : [c],
  );
  const paces = (topics as readonly (Topic | "*")[]).filter((t) => t !== "*" && names.includes(t)).map((t) => paceOf(t as Topic));
  return paces.length ? Math.min(...paces) : null;
}
