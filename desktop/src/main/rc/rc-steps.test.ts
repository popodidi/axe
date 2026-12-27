/**
 * `axe rc run` in RcHost: the list is checked before anything changes, each
 * step passes the checks of a single command, and a run that stops says at
 * which step and why. Also the summary a new bot run starts with (`brief`).
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { RC_RUN_MAX_STEPS, rcEntries, type RcRequest, type RcUiCall, type RcUiReply } from "../../shared/rc";
import type { RcSettings } from "../../shared/profiles";
import { RcHost } from "./rc-host";

const owner = { principal: "owner", kind: "owner" as const, run: null };
const bot = (run: number) => ({ principal: "bot:cos", kind: "bot" as const, run });
const SUMMARY = { chat: { form: "side" }, canvas: null, over: null };
type Body = { done: number; of: number; steps: { step: number; what: string; result: Record<string, unknown> }[]; failed?: { step: number; what: string; code: string; message: string }; window?: unknown };

function setup(allowed: string[] = []) {
  const state: Record<string, unknown> = { "companion.form": "side", "companion.side": "right", "companion.width": 380 };
  const calls: RcUiCall[] = [];
  let panes = 0;
  /** Set by a test to hold or fail one call. */
  const hook: { on?: (c: RcUiCall) => Promise<RcUiReply> | undefined } = {};
  const ui = async (call: RcUiCall): Promise<RcUiReply> => {
    calls.push(call);
    const held = hook.on?.(call);
    if (held) return held;
    if (call.op === "read") return { ok: true, value: Object.fromEntries(call.paths.map((p) => [p, state[p]])) };
    if (call.op === "apply") return Object.assign(state, call.patch), { ok: true, value: { ...call.patch } };
    if (call.op === "window") return { ok: true, value: SUMMARY };
    if (call.op === "wait_pane") return { ok: true, value: { paneId: call.paneId, state: "ready" } };
    if (call.op === "act" && call.name === "workspace.pane.open") return { ok: true, value: { paneId: `pane_${++panes}`, nested: { list: ["x"] } }, undoWorkspace: { before: panes - 1 }, touchedPaneIds: [`pane_${panes}`] };
    return { ok: true, value: {} };
  };
  let rc: RcSettings = { enabled: true, allowedBots: allowed, mutedBots: [], screenshotAllowedBots: [] };
  const lines: (string | undefined)[] = [];
  const host: RcHost = new RcHost({
    ui,
    info: () => ({ client_id: "c1", name: "test-mac", app_version: "0.1.0" }),
    policy: { get: () => rc, set: (p) => (rc = { ...rc, ...p }) },
    onDriveChange: (v) => lines.push(v.lastChange ? `${v.lastChange.summary}${v.lastChange.step ? ` ${v.lastChange.step.n}/${v.lastChange.step.of}` : ""}` : undefined),
  });
  const run = (steps: unknown, actor: RcRequest["actor"] = owner, extra: Partial<RcRequest> = {}) => host.handle({ rid: 7, actor, verb: "run", body: { steps }, ...extra });
  const body = async (steps: unknown, actor?: RcRequest["actor"], extra?: Partial<RcRequest>) => {
    const r = await run(steps, actor, extra);
    expect(r).toMatchObject({ ok: true });
    return (r as { body: Body }).body;
  };
  return { host, state, calls, hook, run, body, lines, setPolicy: (p: Partial<RcSettings>) => ((rc = { ...rc, ...p }), host.onPolicyChanged()) };
}
const open = { do: "workspace.pane.open", args: { widget: "axe.pulse" } };
const changing = (calls: RcUiCall[]) => calls.filter((c) => c.op === "apply" || c.op === "act");
const tick = () => new Promise((r) => setTimeout(r, 5));

