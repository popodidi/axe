import { describe, expect, it } from "vitest";
import { type NodeView, titleOf } from "./fleet-nodes";
import { entryText, matchText, type Rule, ruleBot, ruleCheck, ruleNodes } from "./rules";
import { type RuntimeReport, type RuntimesView } from "./runtimes";

const node = (n: Partial<NodeView> & { name: string }): NodeView => ({ state: "active", connected: true, ...n });
const rt = (r: Partial<RuntimeReport> & { name: string; harness: string }): RuntimeReport => ({ state: "ok", ...r });

describe("selection rules", () => {
  it("shows a rule's tuple entries by node title", () => {
    const uuid = "9bdededb-0000-4000-8000-000000000001";
    const title = (id: string) => titleOf(id, [node({ name: uuid, host: "vm" })]);
    const r: Rule = {
      id: 7,
      match: { bot: "ops" },
      use: [{ node: uuid, harness: "claude-1" }, { node: "mac", harness: "codex", model: "gpt-5" }, { harness: "claude-code" }, { node: uuid, harness: "codex-1" }],
      priority: 0,
    };
    expect(r.use.map((u) => entryText(u, title))).toEqual(["vm/claude-1", "mac/codex:gpt-5", "claude-code", "vm/codex-1"]);
    expect(ruleNodes(r)).toEqual([uuid, "mac"]);
    expect(ruleNodes({ ...r, use: [{ harness: "codex" }] })).toEqual([]);
  });

  it("checks a tuple entry only on its own node", () => {
    const r: Rule = { id: 2, match: {}, use: [{ node: "vm", harness: "claude-1" }], priority: 0 };
    const ok: RuntimesView = { runtimes: [rt({ name: "claude-1", harness: "claude-code" })] };
    expect(ruleCheck(r, node({ name: "vm" }), ok)).toEqual({ tone: "ok", text: "Ready on vm" });
    expect(ruleCheck(r, node({ name: "mac" }), ok).tone).toBe("bad");
  });

  it("checks a rule on the node its bot lives on", () => {
    const r: Rule = { id: 1, match: { bot: "cos", workload: "review" }, use: [{ harness: "claude-code", model: "opus", effort: "high" }], priority: 10 };
    expect(matchText(r)).toBe("bot=cos workload=review");
    expect(matchText({ ...r, match: {} })).toBe("* (default)");
    expect(entryText(r.use[0])).toBe("claude-code:opus:high");
    expect(entryText({ harness: "codex" })).toBe("codex");
    expect(entryText({ harness: "codex", effort: "low" })).toBe("codex::low");
    expect(ruleBot(r)).toBe("cos");
    expect(ruleBot({ ...r, match: { owner: "bot:ci" } })).toBe("ci");
    expect(ruleBot({ ...r, match: { label: "x" } })).toBe(null);
    const ok: RuntimesView = { runtimes: [rt({ name: "claude-1", harness: "claude-code" })] };
    const login: RuntimesView = { runtimes: [rt({ name: "claude-1", harness: "claude-code", state: "needs_login" })] };
    const cloud = node({ name: "cloud" });
    expect(ruleCheck(r, cloud, ok)).toEqual({ tone: "ok", text: "Ready on cloud" });
    expect(ruleCheck(r, cloud, login)).toEqual({ tone: "warn", text: "claude-1 needs login on cloud" });
    expect(ruleCheck(r, cloud, { runtimes: [] })).toEqual({ tone: "bad", text: "No claude-code on cloud" });
    expect(ruleCheck(r, node({ name: "vm", state: "draining" }), ok).text).toBe("vm draining");
    expect(ruleCheck(r, node({ name: "old", connected: false }), ok).text).toBe("old offline");
    expect(ruleCheck(r, null, ok).text).toBe("Checked per node");
    expect(ruleCheck(r, undefined, ok).text).toBe("Bot has no node");
  });
});
