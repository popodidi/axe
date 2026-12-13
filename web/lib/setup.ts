// Progressive setup (design §3.6, task 2996) over `GET /api/setup`
// (`crates/axe-core/src/setup.rs`): each step's readiness, derived by the
// server from state; the start panel's goals; the prompts at the point of
// use (a task or routine waiting for a runtime, a bot with no channel).
import { useEffect, useState } from "react";
import { getJson } from "./store";
import { useLive } from "./live-load";
import { portalWrite } from "./portal-write";

// `owners`: after an upgrade, open work no bot owns (server-listed commands).
export type StepId = "node" | "runtime" | "bot" | "channel" | "owners";
export type StepState = "done" | "todo" | "blocked" | "attention";

export type SetupStep = {
  id: StepId;
  state: StepState;
  needs?: StepId[];
  unlocks?: string[];
  detail?: string;
};

export type Setup = { steps: SetupStep[]; dismissed: string[] };

/** What a step is, for people. */
export const stepLabel: Record<StepId, string> = {
  node: "Node online",
  runtime: "Connect a runtime",
  bot: "Create a bot (cos suggested)",
  channel: "Connect Telegram",
  owners: "Give work a bot",
};

/** A goal of the start panel: what the owner came for, and the steps it needs. */
export type Goal = {
  id: string;
  title: string;
  steps: StepId[];
  /** The steps that are nice to have, not needed. */
  optional?: StepId[];
  /** Where to go first: a view of the portal. */
  view: string;
  action: string;
};

// Work (tasks, routines, services) is owned by a bot, so the bot step comes
// first wherever work is made (store doc axe-bot-owned-primitives.md §1).
export const goals: Goal[] = [
  { id: "docs", title: "Keep docs and notes for agents", steps: [], view: "store", action: "Open the store" },
  { id: "tasks", title: "Run coding tasks", steps: ["bot", "runtime"], view: "tasks", action: "Open tasks" },
  {
    id: "agent",
    title: "Have an agent that works on its own and reports to me",
    steps: ["bot", "runtime", "channel"],
    optional: ["channel"],
    view: "bots",
    action: "Open bots",
  },
  {
    id: "service",
    title: "Run a service or a scheduled job",
    steps: ["bot", "node"],
    view: "services",
    action: "Open services",
  },
];

/** Where each step is acted on. */
export const stepView: Record<StepId, string> = {
  node: "node",
  // Settings' Runtimes section (lib/route.ts `movedViews`).
  runtime: "runtimes",
  bot: "bots",
  channel: "bots",
  owners: "tasks",
};

export function step(s: Setup | null | undefined, id: StepId): SetupStep | undefined {
  return s?.steps.find((x) => x.id === id);
}

/** Whether the goal's needed steps are all done. */
export function goalReady(s: Setup, g: Goal): boolean {
  return g.steps.filter((id) => !g.optional?.includes(id)).every((id) => step(s, id)?.state === "done");
}

/** No runtime can take a run now: tasks and routine runs wait. `null` when unknown. */
export function runtimeMissing(s: Setup | null | undefined): SetupStep | null {
  const r = step(s, "runtime");
  return r && r.state !== "done" ? r : null;
}

/** Whether a step of the checklist is still open. */
export const checklistIncomplete = (s: Setup) => s.steps.some((x) => x.state !== "done");

/** localStorage key: this browser opened Settings or hid the hint (a
 * fallback for when the server write fails). */
export const HINT_SEEN = "axe.settingsHint.seen";

/** The dashboard's first-onboarding hint to Settings (task 3031): while the
 * checklist is open, until the owner opens Settings or hides the hint. Both
 * record the server's `start_panel` dismissal (the former start panel's, so
 * an owner who dismissed that never sees the hint), and this browser's
 * `HINT_SEEN`. */
export const settingsHintShown = (s: Setup, seenHere: boolean) =>
  !seenHere && checklistIncomplete(s) && !s.dismissed.includes("start_panel");

/** How often the checklist is read again: runtime logins finish on the node,
 * which the change stream does not carry. */
const REFRESH_MS = 10_000;

/** `/api/setup`, again after each server change and every few seconds. */
export function useSetup(base: string, revision: number) {
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => setTick((n) => n + 1), REFRESH_MS);
    return () => clearInterval(t);
  }, []);
  return useLive<Setup>(
    async (signal) => {
      const v = await getJson<Partial<Setup>>(`${base}/api/setup`, { signal });
      // An older server has no checklist: nothing to show.
      if (!Array.isArray(v?.steps)) throw Error("no setup checklist on this server");
      return { steps: v.steps, dismissed: v.dismissed ?? [] };
    },
    base,
    revision + tick,
  );
}

/** Records that the owner saw Settings (or hid the hint): the hint stops. */
export function settingsHintSeen(base: string) {
  try {
    localStorage.setItem(HINT_SEEN, "1");
  } catch {
    /* Storage off: the server's dismissal alone. */
  }
  return portalWrite<Setup>(base, "POST", "/api/setup/dismissals", { id: "start_panel" });
}

/** The prompt where work waits for a runtime: what is wrong, in a few words. */
export function runtimeWaitText(r: SetupStep): string {
  if (r.state === "attention") return `Waiting for a runtime: ${r.detail || "it needs attention"}.`;
  if (r.state === "blocked") return "Waiting for a runtime: no node is online to run it.";
  return "Waiting for a runtime:";
}

/** The prompt's action: connect one, or fix the one that broke. */
export const runtimeWaitAction = (r: SetupStep) =>
  r.state === "attention" ? "Fix in Runtimes" : r.state === "blocked" ? "Open Node" : "Connect a runtime";
