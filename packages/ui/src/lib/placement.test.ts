import { describe, expect, it } from "vitest";
import { nodeIdOf, onTargetText, stage1From, taskNodeOf, waitingFor } from "./placement";

// The `stage1` object `GET /api/runtime-config` returns
// (crates/axe-server/src/server.rs `runtime_config_view`).
const reply = (stage1: Record<string, unknown>) => ({ layers: [], config: {}, node: "node:mac", stage1 });

describe("stage1From", () => {
  it("reads the candidates in order with their state, mode and health", () => {
    const s = stage1From(
      reply({
        allowed: ["node:mac", "node:vm"],
        rule: "rule:3 (bot=ops)",
        on: ["node:mac", "label:remote"],
        candidates: [
          { node: "node:mac", state: "offline", mode: "push", healthy: null },
          { node: "node:vm", state: "live", mode: "pull", healthy: true },
        ],
        held: false,
        chosen: "node:vm",
      }),
    );
    expect(s).toEqual({
      allowed: ["node:mac", "node:vm"],
      requested: null,
      pinned: null,
      rule: "rule:3 (bot=ops)",
      on: ["node:mac", "label:remote"],
      candidates: [
        { node: "node:mac", state: "offline", mode: "push", healthy: null },
        { node: "node:vm", state: "live", mode: "pull", healthy: true },
      ],
      held: false,
      chosen: "node:vm",
    });
  });

  it("is null without a stage1 (servers before v60) and drops malformed candidates", () => {
    expect(stage1From({ layers: [] })).toBeNull();
    expect(stage1From(null)).toBeNull();
    const s = stage1From(reply({ candidates: [{ state: "live" }, { node: "node:a", state: "weird" }], chosen: null }));
    expect(s?.candidates).toEqual([{ node: "node:a", state: "offline", mode: null, healthy: null }]);
    expect(s?.allowed).toEqual([]);
    expect(s?.held).toBe(false);
  });
});

describe("node ids and targets", () => {
  it("strips the principal and refuses the placeholders", () => {
    expect(nodeIdOf("node:mac")).toBe("mac");
    expect(nodeIdOf("mac")).toBe("mac");
    expect(nodeIdOf("node:default")).toBeNull();
    expect(nodeIdOf("node:none")).toBeNull();
    expect(nodeIdOf(undefined)).toBeNull();
    expect(["node:mac", "label:local=yes", "any"].map(onTargetText)).toEqual(["mac", "label:local=yes", "any"]);
  });

  it("a task's node: pinned, else requested, else auto", () => {
    expect(taskNodeOf({ pinned_node: "node:mac", requested_node: "node:vm" })).toEqual({ node: "mac", how: "pinned" });
    expect(taskNodeOf({ requested_node: "node:vm" })).toEqual({ node: "vm", how: "requested" });
    expect(taskNodeOf({})).toEqual({ node: null, how: "auto" });
  });
});

describe("waitingFor", () => {
  const cand = (node: string, state: string) => ({ node, state, mode: "push", healthy: true });
  it("names the pinned node while it is not live", () => {
    expect(waitingFor(stage1From(reply({ pinned: "node:mac", held: true, candidates: [cand("node:mac", "offline")] })))).toBe("mac");
    expect(waitingFor(stage1From(reply({ pinned: "node:mac", held: true, candidates: [] })))).toBe("mac");
    expect(waitingFor(stage1From(reply({ requested: "node:vm", candidates: [cand("node:vm", "draining")] })))).toBe("vm");
  });
  it("is null when the node is live or the work may spill over", () => {
    expect(waitingFor(stage1From(reply({ pinned: "node:mac", held: true, candidates: [cand("node:mac", "live")] })))).toBeNull();
    expect(waitingFor(stage1From(reply({ candidates: [cand("node:mac", "offline"), cand("node:vm", "live")] })))).toBeNull();
    expect(waitingFor(null)).toBeNull();
  });
});
