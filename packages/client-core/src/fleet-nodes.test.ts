import { describe, expect, it } from "vitest";
import {
  alertTitle,
  buildVersion,
  byOwnFirst,
  drainAsk,
  drifted,
  fleetAlerts,
  isGeneratedName,
  keyText,
  lastSeen,
  nodeStatus,
  nodeTitle,
  type NodeView,
  reconcileAsk,
  removeNodeAsk,
  rotateKeyNote,
  shortVersion,
  skewed,
  titleOf,
} from "./fleet-nodes";

const NOW = Date.parse("2026-12-16T12:00:00Z");
const node = (n: Partial<NodeView> & { name: string }): NodeView => ({ state: "active", connected: true, ...n });
const server = { version: "0.19.4 (abc)", protocol: 6, min_protocol: 5 };

describe("nodes", () => {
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

  it("names nodes by title", () => {
    const uuid = "9bdededb-0000-4000-8000-000000000001";
    const fleet = [node({ name: uuid, host: "vm" }), node({ name: "mac", connected: false })];
    expect(titleOf(uuid, fleet)).toBe("vm");
    expect(titleOf("gone", fleet)).toBe("gone");
  });

  it("asks before draining, reconciling and removing, and says what is refused", () => {
    expect(drainAsk("b")).toMatchObject({ title: "Drain b?", confirm: "Start drain" });
    expect(reconcileAsk("b", 2).description).toContain("its 2 open runs end");
    expect(reconcileAsk("b", 1).description).toContain("its 1 open run end");
    expect(removeNodeAsk("b", 0, 0, false)).toEqual({
      title: "Remove b?",
      description: "Revokes its keys, ends its link and closes its tunnels. Its history stays.",
      confirm: "Remove b",
    });
    expect(removeNodeAsk("b", 2, 1, true)).toMatchObject({
      description:
        "Revokes its keys, ends its link and closes its tunnels. Refused while 2 bots live on it and it holds 1 open run: move them first, or force.",
      confirm: "Force remove b",
    });
    expect(removeNodeAsk("b", 1, 0, false).description).toContain("Refused while 1 bot lives on it: move");
    expect(rotateKeyNote({ pubkey: "k" })).toContain("stays pinned");
    expect(rotateKeyNote({})).toContain("shown once");
  });
});

describe("node titles and versions", () => {
  const id = "9bdededb-e942-4ba2-9821-1e0082f2832b";
  it("titles a node by its host only when its name is a generated id", () => {
    expect(isGeneratedName(id)).toBe(true);
    expect(isGeneratedName("build-vm")).toBe(false);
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
