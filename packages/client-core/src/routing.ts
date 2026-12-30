/**
 * Selection rules in plain words, for the views that change them: what a rule
 * is for, what it picks, who it would leave without a runtime, and what
 * removing one does. Which rule a bot or a task gets is the server's to say
 * (`GET /api/runtime-config`, `explainFrom`); nothing here decides it.
 */
import type { Rule, RuleMatch, RuleUse } from "@axe-os/api-types";
import type { Ask } from "./ask";
import { display } from "./runtimes";

export type MatchKey = keyof RuleMatch;
/** The channels a bot run can be on (`rule::CHANNELS`). */
export const CHANNELS = [
  ["axe_chat", "Axe chat"],
  ["telegram", "Telegram"],
  ["background", "Background"],
] as const;
export type RuleChannel = (typeof CHANNELS)[number][0];
const channel = (id: string) => CHANNELS.find(([c]) => c === id)?.[1] ?? id;
/** The kinds of work a task can be (`db::WORKLOADS`). */
export const WORKLOADS = [
  ["feature", "Feature"],
  ["prod-bug", "Production bug"],
  ["ops", "Operations"],
  ["infra", "Infrastructure"],
] as const;
const workload = (id: string) => WORKLOADS.find(([w]) => w === id)?.[1] ?? id;

const bare = (owner: string) => owner.replace(/^bot:/, "");
/** Each condition of a match, in words: `Label` + `writing`. */
const WORDS: readonly [MatchKey, string, ((v: string) => string)?][] = [
  ["bot", "Bot"],
  ["owner", "Tasks of", bare],
  ["label", "Label"],
  ["repo", "Repo"],
  ["goal", "Goal"],
  ["workload", "Kind", workload],
  ["channel", "On", channel],
];
const valueOf = (m: RuleMatch, key: string) => {
  const v = (m as Record<string, unknown>)[key];
  return typeof v === "string" ? v : v ? JSON.stringify(v) : "";
};
const allKeys = (m: RuleMatch) => Object.keys(m).filter((k) => valueOf(m, k));
/** Conditions of a newer server that this app has no word for: shown as they are, never dropped. */
const unknownKeys = (m: RuleMatch) => allKeys(m).filter((k) => !WORDS.some(([w]) => w === k));
/** What a rule is for, a word and a value per condition; empty: everything else. */
export const conditions = (m: RuleMatch): { key: string; word: string; value: string }[] => [
  ...WORDS.flatMap(([key, word, say]) => (m[key] ? [{ key, word, value: say ? say(m[key]) : m[key] }] : [])),
  ...unknownKeys(m).map((key) => ({ key, word: key, value: valueOf(m, key) })),
];
/** The same as one text: `Label writing, Repo shop`. */
export const matchWords = (m: RuleMatch): string =>
  conditions(m)
    .map((c) => `${c.word} ${c.value}`)
    .join(", ") || "Everything else";

/** A rule for bots' own runs; every other one is for tasks. */
export const forBots = (m: RuleMatch) => m.bot !== undefined || m.channel !== undefined;
const keysOf = (m: RuleMatch) => allKeys(m) as MatchKey[];
export const sameMatch = (a: RuleMatch, b: RuleMatch) => [...allKeys(a), ...allKeys(b)].every((k) => valueOf(a, k) === valueOf(b, k));

/** A bot's own rule, the one its runtime and backup are kept in (`rule::bot_rule`); `rules` as the server lists them. */
export const ownRule = (rules: readonly Rule[], bot: string) => rules.find((r) => sameMatch(r.match, { bot }));

/** Why a rule in the server's order never decides; null: it can. A bot's runs have a name, repos and a channel, and nothing else to match. */
export function neverUsed(rule: Rule, rules: readonly Rule[]): string | null {
  const first = rules.find((r) => sameMatch(r.match, rule.match));
  if (first && first.id !== rule.id) return "Not used: the same rule above it comes first";
  const no = rule.match.bot !== undefined ? conditions(rule.match).filter((c) => ["label", "goal", "workload", "owner"].includes(c.key)) : [];
  return no.length > 0 ? `Never used: a bot's own runs have no ${no[0]!.key === "workload" ? "kind" : no[0]!.key}` : null;
}

// ---- what a rule picks -------------------------------------------------------

/** What is known of a runtime where rules are shown. */
export type Listed = { name: string; harness: string; title: string; node: string; ready: boolean; /** Claude Code on another provider's key only. */ foreign?: boolean };

/**
 * Whether an entry stands for `r`: its name, its harness, or the harness's
 * short name (`claude`). "Any Claude" is no Claude Code that has only another
 * provider's key (`rule::Use::fits_runtime`).
 */