describe("a run of steps", () => {
  it("carries out each step, fills references and answers with the results and the window", async () => {
    const t = setup();
    const b = await t.body([{ set: { "companion.side": "left" } }, open, { do: "workspace.pane.configure", args: { paneId: "@2.paneId", config: { a: ["@2.nested.list.0"], b: "@1.state.companion.side" } } }, { wait: "@2.paneId", timeout_ms: 2000 }, { show: ["companion.width"] }]);
    expect(b).toMatchObject({ done: 5, of: 5, window: SUMMARY });
    expect(b.failed).toBeUndefined();
    expect(b.steps.map((s) => `${s.step} ${s.what}`)).toEqual(["1 set companion.side", "2 do workspace.pane.open", "3 do workspace.pane.configure", "4 wait @2.paneId", "5 show companion.width"]);
    expect(t.calls).toContainEqual({ op: "act", name: "workspace.pane.configure", args: { paneId: "pane_1", config: { a: ["x"], b: "left" } } });
    expect(t.calls).toContainEqual({ op: "wait_pane", paneId: "pane_1", timeoutMs: 2000 });
    // State only: not the manifest.
    expect(b.steps[4].result).toEqual({ state: { "companion.width": 380 } });
  });

  it("makes room for a pane under the full chat, and Undo gives the chat back", async () => {
    const t = setup(["cos"]);
    const full = () => (t.state["companion.form"] = "full");
    const single = (path: string, args: unknown) => t.host.handle({ rid: 8, actor: bot(1), verb: "do", path, body: args });
    full();
    await single("workspace.pane.open", { widget: "axe.pulse" });
    expect(t.state["companion.form"]).toBe("side");
    await t.host.undo(t.host.driveView().lastChange!.id);
    expect(t.state["companion.form"]).toBe("full");
    await single("workspace.batch", { ops: [{ op: "tab.create" }, { op: "pane.open", widget: "axe.pulse" }] });
    expect(t.state["companion.form"]).toBe("side");
    // Nothing new on the canvas, or nothing opened: the chat stays.
    full();
    await single("workspace.batch", { ops: [{ op: "tab.create" }] });
    t.hook.on = (c) => (c.op === "act" ? Promise.resolve({ ok: false, error: { status: 400, code: "rc_invalid", message: "no" } }) : undefined);
    await single("workspace.pane.open", { widget: "axe.pulse" });
    expect(t.state["companion.form"]).toBe("full");
    t.hook.on = undefined;
    await t.body([open, { set: { "companion.width": 420 } }], bot(1));
    expect(t.state["companion.form"]).toBe("side");
  });

  it("leaves the chat to a run that sets its form itself, before or after the pane", async () => {
    for (const steps of [[{ set: { "companion.form": "full" } }, open], [open, { set: { "companion.form": "full" } }]]) {
      const t = setup(["cos"]);
      t.state["companion.form"] = "full";
      await t.body(steps, bot(1));
      expect(t.calls.filter((c) => c.op === "apply")).toEqual([{ op: "apply", patch: { "companion.form": "full" } }]);
    }
  });

  it("tells each step in the window as it runs, then all of them in one line with one Undo", async () => {
    const t = setup(["cos"]);
    await t.body([{ set: { "companion.side": "left" } }, open, { set: { "companion.width": 420 } }], bot(1));
    expect(t.lines.filter((l, i) => l && l !== t.lines[i - 1])).toEqual(["moved the chat to the left 1/3", "opened Pulse 2/3", "made the chat 420 px wide 3/3", "made 3 changes"]);
    const last = t.host.driveView().lastChange!;
    expect(last).toMatchObject({ canUndo: true });
    expect(await t.host.undo(last.id)).toEqual({ ok: true, reverted: 3 });
    expect(t.state).toMatchObject({ "companion.side": "right", "companion.width": 380 });
    expect(t.calls).toContainEqual({ op: "restore_workspace", snapshot: { before: 0 } });
    expect(await t.host.undo(last.id)).toEqual({ ok: true, reverted: 0 });
  });

  it.each<[string, unknown, string]>([
    ["no list", undefined, "a list of at least one"],
    ["too many", Array.from({ length: RC_RUN_MAX_STEPS + 1 }, () => open), "at most 20 steps, not 21"],
    ["an unknown action", [open, { do: "workspace.pane.opne" }], "step 2 (do workspace.pane.opne): no action"],
    ["a bad value", [open, { set: { "companion.width": 5 } }], "step 2 (set companion.width): companion.width"],
    ["a bad value beside a reference", [open, { set: { "companion.width": 5, "workspace.focus": "@1.paneId" } }], "step 2"],
    ["a later step's result", [{ wait: "@2.paneId" }, open], "step 1 (wait @2.paneId): @2.paneId is not an earlier step"],
    ["two verbs", [{ set: { "companion.form": "side" }, do: "search.open" }], "step 1: name one of"],
    ["an unknown field", [{ wait: "p", timeout: 5 }], "step 1: wait takes no timeout"],
    ["a wait past the limit", [{ wait: "p", timeout_ms: 60_000 }], "step 1: timeout_ms is 100 to 20000"],
  ])("refuses the whole list with nothing changed: %s", async (_name, steps, message) => {
    const t = setup();
    const r = await t.run(steps);
    expect(r).toMatchObject({ ok: false, error: { message: expect.stringContaining(message) } });
    expect(t.calls).toEqual([]);
  });

  it("stops at the first step that fails, names it, and keeps what was done", async () => {
    const t = setup(["cos"]);
    t.hook.on = (c) => (c.op === "act" && c.name === "workspace.pane.close" ? Promise.resolve({ ok: false, error: { status: 400, code: "rc_invalid", message: "stale paneId" } }) : undefined);
    const b = await t.body([{ set: { "companion.side": "left" } }, { do: "workspace.pane.close", args: { paneId: "gone" } }, open], bot(1));
    expect(b).toMatchObject({ done: 1, of: 3, failed: { step: 2, what: "do workspace.pane.close", code: "rc_invalid", message: "stale paneId" }, window: SUMMARY });
    expect(t.state["companion.side"]).toBe("left");
    expect(changing(t.calls)).toHaveLength(2);
    // A field the earlier step did not return.
    expect(await t.body([open, { wait: "@1.tabId" }])).toMatchObject({ done: 1, failed: { step: 2, message: "@1.tabId: step 1 returned no tabId", hint: expect.stringContaining("paneId") } });
  });

  it("fails a wait for a pane that failed or stayed loading, and a run whose time is up", async () => {
    const t = setup();
    const answer = (value: unknown) => (t.hook.on = (c) => (c.op === "wait_pane" ? Promise.resolve({ ok: true, value }) : undefined));
    answer({ paneId: "p", state: "loading" });
    expect(await t.body([{ wait: "p", timeout_ms: 1500 }])).toMatchObject({ done: 0, failed: { code: "rc_not_ready", message: "pane p was still loading after 1.5 s" } });
    answer({ paneId: "p", state: "error", detail: "no such doc" });
    expect(await t.body([{ wait: "p" }])).toMatchObject({ failed: { code: "rc_not_ready", message: "pane p failed to load: no such doc" } });
    t.hook.on = (c) => (c.op === "act" ? new Promise(() => {}) : undefined);
    expect(await t.body([{ set: { "companion.side": "left" } }, open], owner, { timeout_ms: 100 })).toMatchObject({ done: 1, failed: { step: 2, code: "rc_timeout" } });
  });

  it("asks for each step under Allow once, and once under Allow this run", async () => {
    const t = setup();
    const going = t.body([{ set: { "companion.side": "left" } }, { set: { "companion.width": 420 } }, open], bot(1), { consent_timeout_ms: 5000 });
    await tick();
    expect(t.host.driveView().prompt).toMatchObject({ detail: 'Step 1 of 3: companion.side = "left"' });
    t.host.respondConsent(t.host.driveView().prompt!.id, "allow_once");
    await tick();
    expect(t.state).toMatchObject({ "companion.side": "left", "companion.width": 380 });
    expect(t.host.driveView().prompt).toMatchObject({ detail: "Step 2 of 3: companion.width = 420" });
    t.host.respondConsent(t.host.driveView().prompt!.id, "allow_run");
    expect(await going).toMatchObject({ done: 3, window: SUMMARY });

    const u = setup();
    const refused = u.body([open, open], bot(2), { consent_timeout_ms: 5000 });
    await tick();
    u.host.respondConsent(u.host.driveView().prompt!.id, "allow_once");
    await tick();
    u.host.respondConsent(u.host.driveView().prompt!.id, "deny");
    const b = await refused;
    expect(b).toMatchObject({ done: 1, failed: { step: 2, code: "rc_denied" } });
    expect(b.window).toBeUndefined();
    // Nobody answered: nothing ran.
    expect(await u.body([open], bot(3), { consent_timeout_ms: 20 })).toMatchObject({ done: 0, failed: { step: 1, code: "rc_consent_timeout" } });
  });

  it("refuses per step what a single command refuses a bot, a task run first of all", async () => {
    const t = setup(["cos"]);
    expect(await t.run([open], { principal: "agent", kind: "task", run: 4 })).toMatchObject({ ok: false, error: { code: "rc_denied" } });
    expect(await t.run([open, { show: ["companion.messages"] }], bot(1))).toMatchObject({ ok: false, error: { code: "rc_denied", message: expect.stringContaining("step 2") } });
    // Always allow does not cover screenshots, in a run either.
    expect(await t.body([open, { do: "workspace.screenshot", args: { target: "app" } }], bot(1))).toMatchObject({ done: 1, failed: { step: 2, code: "rc_consent_pending" } });
    expect(await t.body(Array.from({ length: 20 }, () => ({ set: { "companion.width": 400 } })), bot(1))).toMatchObject({ failed: { code: "rc_busy" } });
  });

  it.each<[string, (t: ReturnType<typeof setup>) => void, object]>([
    ["the owner takes over", (t) => void t.host.takeOver(), { code: "rc_ended", reason: "taken_over" }],
    ["remote control goes off", (t) => t.setPolicy({ enabled: false }), { code: "rc_ended", reason: "disabled" }],
    ["the bot is revoked", (t) => t.setPolicy({ allowedBots: [] }), { code: "rc_ended", reason: "revoked" }],
    ["the bot run ends", (t) => t.host.onRunEnded(1), { code: "rc_ended", reason: "run_ended" }],
    ["the caller goes away", (t) => void t.host.cancelRequest(7), { code: "rc_timeout" }],
  ])("stops at once, in the middle of a wait, when %s", async (_name, stop, failed) => {
    const t = setup(["cos"]);
    t.hook.on = (c) => (c.op === "wait_pane" ? new Promise(() => {}) : undefined);
    const going = t.body([open, { wait: "@1.paneId" }, open], bot(1));
    await tick();
    stop(t);
    const b = await going;
    expect(b).toMatchObject({ done: 1, failed: { step: 2, ...failed } });
    expect(changing(t.calls)).toHaveLength(1);
  });

  it("does not run a step while the owner is at the window", async () => {
    const t = setup(["cos"]);
    t.hook.on = (c) => (c.op === "wait_pane" ? (t.host.noteHumanInput(), undefined) : undefined);
    expect(await t.body([open, { wait: "@1.paneId" }, open], bot(1))).toMatchObject({ done: 2, failed: { step: 3, code: "rc_user_active", retry_after_ms: expect.any(Number) } });
  });
});

