import { describe, expect, it } from "vitest";
import { nodeIdOf, taskNodeOf } from "@axe-os/client-core";
import { chosenNode, escalatesOn, placementFrom, waitingFor } from "./placement";

// The reply `GET /api/runtime-config` returns
// (crates/axe-server/src/server.rs `runtime_config_view`).
const reply = (plan: Record<string, unknown>, tuples: unknown[], chosen: string | null = null) => ({
  layers: [],
  config: {},
  node: "node:mac",
  plan,
  tuples,
  chosen,
});
const tuple = (node: string, runtime: string, status: string, extra: Record<string, unknown> = {}) => ({
  tuple: `${node.slice("node:".length)}/${runtime}`,
  node,
  runtime,
  entry: "claude-code",
  status,
  chosen: false,
  ...extra,
});

describe("placementFrom", () => {
  it("reads the tuples in order with their status, why and the chosen one", () => {
    const s = placementFrom(
      reply(
        { allowed: ["node:mac", "node:vm"], held: false, source: "rule:3 (bot=ops)", nodes: ["node:mac", "node:vm"] },
        [
          tuple("node:mac", "claude-1", "out", { why: "limited until 2026-01-01T00:00:00Z", session: true }),
          tuple("node:vm", "claude-1", "live", { chosen: true, mode: "pull", draining: false }),
        ],
        "vm/claude-1",
      ),
    );
    expect(s).toEqual({
      allowed: ["node:mac", "node:vm"],
      requested: null,
      pinned: null,
      held: false,
      source: "rule:3 (bot=ops)",
      tuples: [
        {
          tuple: "mac/claude-1",
          node: "node:mac",
          runtime: "claude-1",
          entry: "claude-code",
          status: "out",
          why: "limited until 2026-01-01T00:00:00Z",
          chosen: false,
          session: true,
          pull: false,
          draining: false,
        },
        {
          tuple: "vm/claude-1",
          node: "node:vm",
          runtime: "claude-1",
          entry: "claude-code",
          status: "live",
          why: null,
          chosen: true,
          session: false,
          pull: true,
          draining: false,
        },
      ],
      chosen: "vm/claude-1",
      unplaced: null,
    });
    expect(chosenNode(s)).toBe("node:vm");
  });

  it("is null without a tuple list and drops malformed tuples", () => {
    expect(placementFrom({ layers: [] })).toBeNull();
    expect(placementFrom(null)).toBeNull();
    const s = placementFrom(reply({}, [{ status: "live" }, { tuple: "a/x", node: "node:a", status: "weird" }]));
    expect(s?.tuples.map((t) => [t.tuple, t.status, t.runtime])).toEqual([["a/x", "offline", null]]);
    expect(s?.allowed).toEqual([]);
    expect(s?.held).toBe(false);
    expect(chosenNode(s)).toBeNull();
  });
});

describe("node ids", () => {
  it("strips the principal and refuses the placeholders", () => {
    expect(nodeIdOf("node:mac")).toBe("mac");
    expect(nodeIdOf("mac")).toBe("mac");
    expect(nodeIdOf("node:default")).toBeNull();
    expect(nodeIdOf("node:none")).toBeNull();
    expect(nodeIdOf(undefined)).toBeNull();
  });

  it("a task's node: pinned, else requested, else auto", () => {
    expect(taskNodeOf({ pinned_node: "node:mac", requested_node: "node:vm" })).toEqual({ node: "mac", how: "pinned" });
    expect(taskNodeOf({ requested_node: "node:vm" })).toEqual({ node: "vm", how: "requested" });
    expect(taskNodeOf({})).toEqual({ node: null, how: "auto" });
  });
});

describe("waitingFor", () => {
  it("names the pinned node while no tuple there sees it live", () => {
    expect(waitingFor(placementFrom(reply({ pinned: "node:mac", held: true }, [tuple("node:mac", "claude-1", "offline")])))).toBe("mac");
    expect(waitingFor(placementFrom(reply({ pinned: "node:mac", held: true }, [])))).toBe("mac");
    expect(waitingFor(placementFrom(reply({ requested: "node:vm" }, [tuple("node:vm", "claude-1", "live", { draining: true })])))).toBe("vm");
  });
  it("is null when the node is up (even full or out) or the work may spill over", () => {
    expect(waitingFor(placementFrom(reply({ pinned: "node:mac", held: true }, [tuple("node:mac", "claude-1", "live")])))).toBeNull();
    expect(waitingFor(placementFrom(reply({ pinned: "node:mac", held: true }, [tuple("node:mac", "claude-1", "out")])))).toBeNull();
    expect(waitingFor(placementFrom(reply({}, [tuple("node:mac", "claude-1", "offline"), tuple("node:vm", "claude-1", "live")])))).toBeNull();
    expect(waitingFor(null)).toBeNull();
  });
});

describe("escalatesOn", () => {
  const held = (unplaced: unknown) => placementFrom({ ...reply({ pinned: "node:mac", held: true }, []), unplaced });
  it("names the live node no entry fits, which the task does not wait for", () => {
    const s = held({ then: "escalate", node: "node:mac", fits: false, nodes: [{ node: "node:mac", state: "no_runtime" }] });
    expect(escalatesOn(s)).toBe("mac");
    expect(waitingFor(s)).toBeNull();
  });
  it("is null while it waits or resumes, and from servers that do not say", () => {
    const waits = held({ then: "wait", fits: false, nodes: [{ node: "node:mac", state: "offline" }] });
    expect([escalatesOn(waits), waitingFor(waits)]).toEqual([null, "mac"]);
    const resumes = held({ then: "resume", node: "node:mac", runtime: "claude-1" });
    expect([escalatesOn(resumes), waitingFor(resumes)]).toEqual([null, null]);
    expect(escalatesOn(held(undefined))).toBeNull();
    expect(escalatesOn(null)).toBeNull();
  });
});
