import type { Rule, RuleMatch, RuleUse } from "@axe-os/api-types";
import { describe, expect, it } from "vitest";
import { afterRemoval, because, editable, entryWords, explainFrom, matchWords, neverUsed, overtakes, ownChoice, ownRule, removeRuleAsk, uncovered, uncoveredText, usesWords, type Listed } from "./routing";

const u = (harness: string, more: Partial<RuleUse> = {}): RuleUse => ({ harness, ...more });
const rule = (id: number, match: RuleMatch, use: RuleUse[] = [u("claude-1")], more: Partial<Rule> = {}): Rule => ({ id, match, use, priority: 0, created_at: "", ...more });
const at = (name: string, harness: string, title: string, node = "desk", ready = true): Listed => ({ name, harness, title, node, ready });
const LISTED = [at("claude-1", "claude-code", "Claude 1"), at("codex-1", "codex", "Codex 1"), at("codex-1", "codex", "Codex 1", "lab", false)];
const words = (uses: readonly RuleUse[]) => usesWords(uses, LISTED, (n) => `the ${n}`);

describe("a rule in words", () => {
  it("says what it is for", () => {
    expect(matchWords({ label: "writing" })).toBe("Label writing");
    expect(matchWords({ owner: "bot:atlas", repo: "shop" })).toBe("Tasks of atlas, Repo shop");
    expect(matchWords({ workload: "prod-bug" })).toBe("Kind Production bug");
    expect(matchWords({ bot: "atlas", channel: "axe_chat" })).toBe("Bot atlas, On Axe chat");
    expect(matchWords({})).toBe("Everything else");
  });

  it("says what it picks: a runtime, any of a tool, with its model and node, or one no node has", () => {
    expect(words([u("claude-1"), u("codex", { model: "o9", effort: "high", node: "lab" })])).toBe("Claude 1, then any Codex (o9, high effort, on the lab)");
    expect(entryWords(u("pi-3"), LISTED, String)).toEqual({ text: "Pi 3", more: "", missing: true });
    // Nothing is known: nothing is called missing.
    expect(entryWords(u("pi-3"), [], String).missing).toBe(false);
    expect(entryWords(u("codex-1", { node: "office" }), LISTED, String).missing).toBe(true);
  });

  it("knows a bot's own rule, one that never decides, and what the form can make again", () => {
    const rules = [rule(9, { bot: "atlas", channel: "telegram" }), rule(5, { bot: "atlas" }), rule(4, { bot: "atlas" }), rule(3, { bot: "atlas", label: "x" }), rule(2, { label: "x" })];
    expect(ownRule(rules, "atlas")?.id).toBe(5);
    expect(rules.map((r) => neverUsed(r, rules) !== null)).toEqual([false, false, true, true, false]);
    expect(editable(rule(1, { label: "x" }), LISTED)).toBe(true);
    expect(editable(rule(1, {}), LISTED)).toBe(true);
    for (const odd of [rule(1, { label: "x", repo: "y" }), rule(1, { bot: "atlas" }), rule(1, { channel: "telegram" }), rule(1, {}, [u("claude-code")]), rule(1, {}, [u("claude-1", { model: "opus" })]), rule(1, {}, [u("claude-1", { node: "desk" })]), rule(1, { label: "x" }, [u("claude-1")], { owner: "bot:atlas" })])
      expect(editable(odd, LISTED)).toBe(false);
  });

  it("knows what a bot runs on itself beside a rule for one channel", () => {
    const bot = { name: "atlas", agent: "pi-1", backup: null };
    const phone = rule(9, { bot: "atlas", channel: "telegram" }, [u("pi-1")]);
    expect(ownChoice(bot, undefined)).toBe(bot);
    expect(ownChoice(bot, [rule(5, { bot: "atlas" })])).toBe(bot);
    expect(ownChoice(bot, [phone, rule(5, { bot: "atlas" }, [u("codex-1"), u("codex"), u("claude-1")])])).toEqual({ name: "atlas", agent: "codex-1", backup: "claude-1" });
    expect(ownChoice(bot, [phone])).toEqual({ name: "atlas", agent: "claude-code", backup: null });
  });

  it("names the rules a new one goes before", () => {
    const rules = [rule(8, { repo: "shop" }), rule(7, { label: "a" }), rule(6, { owner: "bot:atlas" }), rule(5, { label: "b" }, undefined, { priority: 2 }), rule(4, { label: "a", repo: "shop" }), rule(3, {}), rule(2, { bot: "atlas" })];
    expect(overtakes({ label: "c" }, 0, rules).map((r) => r.id)).toEqual([8, 7, 6]);
    // A task has one owner: two rules for different ones never meet.
    expect(overtakes({ owner: "bot:cos" }, 0, rules).map((r) => r.id)).toEqual([8, 7]);
    expect(overtakes({ label: "a" }, 0, rules, 7).map((r) => r.id)).toEqual([8]);
    expect(overtakes({}, 0, rules)).toEqual([]);
  });
});

