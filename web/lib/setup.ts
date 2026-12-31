// Progressive setup (design §3.6, task 2996) over `GET /api/setup`
// (`crates/axe-core/src/setup.rs`): each step's readiness, derived by the
// server from state; the start panel's goals; the prompts at the point of
// use (a task or routine waiting for a runtime, a bot with no channel).
import { useState } from "react";
import { getJson } from "./store";
import { useLive } from "./live-load";
import { portalWrite } from "./portal-write";
import { display } from "@axe-os/client-core/runtimes";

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
  node: "Connect a node",
  runtime: "Connect a runtime",
  bot: "Create a bot",
  channel: "Connect Telegram",
  owners: "Give work a bot",
};

/** The checklist's order: work is owned by a bot, so the bot step comes
 * before the runtime (store doc axe-bot-owned-primitives.md §1). `owners`
 * only shows when the server lists it. */
export const stepOrder: StepId[] = ["node", "bot", "runtime", "channel", "owners"];

/** Where each step is acted on. */
export const stepView: Record<StepId, { view: string; section?: string }> = {
  // The Nodes view (task 3644): its fleet, Add node and each node's health.
  node: { view: "nodes" },
  runtime: { view: "settings", section: "runtimes" },
  bot: { view: "bots" },
  channel: { view: "bots" },
  owners: { view: "tasks" },
};

/** The step's action as its button says it. */
export const stepAction: Record<StepId, string> = {
  node: "Open Nodes",
  runtime: "Add runtime",
  bot: "Create a bot",
  channel: "Open bots",
  owners: "Open tasks",
};

export function step(s: Setup | null | undefined, id: StepId): SetupStep | undefined {
  return s?.steps.find((x) => x.id === id);
}

/** The checklist's steps in order (`stepOrder`), as the server reports them. */
export function checklistSteps(s: Setup): SetupStep[] {
  return stepOrder.map((id) => step(s, id)).filter((x): x is SetupStep => !!x);
}

/** The one step to do next: the first that needs attention, else the first
 * still to do; null when nothing can be done now. */
export function nextStep(s: Setup): SetupStep | null {
  const steps = checklistSteps(s);
  return steps.find((x) => x.state === "attention") ?? steps.find((x) => x.state === "todo") ?? null;
}

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const names = (d: string) => d.split(", ").filter(Boolean).length;
const sentence = (d: string) => (d ? d[0].toUpperCase() + d.slice(1) : d);

/**
 * A step's line for people (owner pref #5412, task 3495): the server's
 * `detail` is also the terminal's `axe setup` text, with commands to run
 * and every name; the portal says the same in a few words, with no CLI
 * hint. Empty when the label says it all.
 */
export function stepDetail(s: SetupStep, fleet?: { enrolled: number; active: number }): string {
  const d = (s.detail ?? "").trim();
  if (s.state === "blocked")
    return `After ${(s.needs ?? []).map((n) => stepLabel[n].toLowerCase()).join(" and ")}`;
  switch (s.id) {
    case "node":
      if (s.state === "done") return fleet ? `${fleet.enrolled} enrolled (${fleet.active} active)` : "";
      if (d.includes("starting")) return "Starting: waiting for its first report";
      if (s.state === "todo") return "No node has connected yet. The node runs on the machine that does the work.";
      return sentence(d);
    case "bot":
      if (s.state === "done") return count(names(d), "bot", "bots");
      return "Suggested first bot: cos, a chief of staff";
    case "runtime":
      if (s.state === "done") {
        const total = /^(\d+) ready · /.exec(d);
        return `${count(total ? Number(total[1]) : names(d.replace(/ ready$/, "")), "runtime", "runtimes")} ready`;
      }
      if (d.includes(" [")) return d;
      // `claude-1 needs login`: the runtime as people read it.
      return sentence(d.replace(/^([a-z]+-\d+)\b/, (n) => display(n)));
    case "channel":
      if (s.state === "done") return `${count(names(d), "bot", "bots")} connected`;
      if (/optional\)?$/.test(d) && !d.includes(":")) return "Optional";
      return sentence(d);
    case "owners": {
      const n = /^(\d+)/.exec(d)?.[1];
      return n ? `${count(Number(n), "open work item has", "open work items have")} no bot owner` : "Some open work has no bot owner";
    }
  }
  return sentence(d);
}

/** What a step unlocks, as one caption: `Unlocks run tasks, routines and bots`. */
export function unlocksText(s: SetupStep): string | null {
  const u = s.unlocks ?? [];
  if (!u.length) return null;
  const list = u.length === 1 ? u[0] : `${u.slice(0, -1).join(", ")} and ${u[u.length - 1]}`;
  return `Unlocks ${list}`;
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

/** `/api/setup`: what its steps look at (nodes, runtimes, bots) is its
 * topics, and tasks only while work waits for an owner (the `owners` step). */
export function useSetup(base: string) {
  const [unowned, setUnowned] = useState(false);
  return useLive<Setup>(
    async (signal) => {
      const v = await getJson<Partial<Setup>>(`${base}/api/setup`, { signal });
      // An older server has no checklist: nothing to show.
      if (!Array.isArray(v?.steps)) throw Error("no setup checklist on this server");
      const setup = { steps: v.steps, dismissed: v.dismissed ?? [] };
      setUnowned(!!step(setup, "owners"));
      return setup;
    },
    base,
    unowned ? ["node", "runtimes", "bots", "tasks"] : ["node", "runtimes", "bots"],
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
  r.state === "attention" ? "Fix in Runtimes" : r.state === "blocked" ? "Open Nodes" : "Connect a runtime";
