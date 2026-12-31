import type { BotSummary, RuntimeReport } from "@axe-os/api-types";
import { describe, expect, it } from "vitest";
import { botMenu, nextWake, notCreated, notRenamed, openWork, ownsSaid, runtimeChoices, runtimeEdit, workFacts, type BotRight, type WorkData } from "./bot-manage";
import { botCost } from "./cost";
import { rowsOf, type RuntimeNode } from "./runtime-rows";
import { Refusal } from "./writes";

const NOW = Date.parse("2026-12-28T09:41:00Z");
const bot = (more: Partial<BotSummary> = {}): BotSummary => ({ name: "harbor", agent: "claude-1", state: "active", archived: false, live_run: null, ...more });
const ready = { status: "ready", error: null } as const;
const none = { goals: null, services: null, routines: null, tasks: null, tunnels: null, cost: null };
const data = (more: object): WorkData => ({ ...none, ...more }) as unknown as WorkData;

describe("a bot's menu", () => {
  const rights = (denied: BotRight[] = [], gone: BotRight[] = []) => ({ gone: new Set(gone), can: (r: BotRight) => !denied.includes(r) && !gone.includes(r), busy: () => false });
  const ids = (b: BotSummary, where: "menu" | "page", r = rights()) => botMenu(b, where, r).map((i) => `${i.id}${i.disabled ? " off" : ""}`);
  it("offers pause or resume, and stop while something runs", () => {
    expect(ids(bot(), "menu")).toEqual(["settings", "pause", "stop off", "rename", "archive"]);
    expect(ids(bot({ state: "paused", live_run: 7 }), "menu")).toEqual(["settings", "resume", "stop", "rename", "archive"]);
    expect(ids(bot(), "page")).toEqual(["rename", "reset", "archive"]);
  });
  it("turns off what the key may not do and hides what the server does not know", () => {
    expect(ids(bot(), "menu", rights(["pauseBot"], ["archiveBot"]))).toEqual(["settings", "pause off", "stop off", "rename"]);
  });
  it("leaves an archived one its page", () => expect(ids(bot({ archived: true }), "menu")).toEqual(["settings"]));
});

describe("the next wake", () => {
  const at = (min: number, more: Partial<BotSummary> = {}) => nextWake(bot({ queued: 1, next_wake: new Date(NOW + min * 60_000).toISOString(), ...more }), NOW);
  it("says how long it is until then", () => {
    expect(nextWake(bot(), NOW)).toBeNull();
    expect([at(-2), at(40), at(180)].map((w) => w!.text)).toEqual(["now", "in 40 min", "in 3 h"]);
  });
  it("says why it waits", () => {
    expect(at(5, { state: "paused", queued: 2 })).toEqual({ text: "Waits", more: expect.stringMatching(/2 wakes wait for it\. It is paused/) });
    expect(at(5, { wake_hold: { until: null, why: "out of credit" } })!.more).toMatch(/Its runtime cannot work now: out of credit\./);
  });
});

describe("its work", () => {
  const work = data({
    goals: { ...ready, goals: [{ name: "fast", state: "active", owner: "bot:harbor" }, { name: "old", state: "done", owner: "bot:harbor" }, { name: "theirs", state: "active", owner: "bot:ledger" }] },
    services: { ...ready, services: [{ name: "site", bot: "harbor", tunnel: true, status: { state: "running" } }] },
    routines: { ...ready, routines: [{ name: "", title: "Check orders", enabled: false, archived: false, next_at: 0 }] },
    tasks: { ...ready, tasks: [{ id: 4, state: "pending" }] },
    tunnels: { ...ready, tunnels: [{ owner: "bot:harbor", state: "open" }, { owner: "bot:harbor", state: "open" }] },
    cost: { ...ready, data: { total: { cost: 15 }, breakdowns: { bot: [{ key: "harbor", cost: 12.4 }] } } },
  });
  it("counts what archiving would leave behind", () => {
    expect(openWork("harbor", work)).toEqual({ work: { tasks: [4], goals: ["fast"], routines: ["Check orders"], services: ["site"], tunnels: 1 }, ready: true });
    expect(openWork("harbor", data({ goals: work.goals })).ready).toBe(false);
  });
  it("says it in a few words, and nothing before it is known", () => {
    expect(workFacts("harbor", work)).toEqual({ goals: "2 active", services: "1 running", routines: "None", cost: "$12.40" });
    expect(workFacts("harbor", data({}))).toEqual({ goals: null, services: null, routines: null, cost: null });
  });
  it("tells no cost from one that is not known", () => {
    expect(botCost(work.cost!.data, "scout")).toBe(0);
    expect(botCost(null, "scout")).toBeNull();
  });
  it("reads what the server says it owns", () => expect(ownsSaid("cannot archive harbor: it owns 2 open task(s); give them away")).toBe("2 open task(s)"));
});

describe("what it can run on", () => {
  const r = (name: string, harness: string, more = {}) => ({ name, harness, state: "ok", healthy: true, pending: false, in_use: 0, uses: [], logins: [], login_providers: [], until: null, ...more }) as unknown as RuntimeReport;
  const node = { name: "office", title: "office", online: true, error: null, view: { runtimes: [r("claude-1", "claude-code"), r("codex-1", "codex"), r("codex-2", "codex", { state: "disabled" })], clis: {}, failed_logins: {} } } as unknown as RuntimeNode;
  const mine = rowsOf([node], [], NOW);
  const d = { agent: "claude-1", backup: "codex-1" };
  it("lists the node's runtimes; one that is off or its own runtime cannot be the backup", () => {
    const { now, choices } = runtimeChoices("backup", d, undefined, mine);
    expect(now).toBe("codex-1");
    expect(choices.map((c) => [c.value, c.off])).toEqual([["", false], ["claude-1", true], ["codex-1", false], ["codex-2", true]]);
    expect(choices[1]!.facts).toBe("Ready · its runtime now");
  });
  it("keeps the one it has in the list when its node lacks it", () => {
    expect(runtimeChoices("runtime", { agent: "pi-1", backup: null }, undefined, mine).choices[0]).toMatchObject({ value: "pi-1", off: true });
  });
  it("makes the change", () => {
    expect([runtimeEdit("runtime", "codex-1"), runtimeEdit("backup", "")]).toEqual([{ agent: "codex-1" }, { backup: "none" }]);
  });
});

it("says why a form did not go through, and whether another name may", () => {
  expect(notCreated(new Refusal("Bot scout already exists", 409, "bot scout already exists"), "scout")).toEqual({ taken: true, text: "scout is taken. Pick another name." });
  expect(notCreated(new Refusal("Too old.", 404, "no route for POST /api/bots", false, true), "scout")).toEqual({ taken: false, text: "Too old." });
  expect(notRenamed(new Refusal("Offline.", 0, ""), "harbor", "dock")).toEqual({ taken: false, text: "Offline." });
});