export const names = (u: Pick<RuleUse, "node" | "harness" | "model">, r: Pick<Listed, "name" | "harness" | "node" | "foreign">) =>
  (!u.node || !r.node || u.node === r.node) && (u.harness === r.name || ((u.harness === r.harness || r.harness.startsWith(`${u.harness}-`)) && !(r.foreign && !u.model)));

const HARNESSES: Record<string, string> = { "claude-code": "Claude", codex: "Codex", antigravity: "Antigravity", opencode: "OpenCode", pi: "Pi" };
export type UseWords = { text: string; /** Its model, effort and node. */ more: string; /** No node has it. */ missing: boolean };

/** An entry in words: `Claude 1`, `any Claude` with `opus, high effort`, `on office`. `node`: a node's title. */
export function entryWords(u: RuleUse, listed: readonly Listed[], node: (id: string) => string): UseWords {
  const mine = listed.filter((r) => names(u, r));
  const named = mine.filter((r) => r.name === u.harness);
  const any = HARNESSES[u.harness];
  const titles = [...new Set(named.map((r) => r.title))];
  const text = any ? `any ${any}` : titles.length === 1 ? titles[0]! : display(u.harness);
  const more = [...(u.model ? [u.model] : []), ...(u.effort ? [`${u.effort} effort`] : []), ...(u.node ? [`on ${node(u.node)}`] : [])].join(", ");
  return { text, more, missing: listed.length > 0 && mine.length === 0 };
}
/** A whole list as one text: `Claude 1, then any Codex (high effort)`. */
export const usesWords = (uses: readonly RuleUse[], listed: readonly Listed[], node: (id: string) => string) =>
  uses
    .map((u) => entryWords(u, listed, node))
    .map((w) => (w.more ? `${w.text} (${w.more})` : w.text))
    .join(", then ");

/**
 * What a bot runs on by its own rule. An older server names the first runtime
 * of the most exact rule for the bot instead, which with a rule for one
 * channel is that one's. Without rules at hand, or none for it: as the server says.
 */
export function ownChoice<B extends { name: string; agent: string; backup?: string | null }>(b: B, rules: readonly Rule[] | undefined): B & { served?: Served } {
  if (!rules?.some((r) => r.match.bot === b.name && !sameMatch(r.match, { bot: b.name }))) return b;
  const uses = ownRule(rules, b.name)?.use ?? [NO_RULE];
  const agent = uses[0]?.harness ?? NO_RULE.harness;
  const backup = uses.find((u) => !HARNESSES[u.harness] && u.harness !== agent)?.harness ?? null;
  const served = { agent: b.agent, backup: b.backup ?? null };
  return { ...b, agent, backup, ...(served.agent === agent && served.backup === backup ? {} : { served }) };
}

/** What the server's record of a bot names, where that is not the bot's own choice. */
export type Served = { agent: string; backup: string | null };
/**
 * Whether an older server would take `value` as a bot's runtime or backup and
 * change nothing, or refuse it: it compares with its record, not with the
 * bot's own rule. `backup`: the bot's own; "": none.
 */
export function heldBack(served: Served | undefined, part: "runtime" | "backup", value: string, backup: string | null): boolean {
  if (!served) return false;
  if (part === "runtime") return value === served.agent;
  return value === "" ? served.backup !== backup : value === served.agent || value === served.backup;
}

/** What work without any rule starts with (`harness::DEFAULT_HARNESS`). */
export const NO_RULE: RuleUse = { harness: "claude-code" };

/**
 * What the form can make again as it is: one condition or none, and runtimes
 * by name, without a model, an effort or a node. A bot's own rule is changed
 * on the bot's page, and one a bot made stays its own.
 */
export function editable(rule: Rule, listed: readonly Listed[]): boolean {
  const keys = keysOf(rule.match);
  const known = unknownKeys(rule.match).length === 0 && rule.use.every((u) => Object.entries(u).every(([k, v]) => k === "harness" || v === null || v === undefined || v === ""));
  return known && !rule.owner && !forBots(rule.match) && keys.length < 2 && rule.use.every((u) => !u.node && !u.model && !u.effort && listed.some((r) => r.name === u.harness));
}

/** Conditions a task has only one of: two rules on different ones never meet. */
const ONE: readonly MatchKey[] = ["owner", "goal", "workload"];
/**
 * The rules a new one for `match` goes before though work can fit both: of
 * equally exact ones the newest decides. `from`: the one it takes the place
 * of, which was behind some of them.
 */
export function overtakes(match: RuleMatch, priority: number, rules: readonly Rule[], from?: number): Rule[] {
  const keys = keysOf(match);
  return rules.filter(
    (r) =>
      keys.length > 0 &&
      !forBots(r.match) &&
      keysOf(r.match).length === keys.length &&
      r.priority === priority &&
      (from === undefined || r.id > from) &&
      !sameMatch(r.match, match) &&
      !keys.some((k) => ONE.includes(k) && r.match[k] && r.match[k] !== match[k]),
  );
}

