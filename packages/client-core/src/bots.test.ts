import { describe, expect, it } from "vitest";
import { archiveAsk, archiveSummary, botStatus, heldWake, moveCheck, moveWait, nodeChoice, visibleBots } from "./bots";

// A wake the bot's limited primary runtime holds.
describe("heldWake", () => {
  const hold = { until: "2026-12-11T09:00:00Z", why: "runtime limited" };
  it("holds a wake due before the limit ends", () => {
    expect(heldWake({ next_wake: "2026-12-09T02:25:42Z", wake_hold: hold })).toEqual(hold);
  });
  it("leaves a wake due after the limit ends", () => {
    expect(heldWake({ next_wake: "2026-12-12T00:00:00Z", wake_hold: hold })).toBeNull();
  });
  it("holds any wake when the limit has no end", () => {
    const credit = { until: null, why: "runtime out of credit" };
    expect(heldWake({ next_wake: "2030-01-01T00:00:00Z", wake_hold: credit })).toEqual(credit);
  });
  it("needs a hold and a wake", () => {
    expect(heldWake({ next_wake: "2026-12-09T02:25:42Z" })).toBeNull();
    expect(heldWake({ next_wake: null, wake_hold: hold })).toBeNull();
  });
});

describe("bots", () => {
  it("labels attention before paused", () => {
    expect(botStatus({ state: "paused", attention: true })).toBe("Needs attention");
    expect(botStatus({ state: "paused", attention: false })).toBe("Paused");
    expect(botStatus({ state: "active", attention: false })).toBe("Active");
    expect(botStatus({ state: "paused", attention: true, archived: true })).toBe("Archived");
  });
  it("hides archived bots unless asked, and says what archiving did", () => {
    const bots = [{ name: "a" }, { name: "b", archived: true }, { name: "c", archived: false }];
    expect(visibleBots(bots, false).map((b) => b.name)).toEqual(["a", "c"]);
    expect(visibleBots(bots, true)).toHaveLength(3);
    const off = { bot: "b", state: "active", live_run: 7, wakes: 2, schedules: ["daily"], services: ["web", "db"], telegram: "active" };
    // An archive now refuses a bot with services (open work): it lists none.
    expect(archiveSummary("archive", { ...off, services: [], transfer_to: "bot:cos" })).toBe(
      "Archived: open work given to bot:cos; live run #7 stopped; 2 queued wakes cancelled; schedules paused: daily; Telegram disabled.",
    );
    expect(archiveSummary("archive", { bot: "b", state: "paused", wakes: 0, schedules: [], services: [] })).toBe("Archived.");
    expect(archiveSummary("unarchive", { bot: "b", state: "paused", wakes: 0, schedules: [], services: [] })).toBe(
      "Unarchived: still paused.",
    );
    expect(archiveSummary("unarchive", { ...off, telegram: "active" })).toBe(
      "Unarchived: active again; schedules resumed: daily; services started: web, db; Telegram back on.",
    );
  });

  it("says what a move meets on the target", () => {
    const view = (state: string) => ({ runtimes: [{ name: "claude-1", harness: "claude-code", state, display_name: "Main" }] });
    expect(moveCheck("claude-1", "b", undefined)).toEqual({ check: "pending", text: "checking claude-1 on b…" });
    expect(moveCheck("claude-1", "b", null)).toEqual({ check: "bad", text: "b has not reported its runtimes; checked when it does" });
    expect(moveCheck("claude", "b", view("ok"))).toEqual({ check: "ok", text: "Main ready on b" });
    expect(moveCheck("claude-1", "b", view("needs_login"))).toEqual({ check: "bad", text: "Main is needs login on b" });
    expect(moveCheck("codex", "b", view("ok")).text).toBe("no codex runtime on b; add one there first (the move is refused without it)");
    const node = { name: "b", state: "active", connected: true, os: "linux", arch: "amd64" };
    expect(moveWait(node)).toBeNull();
    expect(moveWait({ ...node, state: "draining" })).toBe("b is draining: the bot waits there until it is undrained.");
    expect(moveWait({ ...node, connected: false })).toBe("b is offline: the bot waits there until it connects.");
    expect(nodeChoice(node)).toEqual({ value: "b", label: "b (active · linux/amd64)" });
    expect(nodeChoice({ name: "c", state: "active" }).label).toBe("c (offline)");
  });

  it("asks before archiving", () => {
    expect(archiveAsk("b")).toMatchObject({ title: "Archive b?", confirm: "Archive b" });
  });
});