describe("taking control again", () => {
  it("a bot may after its own end, with what it was allowed; never after the owner took over", async () => {
    const t = setup();
    const end = () => t.host.handle({ rid: 1, actor: bot(1), verb: "end", body: {} });
    const set = () => t.host.handle({ rid: 1, actor: bot(1), verb: "set", body: { "companion.width": 400 } });
    await set();
    t.host.respondConsent(t.host.driveView().prompt!.id, "allow_run");
    expect(await set()).toMatchObject({ ok: true });
    await end();
    expect(t.host.driveView()).toMatchObject({ driver: null, watcher: null, prompt: null });
    expect(await set()).toMatchObject({ ok: true });
    expect(t.host.driveView().driver).toMatchObject({ run: 1, state: "driving" });
    t.host.takeOver();
    await end();
    expect(await set()).toMatchObject({ ok: false, error: { code: "rc_ended", reason: "taken_over" } });
  });

  it("a bot revoked, or shut out by Off, after it let go does not get it back", async () => {
    for (const p of [{ allowedBots: [] }, { enabled: false }]) {
      const t = setup(["cos"]);
      await t.body([open], bot(1));
      await t.host.handle({ rid: 1, actor: bot(1), verb: "end", body: {} });
      t.setPolicy(p);
      t.setPolicy({ enabled: true });
      expect(await t.host.handle({ rid: 1, actor: bot(1), verb: "show", body: {} })).toMatchObject({ ok: false, error: { code: "rc_ended" } });
    }
  });
});

