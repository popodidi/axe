/**
 * Onboarding copy and State (d) helpers: Settings' daemon status without a
 * command (the source scan is main/cli-free-copy.test.ts), the defensive
 * read of `GET /api/bots`, the bots without a chat, and their ⌘K entries.
 */
import { describe, expect, it } from "vitest";
import { botsFrom, unchatted } from "../shared/api-types";
import { CLI_TEXT } from "../test/cli-text";
import { botOf, chatOf } from "../test/mock-api";
import { cmdkItems } from "./components/cmdk";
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

  it("puts bots without a chat in ⌘K after the bots' chats", () => {
    const chats = [chatOf(1, ["owner", "bot:cos"]), chatOf(2, ["bot:cos", "bot:ops"])];
    const items = cmdkItems(chats, "owner", [botOf("ops")]);
    expect(items.map((i) => [i.label, i.hint, i.bot])).toEqual([
      ["cos", "Bot", null],
      ["ops", "Start a chat", "ops"],
      ["cos ↔ ops", "Read-only", null],
    ]);
  });
});
