// @vitest-environment jsdom
/**
 * Settings → Routing over the real App on a mock server: the rules in the
 * server's order, a bot's choice on the page Bots uses too, adding, changing
 * and removing a rule as the server gets it, the server's own explanation,
 * and what happens offline, without permission and on an older server.
 */
import type { Rule, RuleMatch, RuleUse } from "@axe-os/api-types";
import { act, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import { botOf, MockApi, runtimeOf } from "../test/mock-api";
import { mountApp, settle } from "../test/render";
import { openSettings } from "../test/settings";
import { forgetRefusals } from "./bot-writes";
import { forgetBots } from "./bots-data";
import { cmdkRoutingItems } from "./components/cmdk";
import { clickControl } from "./rc-click";
import { forgetRuleRefusals, plainRuleRefusal } from "./routing-writes";
import { forgetRuntimes } from "./runtimes-data";
import { requestSettings } from "./settings-request";

const uses = (...names: string[]): RuleUse[] => names.map((harness) => ({ harness }));
const rule = (id: number, match: RuleMatch, list: RuleUse[], more: Partial<Rule> = {}): Rule => ({ id, match, use: list, priority: 0, created_at: "2026-01-05T08:00:00Z", ...more });
const REST = rule(1, {}, uses("claude-1", "codex-1"));
const WRITING = rule(2, { label: "writing" }, uses("codex-1"));

function server(rules: Rule[] = [REST, WRITING, rule(3, { bot: "cos" }, uses("claude-1", "codex-1")), rule(4, { bot: "scout" }, uses("codex-1"))]): MockApi {
  const api = new MockApi();
  api.nodes = [{ name: "desk", state: "active", connected: true }] as typeof api.nodes;
  api.nodeRuntimes.set("desk", [runtimeOf("claude-code", "claude-1", true), runtimeOf("codex", "codex-1", true), { ...runtimeOf("pi", "pi-1", true), state: "needs_login", healthy: false }, { ...runtimeOf("codex", "codex-9", true), pending: true }]);
  api.bots = [botOf("cos", { agent: "claude-1", allowed_nodes: ["node:desk"] }), botOf("scout", { agent: "codex-1", allowed_nodes: ["node:desk"] })];
  api.rules = rules;
  return api;
}
async function open(api: MockApi) {
  const app = mountApp(api);
  await openSettings(app.user, "Routing");
  await waitFor(() => expect(pane().querySelector("[data-rule]")).toBeTruthy());
  await settle();
  return app;
}
type User = Awaited<ReturnType<typeof open>>["user"];
const pane = () => screen.getByTestId("routing");
const lines = (id = "routing-tasks") => [...screen.getByTestId(id).querySelectorAll("li")].map((l) => l.textContent!.replace(/\s+/g, " ").trim());
const button = (name: string | RegExp, at: HTMLElement = pane()) => within(at).getByRole<HTMLButtonElement>("button", { name });
const title = () => within(pane()).getByRole("heading", { level: 2 }).textContent;
const sent = (api: MockApi, method: string) => api.calls.filter((c) => c.method === method).map((c) => c.args[0]);
const off = (b: HTMLElement) => (b as HTMLButtonElement).disabled || b.getAttribute("aria-disabled") === "true";
const menu = async (user: User, words: string, item?: string) => {
  await user.click(button(`Actions for the rule for ${words}`));
  if (item) await user.click(await screen.findByRole("menuitem", { name: item }));
  await settle();
};
const pick = async (user: User, box: string, option: string | RegExp) => {
  await user.click(within(pane()).getByRole("combobox", { name: box }));
  await user.click(await screen.findByRole("option", { name: option }));
};
const steps = () => [...pane().querySelectorAll<HTMLElement>("li[data-runtime]")].map((l) => l.dataset.runtime);

beforeEach(() => {
  forgetBots();
  forgetRuntimes();
  forgetRuleRefusals();
  forgetRefusals();
});

describe("the list", () => {
  it("has the rules for tasks in the server's order, everything else last, then the bots", async () => {
    await open(server([REST, WRITING, rule(5, { label: "writing", repo: "shop" }, uses("claude-1")), rule(3, { bot: "cos" }, uses("claude-1", "codex-1")), rule(4, { bot: "scout" }, uses("codex-1"))]));
    expect(lines()).toEqual(["Label writing Repo shop Claude 1", "Label writing Codex 1", "Everything else Claude 1 then Codex 1"]);
    expect(lines("routing-bots")).toEqual(["cos Claude 1 then Codex 1", "scout Codex 1"]);
  });

  it("without a rule for the rest says what the server does then, and lets it be set", async () => {
    const api = server([WRITING]);
    const { user } = await open(api);
    expect(lines()[1]).toBe("Everything else any Claude then what its bot runs on");
    await user.click(button("Actions for everything else"));
    await user.click(await screen.findByRole("menuitem", { name: "Change…" }));
    await pick(user, "Choose a runtime", /^Codex 1/);
    await user.click(button("Add rule"));
    await waitFor(() => expect(sent(api, "addRule")).toEqual([{ type: "addRule", rule: { match: {}, use: uses("codex-1") } }]));
  });

  it("shows a rule the form cannot make whole, and lets it only be removed", async () => {
    const odd = rule(8, { label: "deep", owner: "bot:cos" }, [{ harness: "codex", model: "big", effort: "high", node: "desk" }, { harness: "gone-1" }], { owner: "bot:cos" });
    const { user } = await open(server([REST, odd]));
    expect(lines()[0]).toContain("Tasks of cos Label deep");
    expect(lines()[0]).toContain("any Codex big, high effort, on desk then Gone 1");
    expect(lines()[0]).toContain("Made by cos");
    await menu(user, "Tasks of cos, Label deep");
    expect((await screen.findAllByRole("menuitem")).map((m) => m.textContent)).toEqual(["Remove…"]);
  });

  it("marks what never decides and what cannot work now", async () => {
    const { user } = await open(server([REST, rule(6, { label: "writing" }, uses("pi-1")), WRITING, rule(7, { bot: "cos", label: "x" }, uses("codex-1")), rule(9, { channel: "telegram" }, uses("codex-1")), rule(12, { bot: "cos" }, uses("claude-1"))]));
    expect(lines()[0]).toContain("Not ready now");
    expect(lines()[1]).toContain("Not used: the same rule above it comes first");
    expect(lines("routing-special").join("|")).toMatch(/Never used: a bot's own runs have no label.*Not for cos: their own choice comes first/);
    // Changed, it would be the newest and decide: the unused one can only go.
    await user.click(within(pane().querySelector<HTMLElement>('[data-rule="2"]')!).getByRole("button"));
    expect((await screen.findAllByRole("menuitem")).map((m) => m.textContent)).toEqual(["Remove…"]);
  });

  it("shows some bots until asked for all", async () => {
    const api = server();
    api.bots = ["cos", "scout", "atlas", "harbor", "quill"].map((n) => botOf(n, { agent: "claude-1", allowed_nodes: ["node:desk"] }));
    const { user } = await open(api);
    expect(lines("routing-bots")).toHaveLength(4);
    await user.click(button("Show all 5 bots"));
    expect(lines("routing-bots")).toHaveLength(5);
  });
});

describe("a rule", () => {
  it("is added with its fallbacks in order; only runtimes that exist are offered", async () => {
    const api = server();
    const { user } = await open(api);
    await user.click(button("+ Add rule"));
    expect(off(button("Add rule"))).toBe(true);
    await user.type(within(pane()).getByRole("textbox", { name: "Label" }), "video");
    await user.click(within(pane()).getByRole("combobox", { name: "Choose a runtime" }));
    expect((await screen.findAllByRole("option")).map((o) => o.textContent)).toEqual(["Choose a runtime…", "Claude 1 · Ready", "Codex 1 · Ready", expect.stringMatching(/^Pi 1 · Login expired/)]);
    await user.keyboard("{Escape}");
    await pick(user, "Choose a runtime", /^Claude 1/);
    await pick(user, "Add a fallback", /^Codex 1/);
    await pick(user, "Add a fallback", /^Pi 1/);
    await user.click(button("Move Codex 1 up"));
    await user.click(button("Take Pi 1 out"));
    expect(steps()).toEqual(["codex-1", "claude-1"]);
    expect(pane().textContent).toContain("It goes before Label writing: work that fits both follows the newest.");
    await user.click(button("Add rule"));
    await waitFor(() => expect(title()).toBe("Routing"));
    expect(sent(api, "addRule")).toEqual([{ type: "addRule", rule: { match: { label: "video" }, use: uses("codex-1", "claude-1") } }]);
    await waitFor(() => expect(lines()[0]).toBe("Label video Codex 1 then Claude 1"));
  });

  it("warns when it would leave work without a ready runtime, and does not forbid it", async () => {
    const { user } = await open(server());
    await user.click(button("+ Add rule"));
    await pick(user, "What the rule is for", "Tasks of a bot");
    await pick(user, "Bot", "cos");
    await pick(user, "Choose a runtime", /^Pi 1/);
    expect(pane().textContent).toContain("None of these is ready now on the nodes of cos. Such a task would wait until one is.");
    expect(off(button("Add rule"))).toBe(false);
    await pick(user, "Add a fallback", /^Codex 1/);
    expect(pane().textContent).not.toContain("None of these is ready");
  });

  it("is changed without a moment without one: the new goes in, then the old goes", async () => {
    const api = server([REST, { ...WRITING, priority: 3 }]);
    const { user } = await open(api);
    await menu(user, "Label writing", "Change…");
    expect(title()).toBe("Change rule");
    expect(off(button("Change rule"))).toBe(true);
    await pick(user, "Add a fallback", /^Claude 1/);
    await user.click(button("Change rule"));
    await waitFor(() => expect(title()).toBe("Routing"));
    expect(api.calls.filter((c) => /Rule$/.test(c.method)).map((c) => c.args[0])).toEqual([
      { type: "addRule", rule: { match: { label: "writing" }, use: uses("codex-1", "claude-1"), priority: 3 } },
      { type: "removeRule", id: 2 },
    ]);
    await waitFor(() => expect(lines()[0]).toBe("Label writing Codex 1 then Claude 1"));
  });

  it("for work that has one takes its place, and says so; one the form cannot make stays", async () => {
    const api = server([REST, WRITING, rule(5, { repo: "shop" }, [{ harness: "codex-1", model: "big" }])]);
    const { user } = await open(api);
    await user.click(button("+ Add rule"));
    await user.type(within(pane()).getByRole("textbox", { name: "Label" }), "writing");
    expect(pane().textContent).toContain("There is a rule for this: Codex 1. This one takes its place.");
    await pick(user, "What the rule is for", "Tasks on a repo");
    await user.type(within(pane()).getByRole("textbox", { name: "Repo" }), "shop");
    expect(pane().textContent).toContain("There is a rule for this: Codex 1 (big). This one goes first");
    await pick(user, "Choose a runtime", /^Claude 1/);
    await user.click(button("Add rule"));
    await waitFor(() => expect(title()).toBe("Routing"));
    expect(sent(api, "removeRule")).toEqual([]);
  });

  it("is removed after saying what takes over", async () => {
    const api = server();
    const { user } = await open(api);
    await menu(user, "Label writing", "Remove…");
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent).toContain("Remove the rule for tasks with label writing?");
    expect(dialog.textContent).toContain("everything else: Claude 1, then Codex 1");
    expect(sent(api, "removeRule")).toEqual([]);
    await user.click(within(dialog).getByRole("button", { name: "Remove rule" }));
    await waitFor(() => expect(sent(api, "removeRule")).toEqual([{ type: "removeRule", id: 2 }]));
    await waitFor(() => expect(lines()).toHaveLength(1));
  });
});

describe("a bot", () => {
  it("opens the choice Bots has, and says what the server tries and why", async () => {
    const api = server();
    const tuple = (runtime: string, status: string, more: object = {}) => ({ tuple: `desk/${runtime}`, node: "node:desk", runtime, entry: runtime, status, chosen: false, ...more });
    api.placements.set("bot:cos", { chosen: "desk/codex-1", plan: { allowed: ["node:desk"] }, tuples: [tuple("claude-1", "out", { why: "limited until 18:00" }), tuple("codex-1", "live", { chosen: true })], layers: { rule: { id: 3, match: { bot: "cos" }, use: uses("claude-1", "codex-1") } }, channel_rules: ["channel=telegram"] });
    api.placements.set("bot:cos:telegram", { chosen: "desk/codex-1", tuples: [tuple("codex-1", "live", { chosen: true })], layers: { rule: { id: 9, match: { channel: "telegram" }, use: uses("codex-1") } } });
    const { user } = await open(api);
    await user.click(button(/^cos/));
    const explain = await screen.findByTestId("routing-explain");
    await waitFor(() => expect(explain.textContent).toContain("Decided by cos's own choice."));
    expect([...explain.querySelectorAll("li")].map((l) => l.textContent)).toEqual(["Claude 1Limited until 18:00", "Codex 1ReadyNext"]);
    await user.click(button("Telegram"));
    await waitFor(() => expect(screen.getByTestId("routing-explain").textContent).toContain("Decided by the rule for every bot on Telegram."));

    await user.click(button(/^Runtime/));
    await user.click(within(pane()).getByRole("radio", { name: /^Codex 1/ }));
    await user.click(button("Change runtime"));
    await waitFor(() => expect(sent(api, "editBot")).toEqual([{ type: "editBot", bot: "cos", edit: { agent: "codex-1" } }]));
    await waitFor(() => expect(title()).toBe("cos"));
    await user.click(button("Routing"));
    expect(title()).toBe("Routing");
  });

  it("shows its other rules, and its own whole when it says more than two runtimes", async () => {
    const { user } = await open(server([REST, rule(3, { bot: "cos" }, uses("claude-1", "codex-1", "pi-1")), rule(5, { bot: "cos", channel: "telegram" }, uses("codex-1")), rule(6, { owner: "bot:cos" }, uses("codex-1"))]));
    await user.click(button(/^cos/));
    const list = await waitFor(() => within(pane()).getByRole("list", { name: "Rules for cos" }));
    expect([...list.querySelectorAll("li")].map((l) => l.dataset.rule)).toEqual(["3", "5", "6"]);
  });
});

describe("a task", () => {
  it("is found by number or title and explained by the server", async () => {
    const api = server();
    const task = (id: number, title: string) => api.tasks.set(id, { id, title, state: "pending", labels: [], repos: [], owner: "bot:cos", runs: 0, created_at: "2026-01-05T08:00:00Z", updated_at: "2026-01-05T08:00:00Z" } as never);
    task(41, "Write the spring letter");
    task(42, "Count the stock");
    api.placements.set("task:42", { chosen: null, plan: {}, tuples: [{ tuple: "desk/codex-1", node: "node:desk", runtime: "codex-1", entry: "codex-1", status: "full", chosen: false }], layers: { rule: { id: 1, match: {}, use: uses("codex-1") } }, unplaced: { then: "wait" } });
    const { user } = await open(api);
    await user.click(button(/^Check a task/));
    await waitFor(() => expect(pane().querySelectorAll("[data-task]")).toHaveLength(2));
    await user.type(within(pane()).getByRole("textbox", { name: "Task number or title" }), "stock{Enter}");
    await waitFor(() => expect(title()).toBe("Task #42"));
    await waitFor(() => expect(pane().textContent).toContain("Decided by the rule for every task that no other rule fits."));
    expect(pane().textContent).toContain("Count the stock");
    expect(pane().textContent).toContain("None of these can take it now, so it waits until one can.");
  });
});

describe("what stops an action", () => {
  it("offline the rules stay with their age, and nothing can be sent", async () => {
    const api = server();
    const { user } = await open(api);
    await act(async () => api.setConn({ status: "offline" }));
    await settle();
    expect(screen.getByTestId("routing-offline").textContent).toContain("last updated");
    expect(lines()).toHaveLength(2);
    await menu(user, "Label writing");
    for (const m of await screen.findAllByRole("menuitem")) expect(off(m)).toBe(true);
    await user.keyboard("{Escape}");
    expect(off(button("+ Add rule"))).toBe(true);
    // Reached another way, the page is there and its controls are off.
    await act(async () => requestSettings({ section: "routing", page: { k: "add" } }));
    await waitFor(() => expect(off(within(pane()).getByRole("combobox", { name: "What the rule is for" }))).toBe(true));
    expect(sent(api, "addRule")).toEqual([]);
  });

  it("a 403 turns off that action only, with a plain reason", async () => {
    const api = server();
    api.failing.set("removeRule", { status: 403, error: "forbidden: rule.remove" });
    const { user } = await open(api);
    await menu(user, "Label writing", "Remove…");
    const dialog = await screen.findByRole("alertdialog");
    await user.click(within(dialog).getByRole("button", { name: "Remove rule" }));
    await waitFor(() => expect(dialog.textContent).toContain("may not remove rules"));
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.getByTestId("routing-denied").textContent).toBe("The key this app signed in with may not remove rules."));
    await user.click(button("+ Add rule"));
    expect(screen.queryByTestId("routing-denied")).toBeNull();
    expect(off(within(pane()).getByRole("combobox", { name: "What the rule is for" }))).toBe(false);
  });

  it("an older server without the route: the action is not there", async () => {
    const api = server();
    api.missingRoutes.add("addRule");
    const { user } = await open(api);
    await user.click(button("+ Add rule"));
    await user.type(within(pane()).getByRole("textbox", { name: "Label" }), "video");
    await pick(user, "Choose a runtime", /^Claude 1/);
    await user.click(button("Add rule"));
    await waitFor(() => expect(within(pane()).queryByRole("button", { name: "Add rule" })).toBeNull());
    expect(pane().textContent).toContain("This server is too old for that.");
    await user.click(button("Routing"));
    expect(within(pane()).queryByRole("button", { name: "+ Add rule" })).toBeNull();
  });

  it("says in plain words why the server refused", () => {
    expect(plainRuleRefusal("runtime codex-1 has different harnesses across nodes; scope the rule to an owner or bot")).toBe("codex-1 is a different tool on each node, so one rule cannot name it for all of them.");
    expect(plainRuleRefusal("rule 4 not found")).toBe("This rule is not there any more.");
  });

  it("a bot driving the window may look, not press", async () => {
    const { user } = await open(server());
    const denied = { ok: false, error: { status: 403, code: "rc_denied" } };
    expect(clickControl({ command: "routing.manage" })).toMatchObject(denied);
    expect(clickControl({ command: "routing.view", label: "+ Add rule" })).not.toMatchObject(denied);
    await user.click(button("+ Add rule"));
    await pick(user, "Choose a runtime", /^Claude 1/);
    // On the form everything is the owner's, also the way back once something is chosen.
    const mine = [...pane().querySelectorAll<HTMLElement>("[data-command]")].map((e) => e.dataset.command);
    expect(mine).toContain("routing.manage");
    expect(mine).not.toContain("routing.view");
  });
});

describe("getting there", () => {
  it("from anywhere in the window, and from Cmd+K", async () => {
    const api = server();
    mountApp(api);
    await settle();
    await act(async () => requestSettings({ section: "routing", page: { k: "bot", name: "scout" } }));
    await waitFor(() => expect(title()).toBe("scout"));
    const ids = (q: string) => cmdkRoutingItems(q, api.bots).map((i) => i.label);
    expect(ids("add rule")).toEqual(["Add rule"]);
    expect(ids("check task")).toEqual(["Check what a task runs on"]);
    expect(ids("scout routing")).toEqual(["Routing of scout"]);
    expect(ids("scout")).toEqual([]);
  });
});
