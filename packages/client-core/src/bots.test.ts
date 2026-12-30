import { describe, expect, it } from "vitest";
import type { BotSummary, TaskSummary } from "@axe-os/api-types";
import type { RunsListItem } from "@axe-os/data-hub";
import { archiveAsk, archiveEffect, archiveSummary, botNow, botStatus, heldWake, liveRuns, moveCheck, moveWait, nodeChoice, nodesEdit, nodesEffect, ownedWork, pauseAsk, refusedForWork, resetAsk, stopAsk, visibleBots } from "./bots";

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

describe("what a bot does now", () => {
  const now = Date.parse("2026-12-30T10:00:00Z");
  const at = (min: number) => new Date(now - min * 60_000).toISOString();
  const bot = (more: Partial<BotSummary> = {}) => ({ name: "harbor", state: "active", archived: false, live_run: null, agent: "claude-1", ...more }) as BotSummary;
  const runs = [
    { id: 1, source: "bot", bot: "harbor", context: "axe_chat:4", live: true, started_at: at(6) },
    { id: 2, source: "task", task_id: 9, live: true, started_at: at(40) },
    { id: 3, source: "task", task_id: 10, live: true, started_at: at(50) },
    { id: 4, source: "bot", bot: "scout", context: "background", live: true, started_at: at(1) },
    { id: 5, source: "bot", bot: "harbor", context: "background", live: false, started_at: at(90) },
  ] as unknown as RunsListItem[];
  const tasks = [{ id: 9, owner: "bot:harbor" }, { id: 10, owner: "bot:scout" }] as unknown as TaskSummary[];
  const when = () => "18:00";

  it("counts its own runs and those of its tasks, the longest first", () => {
    const own = liveRuns("harbor", runs, tasks);
    expect(own.map((r) => [r.id, r.kind])).toEqual([
      [2, "task"],
      [1, "chat"],
    ]);
    expect(botNow(bot({ live_run: 1 }), own, when, now)).toEqual({ state: "working", text: "Working on 2 things", since: "40m" });
    expect(botNow(bot({ state: "paused" }), own.slice(0, 1), when, now).text).toBe("Paused · working on a task");
  });
  it("says why it does nothing", () => {
    const text = (more: Partial<BotSummary>) => botNow(bot(more), [], when, now).text;
    expect(text({})).toBe("Idle");
    expect(text({ live_run: 3 })).toBe("Working");
    expect(text({ state: "paused" })).toBe("Paused");
    expect(text({ archived: true, archived_at: at(1) })).toBe("Archived 18:00");
    expect(text({ next_wake: at(1), wake_hold: { until: at(-60), why: "limited" } } as Partial<BotSummary>)).toBe("Waits for its runtime, 18:00");
  });
  it("names what a stop, a pause and an archive end, and what goes on", () => {
    const own = liveRuns("harbor", runs, tasks);
    const b = bot({ live_run: 1 });
    expect(stopAsk(b, own, now).description).toBe("Ends its run in a chat (6m) now. What it has not finished stays undone; a new message starts it again. Its running task #9 goes on.");
    expect(pauseAsk(b, own, now).description).toContain("Ends its run in a chat (6m) now. It answers no message");
    expect(pauseAsk(bot(), [], now).description).toMatch(/^It answers no message/);
    expect(archiveEffect(b, own, "@shop_bot", now)).toBe("Ends its run in a chat (6m), cancels what waits for it, pauses its schedules and turns off @shop_bot in Telegram, and hides it from the lists. What waited is dropped for good. The rest is kept, and Archived in Settings brings the bot back.");
    expect(resetAsk("harbor").description).toContain("This cannot be undone.");
  });
  it("names the open work a bot owns", () => {
    expect(ownedWork({ tasks: [4, 7], goals: [], routines: [], services: ["site"], tunnels: 1 })).toBe("2 open tasks (#4, #7), 1 service (site) and 1 tunnel");
    expect(ownedWork({ tasks: [1, 2, 3, 4, 5], goals: [], routines: [], services: [], tunnels: 0 })).toBe("5 open tasks (#1, #2, #3, #4, …)");
    expect(refusedForWork("cannot archive bot:harbor: owns task #4; pass --transfer-to bot:<other>")).toBe(true);
    expect(refusedForWork("no bot harbor")).toBe(false);
  });
  it("changes its nodes with the smallest write, and says what a node left behind ends", () => {
    expect(nodesEdit(["a"], ["a", "b"])).toEqual({ allow_nodes: ["b"] });
    expect(nodesEdit(["a", "b"], ["a"])).toEqual({ disallow_nodes: ["b"], stop: true });
    expect(nodesEdit(["a"], ["b", "c"])).toEqual({ node: "b", allow_nodes: ["c"], stop: true });
    expect(nodesEffect(bot(), ["a"], ["a", "b"], [], [])).toBeNull();
    expect(nodesEffect(bot(), ["a"], ["b"], [{ name: "site", node: "a" }], [])).toBe(
      "harbor starts over on b with a fresh session, which cannot be undone, and files it only has on a stay there. Its service site moves along and restarts on b. Its tunnels on a close. Notes, chats and history stay.",
    );
    // Two nodes with one title are still two nodes.
    expect(nodesEffect(bot({ live_run: 1 }), ["a"], ["b"], [], liveRuns("harbor", runs, tasks), () => "Mac mini", now)).toMatch(/^Ends its run in a chat \(6m\) now\. harbor starts over on Mac mini with a fresh session/);
  });
});
