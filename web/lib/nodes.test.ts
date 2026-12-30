import { describe, expect, it } from "vitest";
import { type NodeView } from "@axe-os/client-core/fleet-nodes";
import { botNodeId, botNodes, linkOf, nodeList, nodePills, taskNode, taskWaitsFor } from "./nodes";

const node = (n: Partial<NodeView> & { name: string }): NodeView => ({ state: "active", connected: true, ...n });

describe("nodes", () => {
  it("reads only a list of named nodes", () => {
    expect(nodeList(undefined)).toEqual([]);
    expect(nodeList({ error: "x" })).toEqual([]);
    expect(nodeList([{ name: "a", state: "active" }, null, { state: "x" }])).toEqual([{ name: "a", state: "active" }]);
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

  it("reads a node's link state", () => {
    const fleet = [node({ name: "vm" }), node({ name: "mac", connected: false })];
    expect(linkOf("vm", fleet)).toBe("live");
    expect(linkOf("mac", fleet)).toBe("offline");
    expect(linkOf("gone", fleet)).toBe(null);
  });

  it("reads a bot's node id", () => {
    expect(botNodeId("node:b")).toBe("b");
    expect(botNodeId("node:default")).toBeNull();
    expect(botNodeId("node:none")).toBeNull();
    expect(botNodeId(undefined)).toBeNull();
  });
});
