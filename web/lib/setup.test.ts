import { describe, expect, it } from "vitest";
import { goalReady, goals, runtimeMissing, runtimeWaitAction, runtimeWaitText, settingsHintShown, type Setup } from "./setup";

const fresh: Setup = {
  steps: [
    { id: "node", state: "done", detail: "node online" },
    { id: "runtime", state: "todo", unlocks: ["run tasks"], detail: "connect Claude or Codex" },
    { id: "bot", state: "todo", detail: "create the first bot: `axe bot add cos`" },
    { id: "channel", state: "blocked", needs: ["bot"] },
  ],
  dismissed: [],
};
const goal = (id: string) => goals.find((g) => g.id === id)!;

describe("progressive setup", () => {
  it("lists the four goals by what the owner came for", () => {
    expect(goals.map((g) => g.id)).toEqual(["docs", "tasks", "agent", "service"]);
  });

  it("marks goals ready from the steps they need", () => {
    expect(goalReady(fresh, goal("docs"))).toBe(true);
    // Work is owned by a bot: every goal that makes work needs one first.
    expect(goals.filter((g) => g.steps.length).every((g) => g.steps[0] === "bot")).toBe(true);
    expect(goalReady(fresh, goal("service"))).toBe(false);
    expect(goalReady(fresh, goal("tasks"))).toBe(false);
    const withBot: Setup = {
      ...fresh,
      steps: fresh.steps.map((s) => (s.id === "runtime" || s.id === "bot" ? { ...s, state: "done" } : s)),
    };
    expect(goalReady(withBot, goal("tasks"))).toBe(true);
    // Telegram is optional for an agent that works on its own.
    expect(goalReady(withBot, goal("agent"))).toBe(true);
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