describe("the window's summary for a new run", () => {
  it("goes only to an always-allowed bot, asks nobody and starts no lease", async () => {
    const t = setup(["cos"]);
    const brief = (actor: RcRequest["actor"]) => t.host.handle({ rid: 1, actor, verb: "brief", body: {} });
    expect(await brief(bot(1))).toEqual({ ok: true, body: { rev: 0, window: SUMMARY } });
    expect(await brief({ principal: "bot:ops", kind: "bot", run: 2 })).toMatchObject({ ok: false, error: { code: "rc_denied" } });
    expect(await brief({ principal: "agent", kind: "task", run: 3 })).toMatchObject({ ok: false, error: { code: "rc_denied" } });
    expect(t.host.driveView()).toMatchObject({ leases: [], watcher: null, prompt: null });
    t.setPolicy({ enabled: false });
    expect(await brief(bot(1))).toMatchObject({ ok: false });
    expect(t.calls).toEqual([{ op: "window" }]);
  });
});

it("the bots' cheat sheet names only paths, actions and arguments this app has", () => {
  const text = readFileSync(resolve(import.meta.dirname, "../../../../crates/axe-core/src/bot_protocol.md"), "utf8");
  const sheet = /## Axe Desktop remote control\n([\s\S]*?)<!-- end -->/.exec(text)![1];
  const entries = new Map(rcEntries().map((e) => [e.name, e]));
  const names = [...sheet.matchAll(/\b(?:companion|workspace|settings|search|ui|profile|rc)\.[a-z][\w.]*\w/g)].map((m) => m[0]);
  expect(names.length).toBeGreaterThan(15);
  for (const n of names) expect(entries.has(n) || [...entries.keys()].some((k) => k.startsWith(`${n}.`)), n).toBe(true);
  // `do ACTION key=value ...` in the examples and the table.
  for (const [, action, args] of sheet.matchAll(/`?do ([a-z][\w.]+)((?: [a-zA-Z]+=[^\s'`]+)*)/g)) {
    const known = Object.keys((entries.get(action)?.schema.properties ?? {}) as object);
    for (const [, k] of args.matchAll(/ ([a-zA-Z]+)=/g)) expect(known, `${action} ${k}`).toContain(k);
  }
});
