/**
 * Selection rules (`GET /api/rules`, crates/axe-core/src/rule.rs) as every
 * client's Routing view shows them: what a rule matches, what it picks, and
 * whether that can run on a node now.
 */
import { nodeTitle, type NodeView } from "./fleet-nodes";
import type { RuntimeReport, RuntimesView } from "./runtimes";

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