// ---- who it leaves without ---------------------------------------------------

export type Worker = { name: string; /** The nodes it may work on; empty: any. */ nodes: readonly string[] };
/** The bots whose tasks a list leaves without a runtime: `none` have none of it on their nodes, `later` have only ones that are not ready. */
export function uncovered(uses: readonly RuleUse[], bots: readonly Worker[], listed: readonly Listed[]): { none: string[]; later: string[] } {
  const none: string[] = [];
  const later: string[] = [];
  for (const b of bots) {
    const on = listed.filter((r) => (b.nodes.length === 0 || r.node === "" || b.nodes.includes(r.node)) && uses.some((u) => names(u, r)));
    if (on.length === 0) none.push(b.name);
    else if (!on.some((r) => r.ready)) later.push(b.name);
  }
  return { none, later };
}

const listedNames = (all: readonly string[], max = 4) => {
  const shown = all.length > max ? [...all.slice(0, max), `${all.length - max} more`] : all;
  return shown.length < 2 ? (shown[0] ?? "") : `${shown.slice(0, -1).join(", ")} and ${shown[shown.length - 1]}`;
};
/** `uncovered` as warnings; `runs`: for one bot's own runs, not for tasks. The node hands a task it has no runtime for to the owner; one that is only out makes it wait. */
export function uncoveredText(u: { none: string[]; later: string[] }, runs = false): string[] {
  if (runs)
    return [
      ...(u.none.length > 0 ? [`None of these is on the nodes of ${listedNames(u.none)}. Its runs would wait until one is.`] : []),
      ...(u.later.length > 0 ? [`None of these is ready now on the nodes of ${listedNames(u.later)}. Its runs would wait until one is.`] : []),
    ];
  return [
    ...(u.none.length > 0 ? [`None of these is on the nodes of ${listedNames(u.none)}. Such a task of ${u.none.length === 1 ? "that bot" : "those bots"} would stop and come to you.`] : []),
    ...(u.later.length > 0 ? [`None of these is ready now on the nodes of ${listedNames(u.later)}. Such a task would wait until one is.`] : []),
  ];
}

// ---- removing one ------------------------------------------------------------

/** What work a rule decides, for a sentence: `tasks with label writing`. */
function whose(m: RuleMatch): string {
  const on = m.channel ? ` on ${m.channel === "background" ? "background work" : channel(m.channel)}` : "";
  const rest = [...(m.label ? [`label ${m.label}`] : []), ...(m.repo ? [`repo ${m.repo}`] : []), ...(m.goal ? [`goal ${m.goal}`] : []), ...(m.workload ? [`kind ${workload(m.workload)}`] : []), ...unknownKeys(m).map((k) => `${k} ${valueOf(m, k)}`)];
  const more = rest.length > 0 ? ` with ${listedNames(rest)}` : "";
  if (m.bot !== undefined) return `${m.bot}${on}${more}`;
  if (m.channel !== undefined) return `every bot${on}${more}`;
  return m.owner ? `${bare(m.owner)}'s tasks${more}` : more ? `tasks${more}` : "every task that no other rule fits";
}

/** What decides a bot's runs on a channel once their rule is gone; null: no rule; undefined: that depends on more than the two. */
function nextForRuns(m: RuleMatch, rest: readonly Rule[]): Rule | null | undefined {
  if (!m.bot || !sameMatch(m, { bot: m.bot, channel: m.channel })) return undefined;
  const fits = rest.filter((r) => forBots(r.match) && (!r.match.bot || r.match.bot === m.bot) && (!r.match.channel || r.match.channel === m.channel) && !neverUsed(r, rest));
  const next = fits[0];
  if (!next) return null;
  return keysOf(next.match).every((k) => k === "bot" || k === "channel") ? next : undefined;
}

/**
 * What removing `rule` does; `rules` in the server's order, `uses` puts a
 * list in words. Nothing that runs stops: a run keeps its runtime, and a
 * started task goes on with the one it began on.
 */
