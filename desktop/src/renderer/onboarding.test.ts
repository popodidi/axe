/**
 * Onboarding copy and State (d) helpers: Settings' daemon status without a
 * command (the source scan is main/cli-free-copy.test.ts), the defensive
 * read of `GET /api/bots`, the bots without a chat, and their ⌘K entries.
 */
import { describe, expect, it } from "vitest";
import { botNameProblem, botsFrom, unchatted } from "../shared/api-types";
import { CLI_TEXT } from "../test/cli-text";
import { botOf, chatOf } from "../test/mock-api";
import { cmdkItems } from "./components/cmdk";
import { createProblem, setupNode } from "./components/onboarding";
import { partText } from "./components/settings-dialog";

describe("CLI-free copy", () => {
  it("names daemons Desktop does not run without a command", () => {
    for (const part of ["server", "node"] as const) expect(partText("unmanaged", part)).not.toMatch(CLI_TEXT);
    expect(partText("unmanaged", "server")).toBe("Not running on this Mac");
    expect(partText("unmanaged", "node")).toBe("Not managed by Desktop");
  });
});

describe("bots (State d)", () => {
  it("reads GET /api/bots defensively", () => {
    expect(botsFrom(null)).toEqual([]);
    expect(botsFrom({ bots: [] })).toEqual([]);
    expect(
      botsFrom([{ name: "cos", agent: "claude-1", state: "active", archived: false, live_run: 7, notes: "x" }, { agent: "no-name" }, "cos", { name: "old", archived: true }]),
    ).toEqual([
      { name: "cos", agent: "claude-1", state: "active", archived: false, live_run: 7 },
      { name: "old", agent: "", state: "", archived: true, live_run: null },
    ]);
  });

  it("lists unarchived bots the owner has no chat with", () => {
    const bots = [botOf("cos"), botOf("ops"), botOf("old", { archived: true }), botOf("tn")];
    const chats = [
      chatOf(1, ["owner", "bot:cos"]),
      chatOf(2, ["bot:ops", "bot:tn"]), // bot-to-bot: not the owner's
      chatOf(3, ["owner", "bot:tn"], { archived_at: "2026-12-15T10:00:00Z" }),
    ];
    expect(unchatted(bots, chats).map((b) => b.name)).toEqual(["ops", "tn"]);
    expect(unchatted(bots, []).map((b) => b.name)).toEqual(["cos", "ops", "tn"]);
  });

  it("puts bots without a chat in ⌘K after the writable chats, read-only ones last, each rank in the server's order", () => {
    const chats = [chatOf(2, ["bot:cos", "bot:ops"]), chatOf(1, ["owner", "bot:cos"])];
    const items = cmdkItems(chats, "owner", [botOf("ops")]);
    expect(items.map((i) => [i.label, i.hint, i.bot])).toEqual([
      ["cos", "Bot", null],
      ["ops", "Start a chat", "ops"],
      ["cos ↔ ops", "Read-only", null],
    ]);
  });
});

describe("setupNode", () => {
  const nodes = (...names: string[]) => names.map((name) => ({ name }));
  it("prefers a node other than this Mac's, in the server's order", () => {
    expect(setupNode(nodes("a-mac", "cloud"), "a-mac")).toBe("cloud");
    expect(setupNode(nodes("cloud", "z-mac"), "z-mac")).toBe("cloud");
    expect(setupNode(nodes("a-mac"), "a-mac")).toBe("a-mac");
    expect(setupNode(nodes("one", "two"), undefined)).toBe("one");
    expect(setupNode([], "a-mac")).toBeUndefined();
  });
});

describe("Step 2: the first bot", () => {
  it("checks a bot name as the server does (bot::check_name)", () => {
    for (const ok of ["cos", "ops-2", "a", "x".repeat(40), "9lives"]) expect(botNameProblem(ok), ok).toBeNull();
    for (const bad of ["", "Cos", "-x", "a_b", "a b", "x".repeat(41), "bot:cos"]) expect(botNameProblem(bad), bad).not.toBeNull();
  });

  it("words a refused create calmly, without the server's command hints", () => {
    expect(createProblem(409, "bot cos already exists")).toEqual({ kind: "taken" });
    // Today's servers answer a taken name with 400.
    expect(createProblem(400, "bot cos already exists")).toEqual({ kind: "taken" });
    const offline = [
      [400, 'bot cos: unknown runtime "claude-1": no node has reported its runtimes since the server started, so only [agents.*] entries can be checked; start the node and retry'],
      [400, "node mac is draining: a bot moves only to an active node"],
      [503, "the node did not answer"],
      [0, "fetch failed"],
    ] as const;
    for (const [status, error] of offline) expect(createProblem(status, error).kind, error).toBe("offline");
    expect(createProblem(400, 'this server has 2 nodes (mac, vm): name the one the bot lives on with --node ID (`"node"` on POST /api/bots)').kind).toBe("nodes");
    const other = createProblem(400, 'bot cos: unknown runtime "x-1": node mac has claude-1 (a bot uses only its own node\'s runtimes; add one there with `axe runtimes add HARNESS --node ID`)');
    expect(other).toEqual({ kind: "other", text: 'Could not create the bot: bot cos: unknown runtime "x-1": node mac has claude-1.' });
    for (const p of [other, ...offline.map(([s, e]) => createProblem(s, e))]) if (p.kind !== "taken") expect(p.text).not.toMatch(CLI_TEXT);
  });
});