describe("work left without a runtime", () => {
  it("is told by bot, with what happens to it", () => {
    const bots = [
      { name: "atlas", nodes: ["desk"] },
      { name: "scout", nodes: ["lab"] },
    ];
    expect(uncovered([u("claude-1")], bots, LISTED)).toEqual({ none: ["scout"], later: [] });
    expect(uncovered([u("codex")], bots, LISTED)).toEqual({ none: [], later: ["scout"] });
    expect(uncovered([u("claude"), u("codex-1")], [{ name: "cos", nodes: [] }], LISTED)).toEqual({ none: [], later: [] });
    expect(uncoveredText({ none: ["scout"], later: [] })).toEqual(["None of these is on the nodes of scout. Such a task of that bot would stop and come to you."]);
    expect(uncoveredText({ none: [], later: ["a", "b"] })[0]).toContain("on the nodes of a and b. Such a task would wait");
    expect(uncoveredText({ none: [], later: [] })).toEqual([]);
  });
});

describe("removing one", () => {
  const rules = [rule(7, { label: "writing" }), rule(6, { label: "writing" }, [u("codex-1")]), rule(5, { bot: "atlas" }), rule(4, { channel: "background" }), rule(3, {}, [u("codex-1"), u("claude-1")])];
  it("says what takes over, and that running work goes on", () => {
    const first = removeRuleAsk(rules[0]!, rules, words);
    expect(first).toMatchObject({ title: "Remove the rule for tasks with label writing?", confirm: "Remove rule" });
    expect(first.description).toBe("Claude 1 no longer does it. The same rule below it takes over: Codex 1. What runs now goes on, and a started task keeps the runtime it began on.");
    expect(removeRuleAsk(rules[1]!, rules, words).description).toContain("It decides nothing now");
    const only = rules.filter((r) => r.id !== 6);
    expect(removeRuleAsk(only[0]!, only, words).description).toContain("or everything else: Codex 1, then Claude 1.");
    expect(removeRuleAsk(rules[2]!, rules, words).description).toContain("atlas then has no runtime and no backup of its own, and runs on any Claude");
    expect(removeRuleAsk(rules[3]!, rules, words).description).toContain("Every bot on background work then follows its own choice again.");
    expect(removeRuleAsk(rules[4]!, rules, words).description).toContain("starts on any Claude, and after that on what its bot runs on");
  });

  it("knows the list that decides then", () => {
    expect(afterRemoval(rules[0]!, rules)).toEqual([u("codex-1")]);
    expect(afterRemoval(rules[1]!, rules)).toBeNull();
    expect(afterRemoval(rules[2]!, rules)).toEqual([u("claude-code")]);
    expect(afterRemoval(rules[4]!, rules)).toBeNull();
  });
});

describe("the server's explanation", () => {
  const layers = (l: object, more: object = {}) => because(explainFrom({ layers: l, ...more })!);
  it("is put in words", () => {
    expect(layers({ rule: { id: 3, match: { label: "writing" }, use: [] } })).toBe("Decided by the rule for tasks with label writing.");
    expect(layers({ rule: { id: 3, match: { bot: "atlas" }, use: [] } })).toBe("Decided by atlas's own choice.");
    expect(layers({ rule: { id: 3, match: { bot: "atlas", channel: "telegram" }, use: [] } })).toBe("Decided by the rule for atlas on Telegram.");
    expect(layers({ rule: { id: 3, match: {}, use: [] } })).toBe("Decided by the rule for every task that no other rule fits.");
    expect(layers({ rule: { id: 3, match: { repo: "shop" }, use: [] }, uses: { source: "task", uses: [] } })).toBe("Decided by a choice made on the task itself, then the rule for tasks with repo shop.");
    expect(layers({ owner_uses: [u("codex-1")] })).toBe("No rule fits, so it starts on any Claude, then what its bot runs on.");
    expect(layers({ task_agent: "codex-1" })).toContain("tied to Codex 1");
  });

  it("is nothing where the server does not say", () => {
    expect(explainFrom(null)).toBeNull();
    expect(explainFrom({ layers: [] })).toBeNull();
    expect(explainFrom({ layers: {}, channel_rules: ["telegram"] })?.channels).toBe(true);
  });
});