export function removeRuleAsk(rule: Rule, rules: readonly Rule[], uses: (all: readonly RuleUse[]) => string): Ask {
  const m = rule.match;
  const rest = rules.filter((r) => r.id !== rule.id);
  const next = rest.find((r) => sameMatch(r.match, m));
  const who = whose(m);
  const last = rest.find((r) => keysOf(r.match).length === 0);
  const unruled = `${uses([NO_RULE])}`;
  let then: string;
  if (neverUsed(rule, rules)) then = "It decides nothing now, so nothing changes.";
  else if (next) then = `The same rule below it takes over: ${uses(next.use)}.`;
  else if (sameMatch(m, { bot: m.bot }) && m.bot) then = `${m.bot} then has no runtime and no backup of its own, and runs on ${unruled} unless another rule for bots fits. On another runtime its session starts fresh.${last ? "" : " Its tasks that no rule fits have nothing after that either."}`;
  else if (forBots(m)) {
    const after = nextForRuns(m, rest);
    if (after === undefined) then = m.bot ? `${who} then follows the next rule that fits it, or its own choice.` : "Each bot there then follows the next rule that fits it, or its own choice.";
    else if (after === null) then = `No other rule fits it, so ${who} then runs on ${unruled}.`;
    else if (sameMatch(after.match, { bot: m.bot })) then = `${who} then follows its own choice again: ${uses(after.use)}.`;
    else then = `${who} then follows the rule for ${whose(after.match)}: ${uses(after.use)}.`;
  }
  else if (keysOf(m).length === 0) then = `Work that no rule fits then starts on ${unruled}, and after that on what its bot runs on.`;
  else then = `New ${who.replace(/^every task/, "tasks")} then follow the next rule that fits, or everything else: ${last ? uses(last.use) : `${unruled}, then what the task's bot runs on`}.`;
  return {
    title: `Remove the rule for ${who}?`,
    description: `${uses(rule.use)} no longer ${rule.use.length === 1 ? "does" : "do"} it. ${then} What runs now goes on, and a started task keeps the runtime it began on.`,
    confirm: "Remove rule",
  };
}

/** The list that decides instead once `rule` is gone, where one does; null: it differs by bot. */
export function afterRemoval(rule: Rule, rules: readonly Rule[]): RuleUse[] | null {
  if (neverUsed(rule, rules)) return null;
  const rest = rules.filter((r) => r.id !== rule.id);
  const next = rest.find((r) => sameMatch(r.match, rule.match));
  if (next) return next.use;
  if (rule.match.bot && sameMatch(rule.match, { bot: rule.match.bot })) return [NO_RULE];
  if (forBots(rule.match)) {
    const after = nextForRuns(rule.match, rest);
    return after === null ? [NO_RULE] : (after?.use ?? null);
  }
  // Without a rule for everything else, what its bot runs on goes last.
  return (rest.find((r) => keysOf(r.match).length === 0)?.use ?? null);
}

// ---- the server's explanation ------------------------------------------------

export type Explained = {
  /** The rule that decides; null: none fits. */
  rule: Pick<Rule, "id" | "match" | "use"> | null;
  /** A list of its own that goes first (`task`, `routine 4`, `wake 55`). */
  first: string | null;
  /** The runtime a task is tied to. */
  pin: string | null;
  /** What its bot runs on goes last. */
  bot: boolean;
  /** There are rules for only one channel that fit this bot. */
  channels: boolean;
  /** No node may take it: its owner allows none. */
  barred: boolean;
};
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

/** Why a `GET /api/runtime-config` answer is what it is; null: the server did not say. */
export function explainFrom(reply: unknown): Explained | null {
  const r = obj(reply);
  if (!r.layers || Array.isArray(r.layers)) return null;
  const l = obj(r.layers);
  const rule = obj(l.rule);
  const uses = obj(l.uses);
  const nodes = obj(r.unplaced).nodes;
  return {
    rule: typeof rule.id === "number" ? { id: rule.id, match: obj(rule.match) as RuleMatch, use: Array.isArray(rule.use) ? (rule.use as RuleUse[]) : [] } : null,
    first: typeof uses.source === "string" ? uses.source : null,
    pin: typeof l.task_agent === "string" ? l.task_agent : null,
    bot: Array.isArray(l.owner_uses) && l.owner_uses.length > 0,
    channels: Array.isArray(r.channel_rules) && r.channel_rules.length > 0,
    barred: Array.isArray(nodes) && obj(nodes[0]).state === "not_allowed",
  };
}

/** Where a list of its own comes from, in words. */
const FIRST: readonly [RegExp, string][] = [
  [/^task/, "a choice made on the task itself"],
  [/^routine/, "its routine's own choice"],
  [/^schedule/, "its schedule's own choice"],
  [/^wake/, "a choice made for its next run"],
];
/** Why it runs there, as a sentence. */
export function because(e: Explained): string {
  const rule = e.rule ? `the rule for ${whose(e.rule.match)}` : null;
  if (e.pin) return `It is tied to ${display(e.pin)}, which goes first.`;
  if (e.first) return `Decided by ${FIRST.find(([re]) => re.test(e.first!))?.[1] ?? e.first}${rule ? `, then ${rule}` : ""}.`;
  if (e.rule?.match.bot && keysOf(e.rule.match).length === 1) return `Decided by ${e.rule.match.bot}'s own choice.`;
  return rule ? `Decided by ${rule}.` : `No rule fits, so it starts on ${entryWords(NO_RULE, [], (n) => n).text}${e.bot ? ", then what its bot runs on" : ""}.`;
}
