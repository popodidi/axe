import { describe, expect, it } from "vitest";
import {
  alertTitle,
  byOwnFirst,
  isGeneratedName,
  nodeTitle,
  shortVersion,
  botNodes,
  buildVersion,
  drifted,
  fleetAlerts,
  keyText,
  lastSeen,
  matchText,
  nodeList,
  nodePills,
  nodeStatus,
  ruleBot,
  ruleCheck,
  skewed,
  taskNode,
  taskWaitsFor,
  titleOf,
  linkOf,
  ruleNodes,
  entryText,
  type NodeView,
  type Rule,
} from "./nodes";
import type { RuntimeReport, RuntimesView } from "./runtimes";

const NOW = Date.parse("2026-12-16T12:00:00Z");
const node = (n: Partial<NodeView> & { name: string }): NodeView => ({ state: "active", connected: true, ...n });
const server = { version: "0.19.4 (abc)", protocol: 6, min_protocol: 5 };
const rt = (r: Partial<RuntimeReport> & { name: string; harness: string }): RuntimeReport => ({ state: "ok", ...r });

describe("nodes", () => {
  it("reads only a list of named nodes", () => {
    expect(nodeList(undefined)).toEqual([]);
    expect(nodeList({ error: "x" })).toEqual([]);
    expect(nodeList([{ name: "a", state: "active" }, null, { state: "x" }])).toEqual([{ name: "a", state: "active" }]);
  });

  it("says a node's state: removed, offline, draining, active", () => {
    expect(nodeStatus(node({ name: "a" }))).toEqual({ word: "Active", tone: "ok" });
    expect(nodeStatus(node({ name: "a", state: "draining" })).word).toBe("Draining");
    expect(nodeStatus(node({ name: "a", state: "draining", connected: false })).word).toBe("Offline");
    expect(nodeStatus(node({ name: "a", state: "removed", connected: false })).word).toBe("Removed");
  });

  it("finds protocol skew and build drift against the server", () => {
    const old = node({ name: "old", protocol: 4, build: { version: "0.18.0 (def)" } });
    expect(skewed(old, server)).toBe(true);
    expect(skewed(node({ name: "a", protocol: 5 }), server)).toBe(false);
    expect(skewed(node({ name: "a" }), server)).toBe(false);
    // Nodes have their own minimum, and a node may be held to another one.
    const own = { ...server, min_protocol: 0, min_node_protocol: 5 };
    expect(skewed(old, own)).toBe(true);
    expect(skewed({ ...old, min_protocol: 0 }, own)).toBe(false);
    expect(drifted(old, server)).toBe(true);
    expect(drifted(node({ name: "a", build: { version: "0.19.4 (xyz)" } }), server)).toBe(false);
    expect(buildVersion(node({ name: "a", build: "0.1.0" }))).toBe("0.1.0");
    expect(buildVersion(node({ name: "a", build: {} }))).toBe(null);
  });

  it("raises an alert for each offline or skewed node with its open runs", () => {
    const nodes = [
      node({ name: "cloud" }),
      node({ name: "old-box", connected: false, last_seen_at: "2026-12-16T10:00:00Z", protocol: 4, live_runs: 1 }),
      node({ name: "gone", state: "removed", connected: false }),
    ];
    expect(fleetAlerts(nodes, server, NOW)).toEqual([
      { node: "old-box", text: "disconnected 2h ago, protocol v4 < min v5 with 1 unresolved run" },
    ]);
    expect(alertTitle(nodes, server)).toBe("1 node offline with version skew");
    expect(alertTitle([node({ name: "x", connected: false }), node({ name: "y", connected: false })], server)).toBe(
      "2 nodes offline",
    );
    expect(fleetAlerts([node({ name: "new", connected: false })], server, NOW)[0].text).toBe("has not connected yet");
  });

  it("says when it was last seen and its key", () => {
    expect(lastSeen(node({ name: "a" }), NOW)).toBe("now");
    expect(lastSeen(node({ name: "a", connected: false, last_seen_at: "2026-12-16T11:59:55Z" }), NOW)).toBe("just now");
    expect(lastSeen(node({ name: "a", connected: false, last_seen_at: "2026-12-16T11:56:00Z" }), NOW)).toBe("4m ago");
    expect(lastSeen(node({ name: "a", connected: false }), NOW)).toBe("never");
    expect(keyText(node({ name: "a", pubkey: "3a9fQwErTyUiOp12d4" }))).toBe("ed25519:3a9fQw…12d4");
    expect(keyText(node({ name: "a", keys: 1 }))).toBe("legacy key (1 live)");
  });

  it("places tasks on their owner bot's node and makes pills only for two nodes or more", () => {
    const m = botNodes([
      { name: "cos", node: "node:cloud" },
      { name: "ci", node: "node:mac" },
      { name: "new", node: "node:default" },
      { name: "pair", node: "node:mac", allowed_nodes: ["node:mac", "node:vm"] },
    ]);
    expect([...m]).toEqual([
      ["cos", ["cloud"]],
      ["ci", ["mac"]],
      ["pair", ["mac", "vm"]],
    ]);
    expect(taskNode({ owner: "bot:ci" }, m)).toBe("mac");
    expect(taskNode({ owner: "human" }, m)).toBe(null);
    expect(taskNode({ owner: "bot:new" }, m)).toBe(null);
    // Several allowed nodes: auto until a run pins it or it asks for one.
    expect(taskNode({ owner: "bot:pair" }, m)).toBe(null);
    expect(taskNode({ owner: "bot:pair", requested_node: "node:vm" }, m)).toBe("vm");
    expect(taskNode({ owner: "bot:pair", requested_node: "node:vm", pinned_node: "node:mac" }, m)).toBe("mac");
    expect(nodePills(["cloud", "cloud", null])).toEqual([]);
    expect(nodePills(["mac", "cloud", "cloud", null])).toEqual([
      { value: "", label: "All", count: 4 },
      { value: "cloud", label: "cloud", count: 2 },
      { value: "mac", label: "mac", count: 1 },
    ]);
  });

  it("a pending task waits for its pinned node while that node is not live", () => {
    const fleet = [node({ name: "mac", connected: false }), node({ name: "vm" }), node({ name: "box", state: "draining" })];
    expect(taskWaitsFor({ state: "pending", status: "pending", pinned_node: "node:mac" }, fleet)).toBe("mac");
    expect(taskWaitsFor({ state: "pending", status: "pending", requested_node: "node:box" }, fleet)).toBe("box");
    expect(taskWaitsFor({ state: "pending", status: "pending", pinned_node: "node:vm" }, fleet)).toBe(null);
    expect(taskWaitsFor({ state: "in_progress", status: "in_progress", pinned_node: "node:mac" }, fleet)).toBe(null);
    expect(taskWaitsFor({ state: "pending", status: "pending" }, fleet)).toBe(null);
    expect(taskWaitsFor({ state: "pending", pinned_node: "node:mac" }, null)).toBe(null);
  });

  it("names nodes by title and reads their link state", () => {
    const uuid = "9bdededb-0000-4000-8000-000000000001";
    const fleet = [node({ name: uuid, host: "vm" }), node({ name: "mac", connected: false })];
    expect(titleOf(uuid, fleet)).toBe("vm");
    expect(titleOf("gone", fleet)).toBe("gone");
    expect(linkOf(uuid, fleet)).toBe("live");
    expect(linkOf("mac", fleet)).toBe("offline");
    expect(linkOf("gone", fleet)).toBe(null);
  });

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

describe("node titles and versions (task 3724)", () => {
  const id = "9bdededb-e942-4ba2-9821-1e0082f2832b";
  it("titles a node by its host only when its name is a generated id", () => {
    expect(isGeneratedName(id)).toBe(true);
    expect(isGeneratedName("hlab-vm")).toBe(false);
    expect(nodeTitle({ name: id, host: "build-box" })).toBe("build-box");
    expect(nodeTitle({ name: id, host: null })).toBe(id);
    expect(nodeTitle({ name: "gpu-1", host: "box" })).toBe("gpu-1");
  });
  it("shortens a version's commit to 7 characters, once", () => {
    expect(shortVersion("0.12.0 (476a351332e8)")).toBe("0.12.0 (476a351)");
    expect(shortVersion("0.12.0")).toBe("0.12.0");
    expect(shortVersion(null)).toBe(null);
  });
  it("puts the server's own node first, then by title", () => {
    const nodes = [{ name: "b" }, { name: id, host: "a-host" }, { name: "c" }];
    expect(byOwnFirst(nodes, "c").map((n) => n.name)).toEqual(["c", id, "b"]);
    expect(byOwnFirst(nodes, null).map((n) => n.name)).toEqual([id, "b", "c"]);
  });
});
