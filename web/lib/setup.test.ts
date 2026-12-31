import { describe, expect, it } from "vitest";
import {
  checklistSteps,
  nextStep,
  runtimeMissing,
  runtimeWaitAction,
  runtimeWaitText,
  settingsHintShown,
  stepDetail,
  unlocksText,
  type Setup,
} from "./setup";

const fresh: Setup = {
  steps: [
    { id: "node", state: "done", detail: "node online" },
    { id: "runtime", state: "todo", unlocks: ["run tasks"], detail: "connect Claude or Codex" },
    { id: "bot", state: "todo", detail: "create your first bot: `axe bot add atlas`" },
    { id: "channel", state: "blocked", needs: ["bot"] },
  ],
  dismissed: [],
};
describe("progressive setup", () => {
  it("lists each step once, the bot before the runtime", () => {
    expect(checklistSteps(fresh).map((s) => s.id)).toEqual(["node", "bot", "runtime", "channel"]);
    const owners: Setup = { ...fresh, steps: [...fresh.steps, { id: "owners", state: "attention", detail: "2 open work items no bot owns; give each an active bot: axe task set 4 --owner bot:<name>; axe task set 5 --owner bot:<name>" }] };
    expect(checklistSteps(owners).map((s) => s.id)).toEqual(["node", "bot", "runtime", "channel", "owners"]);
  });

  it("picks one next step: attention first, then the first to do", () => {
    expect(nextStep(fresh)?.id).toBe("bot");
    const broke: Setup = { ...fresh, steps: fresh.steps.map((s) => (s.id === "runtime" ? { ...s, state: "attention" } : s)) };
    expect(nextStep(broke)?.id).toBe("runtime");
    const done: Setup = { ...fresh, steps: fresh.steps.map((s) => ({ ...s, state: "done" as const })) };
    expect(nextStep(done)).toBeNull();
  });

  it("says each step in a few words, with no CLI hint (owner pref #5412)", () => {
    const text = (s: Setup["steps"][number]) => stepDetail(s);
    for (const s of [
      ...fresh.steps,
      { id: "node" as const, state: "todo" as const, detail: "no node has connected: run `axe node`" },
      { id: "owners" as const, state: "attention" as const, detail: "1 open work item no bot owns; give each an active bot: axe task set 4 --owner bot:<name>" },
    ])
      expect(text(s)).not.toMatch(/`|\baxe [a-z]+ |--|\[/);
    expect(text({ id: "node", state: "done", detail: "node online" })).toBe("");
    expect(text({ id: "bot", state: "done", detail: "cos, axe-os, tn-cos" })).toBe("3 bots");
    expect(text({ id: "runtime", state: "done", detail: "1 ready · Team, west [claude-1]" })).toBe("1 runtime ready");
    expect(text({ id: "runtime", state: "done", detail: "claude-1 ready" })).toBe("1 runtime ready");
    expect(text({ id: "channel", state: "done", detail: "cos (@cos_bot), ops (@ops_bot)" })).toBe("2 bots connected");
    expect(text({ id: "channel", state: "todo", detail: "connect Telegram to a bot (optional)" })).toBe("Optional");
    expect(text({ id: "channel", state: "blocked", needs: ["bot"] })).toBe("After create a bot");
    expect(text({ id: "runtime", state: "attention", detail: "claude-1 needs login" })).toBe("Claude 1 needs login");
    expect(text({ id: "owners", state: "attention", detail: "2 open work items no bot owns; give each: x" })).toBe(
      "2 open work items have no bot owner",
    );
  });

  it("captions what a step unlocks", () => {
    expect(unlocksText({ id: "runtime", state: "todo", unlocks: ["run tasks", "routines", "bots"] })).toBe(
      "Unlocks run tasks, routines and bots",
    );
    expect(unlocksText({ id: "node", state: "done" })).toBeNull();
  });

  it("says why work waits for a runtime, and the one action", () => {
    const r = runtimeMissing(fresh)!;
    expect(runtimeWaitText(r)).toBe("Waiting for a runtime:");
    expect(runtimeWaitAction(r)).toBe("Connect a runtime");
    const broke = { id: "runtime" as const, state: "attention" as const, detail: "claude-1 needs login" };
    expect(runtimeWaitText(broke)).toBe("Waiting for a runtime: claude-1 needs login.");
    expect(runtimeWaitAction(broke)).toBe("Fix in Runtimes");
    expect(runtimeMissing({ ...fresh, steps: [{ id: "runtime", state: "done" }] })).toBeNull();
    expect(runtimeMissing(null)).toBeNull();
  });

  it("hints at Settings only on first onboarding", () => {
    expect(settingsHintShown(fresh, false)).toBe(true);
    // Settings opened (or the hint hidden): on the server, or in this browser.
    expect(settingsHintShown({ ...fresh, dismissed: ["start_panel"] }, false)).toBe(false);
    expect(settingsHintShown(fresh, true)).toBe(false);
    // Nothing left to set up.
    const done = { ...fresh, steps: fresh.steps.map((s) => ({ ...s, state: "done" as const })) };
    expect(settingsHintShown(done, false)).toBe(false);
  });
});
