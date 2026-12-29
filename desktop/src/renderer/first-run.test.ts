/**
 * The first run's words and its node, and what a server with bots but no
 * chat shows: Settings' daemon status without a
 * command (the source scan is main/cli-free-copy.test.ts), the defensive
 * read of `GET /api/bots`, the bots without a chat, and their ⌘K entries.
 */
import { cmdkItems } from "@axe-os/client-core";
import { describe, expect, it } from "vitest";
import { botNameProblem, botsFrom, unchatted } from "../shared/api-types";
import { CLI_TEXT } from "../test/cli-text";
import { botOf, chatOf } from "../test/mock-api";
import { FIRST_BOT, setupNode } from "./components/first-run";
import { renameProblem } from "./components/rename-bot";
import { partText } from "./components/settings-dialog";
import { installProblem, signInProblem, startProblem } from "./first-run-words";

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

describe("the words for a failure", () => {
  it("says what stopped Axe, with the raw reason as the small print", () => {
    const of = (raw?: string) => startProblem(raw);
    expect(of("Server: axe server did not answer on 127.0.0.1:8790 (exit status 1): address already in use")).toEqual({
      title: "Axe could not start on this Mac",
      text: "Another program uses the port Axe needs. Close it, then try again.",
      detail: "axe server did not answer on 127.0.0.1:8790 (exit status 1): address already in use",
    });
    expect(of("Local node: write failed: No space left on device (os error 28)").text).toMatch(/disk is full/);
    expect(of("mkdir /x: Permission denied (os error 13)").text).toMatch(/did not let Axe write/);
    expect(of(undefined)).toEqual({ title: "Axe could not start on this Mac", text: "Something stopped it. Try again, or look at the log." });
  });

  it("tells a stopped download from a full disk and anything else", () => {
    expect(installProblem("could not resolve host downloads.claude.ai", "Claude").title).toBe("The download stopped");
    expect(installProblem("connection timed out", "Claude").title).toBe("The download stopped");
    expect(installProblem("download: No space left on device", "Claude").text).toMatch(/disk is full/);
    expect(installProblem("the archive has no codex in it", "ChatGPT")).toEqual({ title: "ChatGPT could not be set up", text: "Try again, or choose another account.", detail: "the archive has no codex in it" });
  });

  it("says what to do about a refused sign-in, per way in", () => {
    for (const [how, text] of [["code", /did not accept the code/], ["browser", /did not confirm/], ["key", /did not accept this API key/], ["start", /could not start/]] as const) expect(signInProblem("401", "Claude", how).text).toMatch(text);
    // Only what the account has: Google takes no key, and another provider nothing else.
    expect(signInProblem("x", "ChatGPT", "start", "key").text).toBe("The sign-in to ChatGPT could not start. Try again, or use an API key.");
    expect(signInProblem("x", "ChatGPT", "start", "browser").text).toBe("The sign-in to ChatGPT could not start. Try again, or sign in with your browser.");
    expect(signInProblem("x", "Google", "start").text).toBe("The sign-in to Google could not start. Try again, or choose another account.");
  });

  it("words a refused rename without the server's command hints", () => {
    expect(renameProblem("bot scout is running (run #7): stop it (`axe bot stop scout`) or wait", "scout", "ada")).toBe("scout is working right now. Try again once it is done.");
    expect(renameProblem("bot ada already exists; pick another name", "scout", "ada")).toBe("ada is taken. Pick another name.");
  });
});

describe("a bot's name", () => {
  it("is checked as the server does (bot::check_name)", () => {
    for (const ok of [FIRST_BOT, "ops-2", "a", "x".repeat(40), "9lives"]) expect(botNameProblem(ok), ok).toBeNull();
    for (const bad of ["", "Cos", "-x", "a_b", "a b", "x".repeat(41), "bot:cos"]) expect(botNameProblem(bad), bad).not.toBeNull();
  });
});
