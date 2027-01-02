import type { ViewSpec } from "./types";

/**
 * What a server change touched, as `topics_changed` names it
 * (crates/axe-core/src/topic.rs); `bot` stands for every `bot:<id>`.
 */
export type HubTopic =
  | "activity"
  | "blobs"
  | "bot"
  | "bots"
  | "docs"
  | "forms"
  | "goals"
  | "inbox"
  | "node"
  | "node_samples"
  | "pins"
  | "runtimes"
  | "services"
  | "tasks"
  | "tunnels";

/** The least time between two reads of a view that topics cause. */
export const TOPIC_PACE_MS = 1000;

/**
 * The topics each view reads again on, and no other. A view without one is
 * kept by the chat socket's own events or by its own tail, or never changes;
 * a change that names no topic (`"*"`) reaches every view that has one.
 */
export const VIEW_TOPICS = {
  // The socket carries these changes whole.
  "chats.summary": [],
  "chats.search": [],
  "chat.threads": [],
  "chat.messages": [],
  "refs.batch": [],
  "search.resources": ["bots", "tasks", "docs", "blobs"],
  "bots.list": ["bots"],
  "bot.detail": ["bots", "bot"],
  "nodes.list": ["node"],
  "node.detail": ["node"],
  // A log is read when asked for: the node changes all the time.
  "node.logs": [],
  // A bot's runtime is a rule; other rule writes name no topic.
  "rules.list": ["bots"],
  "runtimes.list": ["runtimes"],
  "form.detail": ["forms"],
  "node.stt": ["node"],
  "doc.detail": ["docs"],
  "doc.log": ["docs"],
  "doc.comments": ["docs"],
  "docs.list": ["docs"],
  "blob.meta": ["blobs"],
  "task.detail": ["tasks", "activity"],
  "task.events": ["tasks", "activity"],
  "task.runs": ["tasks", "activity"],
  "tasks.list": ["tasks", "activity"],
  // The log's own tail follows a live run and reads its meta at the end.
  "run.log": [],
  "run.meta": [],
  // Runs start, report activity and end through task and bot topics.
  "runs.list": ["tasks", "activity", "bots", "bot"],
  // Asks are escalations (tasks) and bot cards (a bot's messages).
  "asks.list": ["tasks", "bots", "bot"],
  // A node that goes away may still run one, which a move asks about.
  "services.list": ["services", "node"],
  "service.logs": ["services"],
  "node.metrics": ["node", "node_samples"],
  "goals.list": ["goals"],
  // A routine edit and a firing (it creates a task) both name `tasks`.
  "routines.list": ["tasks"],
  "routine.tasks": ["tasks"],
  "tunnels.list": ["tunnels"],
  "tunnels.detail": ["tunnels"],
  "pins.list": ["pins"],
  "inbox.list": ["inbox"],
  "stats.cost": ["tasks", "activity", "runtimes"],
  "stats.history": ["tasks", "activity"],
  "stats.attention": ["tasks", "activity"],
  "stats.flow": ["tasks", "activity"],
} as const satisfies Record<ViewSpec["kind"], readonly HubTopic[]>;

/** The view kinds a change of `changed` (the server's names) reads again. */
export function viewsOf(changed: readonly string[]): Set<ViewSpec["kind"]> {
  const all = changed.includes("*");
  const names = new Set(changed.map((c) => (c.startsWith("bot:") ? "bot" : c)));
  const kinds = Object.entries(VIEW_TOPICS) as [ViewSpec["kind"], readonly HubTopic[]][];
  return new Set(kinds.filter(([, topics]) => (all ? topics.length > 0 : topics.some((t) => names.has(t)))).map(([kind]) => kind));
}

/**
 * Latest server change number relevant to `kind`, given the server's per-topic
 * `topic_seqs` map from `hello`. Returns `0` when no relevant topic has changed
 * since server boot.
 */
export function serverSeqForKind(kind: ViewSpec["kind"], topicSeqs: Readonly<Record<string, number>>): number {
  const wildcard = topicSeqs["*"] ?? 0;
  if (kind === "chats.summary" || kind === "chat.messages" || kind === "chat.threads") {
    return Math.max(wildcard, topicSeqs.chats ?? 0);
  }
  const topics = VIEW_TOPICS[kind];
  if (!topics || topics.length === 0) return wildcard;
  let max = wildcard;
  for (const t of topics) {
    if (t === "bot") {
      for (const [k, v] of Object.entries(topicSeqs)) {
        if (k.startsWith("bot:") && v > max) max = v;
      }
    } else {
      const v = topicSeqs[t] ?? 0;
      if (v > max) max = v;
    }
  }
  return max;
}
