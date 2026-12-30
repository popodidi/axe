/**
 * `axe rc ask` in RcHost: one thing settles a question (a press, the ×, its
 * minute or the end of the bot's control), a pressed button's steps run only
 * under the lease it was asked with, and what is always the owner's has no
 * name here.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RcSettings } from "../../shared/profiles";
import { defineRc, ownerOnly, RC_ASK_GRACE_MS, RC_ASK_MS, rcEntries, type RcRequest, type RcResult, type RcUiCall, type RcUiReply } from "../../shared/rc";
import { RcHost } from "./rc-host";

const owner = { principal: "owner", kind: "owner" as const, run: null };
const bot = (run: number, name = "cos") => ({ principal: `bot:${name}`, kind: "bot" as const, run });
const LEFT = { set: { "companion.side": "left" } };
const ASK = { question: "Which side?", buttons: [{ id: "left", label: "Left", steps: [LEFT, { set: { "companion.width": 420 } }] }, { id: "no", label: "Leave it" }] };

function setup(policy: Partial<RcSettings> = { allowedBots: ["cos", "ops", "qa", "dev"] }, claim?: (rid: number, answer: Record<string, unknown>) => Promise<boolean>) {
  const state: Record<string, unknown> = { "companion.side": "right", "companion.width": 380 };
  const calls: RcUiCall[] = [];
  const hook: { on?: (c: RcUiCall) => Promise<RcUiReply> | undefined } = {};
  let rc: RcSettings = { enabled: true, allowedBots: [], mutedBots: [], screenshotAllowedBots: [], ...policy };
  const host = new RcHost({
    ui: async (call) => {
      calls.push(call);
      const held = hook.on?.(call);
      if (held) return held;
      if (call.op === "read") return { ok: true, value: Object.fromEntries(call.paths.map((p) => [p, state[p]])) };
      if (call.op === "apply") return Object.assign(state, call.patch), { ok: true, value: { ...call.patch } };
      return { ok: true, value: call.op === "window" ? { chat: { form: "side" } } : {} };
    },
    info: () => ({ client_id: "c1", name: "test-mac", app_version: "0.1.0" }),
    policy: { get: () => rc, set: (p) => (rc = { ...rc, ...p }) },
    claim,
  });
  let rid = 0;
  /** Asks, and waits until the question is up (or refused). */
  const ask = async (body: unknown = ASK, actor: RcRequest["actor"] = bot(1), extra: Partial<RcRequest> = {}) => {
    const q: { result?: RcResult; done: Promise<RcResult>; rid: number } = { rid: ++rid, done: null! };
    q.done = host.handle({ rid: q.rid, actor, verb: "ask", body, ...extra }).then((r) => (q.result = r));
    await vi.advanceTimersByTimeAsync(0);
    return q;
  };
  const shown = () => host.driveView().questions;
  return { host, state, calls, hook, ask, shown, setPolicy: (p: Partial<RcSettings>) => ((rc = { ...rc, ...p }), host.onPolicyChanged()) };
}
const applied = (calls: RcUiCall[]) => calls.filter((c) => c.op === "apply");

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe("a question", () => {
  it("waits for the owner and answers with the button, its text and the window", async () => {
    const t = setup();
    const q = await t.ask({ question: " Name it? ", buttons: [{ id: "ok", label: "Use this" }], text: { placeholder: "Name" }, at: "message-box" });
    expect(t.calls).toContainEqual({ op: "point", at: "message-box" });
    expect(t.shown()).toEqual([{ id: "rcq-1", bot: "cos", question: "Name it?", buttons: [{ id: "ok", label: "Use this" }], text: { placeholder: "Name" }, at: "message-box", state: "open", pressed: null, toChat: true }]);
    // The wait is no look at the window: the ring does not stay lit.
    expect(t.host.driveView().looking).toBe(false);
    expect(q.result).toBeUndefined();
    expect(t.host.answerQuestion("rcq-1", { button: "ok", text: "  Ops " })).toBe(true);
    expect(await q.done).toMatchObject({ ok: true, body: { answer: { button: "ok", label: "Use this", text: "Ops" }, window: { chat: { form: "side" } } } });
    expect(t.shown()).toEqual([]);
  });

  it("answers text alone, and refuses an empty or unknown answer", async () => {
    const t = setup();
    const q = await t.ask({ question: "What?", text: {} });
    expect(t.host.answerQuestion("rcq-1", { text: "  " })).toBe(false);
    expect(t.host.answerQuestion("rcq-1", { button: "x" })).toBe(false);
    expect(t.host.answerQuestion("rcq-1", { text: "this" })).toBe(true);
    expect(await q.done).toMatchObject({ body: { answer: { text: "this" } } });
  });

  it("runs a pressed button's steps with no prompt, one Undo for them all", async () => {
    const t = setup();
    const q = await t.ask();
    expect(applied(t.calls)).toEqual([]);
    t.host.answerQuestion("rcq-1", { button: "left" });
    expect(t.shown()).toMatchObject([{ state: "running", pressed: "left" }]);
    expect(await q.done).toMatchObject({ ok: true, body: { answer: { button: "left" }, steps: { done: 2, of: 2 } } });
    expect(t.state).toEqual({ "companion.side": "left", "companion.width": 420 });
    expect(t.host.driveView()).toMatchObject({ prompt: null, questions: [], lastChange: { summary: "made 2 changes", canUndo: true } });
  });

  it("goes to the chat after a minute, a little later while the owner types, but not for ever", async () => {
    const t = setup();
    const q = await t.ask();
    await vi.advanceTimersByTimeAsync(RC_ASK_MS - 1);
    expect(t.shown()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(await q.done).toEqual({ ok: true, body: { answer: null, unanswered: true } });

    const typed = await t.ask({ question: "What?", text: {} }, bot(1));
    for (let s = 0; s < RC_ASK_MS + RC_ASK_GRACE_MS - 5000; s += 5000) {
      await vi.advanceTimersByTimeAsync(5000);
      t.host.questionTyping("rcq-2");
    }
    expect(typed.result).toBeUndefined();
    await vi.advanceTimersByTimeAsync(5000);
    expect(typed.result).toMatchObject({ body: { unanswered: true } });
  });

  it("counts exactly one answer when a press and the move to the chat meet", async () => {
    // The minute first: the press that follows in the same moment is refused, and runs nothing.
    const late = setup();
    const a = await late.ask();
    vi.advanceTimersByTime(RC_ASK_MS);
    expect(late.host.answerQuestion("rcq-1", { button: "left" })).toBe(false);
    expect(await a.done).toMatchObject({ body: { unanswered: true } });
    expect(applied(late.calls)).toEqual([]);

    // The press first: the minute that ends while its steps run moves nothing.
    const early = setup();
    const b = await early.ask();
    vi.advanceTimersByTime(RC_ASK_MS - 1);
    expect(early.host.answerQuestion("rcq-1", { button: "left" })).toBe(true);
    expect(early.host.answerQuestion("rcq-1", { button: "no" })).toBe(false);
    vi.advanceTimersByTime(1);
    expect(await b.done).toMatchObject({ body: { answer: { button: "left" }, steps: { done: 2 } } });
  });

  it("runs a button's steps only once the server counted the press", async () => {
    let settle!: (ok: boolean) => void;
    const claims: unknown[] = [];
    const t = setup(undefined, (rid, answer) => (claims.push({ rid, answer }), new Promise((r) => (settle = r))));
    // The connection is gone and nobody noticed yet: the server has moved the question to the chat.
    const lost = await t.ask();
    t.host.answerQuestion("rcq-1", { button: "left" });
    await vi.advanceTimersByTimeAsync(100);
    expect(claims).toEqual([{ rid: 1, answer: { button: "left", label: "Left" } }]);
    expect(applied(t.calls)).toEqual([]);
    settle(false);
    expect(await lost.done).toMatchObject({ ok: false, error: { code: "rc_offline" } });
    expect(applied(t.calls)).toEqual([]);
    expect(t.calls.at(-1)).toMatchObject({ op: "act", name: "ui.toast", args: { text: expect.stringContaining("nothing was changed") } });

    const live = await t.ask();
    t.host.answerQuestion("rcq-2", { button: "left" });
    await vi.advanceTimersByTimeAsync(0);
    settle(true);
    expect(await live.done).toMatchObject({ body: { answer: { button: "left" }, steps: { done: 2 } } });
  });

  it("can always be dismissed, also while its steps run", async () => {
    const t = setup();
    const q = await t.ask();
    expect(t.host.answerQuestion("rcq-1", null)).toBe(true);
    expect(await q.done).toMatchObject({ body: { answer: null, dismissed: true } });
    const r = await t.ask();
    t.host.answerQuestion("rcq-2", { button: "left" });
    t.host.answerQuestion("rcq-2", null);
    expect(t.shown()).toEqual([]);
    expect(await r.done).toMatchObject({ body: { answer: { button: "left" }, steps: { done: 2 } } });
  });

  it("keeps one question per bot, and three in all", async () => {
    const t = setup();
    await t.ask();
    expect((await t.ask(ASK, bot(2))).result).toMatchObject({ ok: false, error: { status: 409, code: "rc_question_open" } });
    await t.ask(ASK, bot(3, "ops"));
    await t.ask(ASK, bot(4, "qa"));
    expect((await t.ask(ASK, bot(5, "dev"))).result).toMatchObject({ ok: false, error: { code: "rc_busy" } });
    expect(t.shown().map((q) => q.bot)).toEqual(["cos", "ops", "qa"]);
  });
});

describe("a question's buttons and the bot's permission", () => {
  it.each<[string, unknown, string]>([
    ["no question", { buttons: [{ id: "a", label: "A" }] }, "question: one line"],
    ["two lines", { question: "a\nb", text: {} }, "question: one line"],
    ["nothing to answer with", { question: "Well?" }, "needs a button or a text field"],
    ["five buttons", { question: "?", buttons: [1, 2, 3, 4, 5].map((n) => ({ id: `${n}`, label: `${n}` })) }, "at most 4 buttons, not 5"],
    ["one id twice", { question: "?", buttons: [{ id: "a", label: "A" }, { id: "a", label: "B" }] }, "two buttons have the id a"],
    ["an unknown place", { ...ASK, at: "dock" }, "at: no target dock"],
    ["an unknown field", { ...ASK, title: "System" }, "ask takes no title"],
    ["a bad step", { question: "?", buttons: [{ id: "a", label: "Wide", steps: [LEFT, { set: { "companion.width": 5 } }] }] }, "button Wide: step 2 (set companion.width)"],
    ["a step that is the owner's", { question: "?", buttons: [{ id: "a", label: "Send", steps: [{ do: "chat.send" }] }] }, "sending a message as the owner is always the owner's"],
  ])("refuses it before anyone is asked: %s", async (_name, body, message) => {
    const t = setup({ allowedBots: [] });
    const q = await t.ask(body, bot(1), { consent_timeout_ms: 5000 });
    expect(q.result).toMatchObject({ ok: false, error: { message: expect.stringContaining(message) } });
    expect(t.host.driveView()).toMatchObject({ prompt: null, questions: [] });
  });

  it("refuses a step that needs a permission the bot does not have", async () => {
    const t = setup();
    const q = await t.ask({ question: "?", buttons: [{ id: "a", label: "Shoot", steps: [{ do: "workspace.screenshot", args: { target: "app" } }] }] });
    expect(q.result).toMatchObject({ ok: false, error: { code: "rc_denied", message: expect.stringContaining("needs the screenshot permission first") } });
  });

  it("allowed once, asks the question but runs no steps", async () => {
    const t = setup({ allowedBots: [] });
    const q = await t.ask(ASK, bot(1), { consent_timeout_ms: 5000 });
    expect(t.host.driveView()).toMatchObject({ prompt: { detail: "Ask you: Which side?" }, questions: [] });
    t.host.respondConsent(t.host.driveView().prompt!.id, "allow_once");
    await vi.advanceTimersByTimeAsync(0);
    t.host.answerQuestion("rcq-1", { button: "left" });
    const r = (await q.done) as { body: Record<string, unknown> };
    expect(r.body).toMatchObject({ answer: { button: "left" }, steps: { done: 0, of: 2, failed: { code: "rc_denied" } } });
    expect(r.body.window).toBeUndefined();
    expect(applied(t.calls)).toEqual([]);
  });

  it.each<[string, (t: ReturnType<typeof setup>, rid: number) => void, string]>([
    ["revoked", (t) => t.setPolicy({ allowedBots: [] }), "rc_ended"],
    ["Remote control off", (t) => t.setPolicy({ enabled: false }), "rc_ended"],
    ["taken over", (t) => void t.host.takeOver(), "rc_ended"],
    ["the run ended", (t) => t.host.onRunEnded(1), "rc_ended"],
    ["the server gone", (t) => t.host.onDisconnect(), "rc_ended"],
    ["the caller gone", (t, rid) => void t.host.cancelRequest(rid), "rc_timeout"],
  ])("closes the question and never runs its steps: %s", async (_name, end, code) => {
    const t = setup();
    const q = await t.ask();
    end(t, q.rid);
    expect(t.shown()).toEqual([]);
    expect(t.host.answerQuestion("rcq-1", { button: "left" })).toBe(false);
    expect(await q.done).toMatchObject({ ok: false, error: { code } });
    expect(applied(t.calls)).toEqual([]);
  });

  it("stops at the step where the permission is taken away, and tells the window", async () => {
    const t = setup();
    const q = await t.ask();
    t.hook.on = (c) => (c.op === "apply" && "companion.side" in c.patch ? (t.setPolicy({ allowedBots: [] }), Promise.resolve({ ok: true, value: c.patch })) : undefined);
    t.host.answerQuestion("rcq-1", { button: "left" });
    expect(await q.done).toMatchObject({ ok: true, body: { answer: { button: "left" }, steps: { of: 2, failed: { code: "rc_ended" } } } });
    expect(applied(t.calls)).toHaveLength(1);
    expect(t.calls).toContainEqual({ op: "act", name: "ui.toast", args: { text: expect.stringContaining("Left: ") } });
  });

  it("does not carry a refused owner's press into a pause, and refuses while another bot drives", async () => {
    const t = setup();
    await t.host.handle({ rid: 50, actor: bot(1), verb: "set", body: { "companion.width": 400 } });
    const q = await t.ask();
    t.host.noteHumanInput();
    t.host.answerQuestion("rcq-1", { button: "left" });
    expect(await q.done).toMatchObject({ body: { steps: { done: 2 } } });

    const u = setup();
    const v = await u.ask();
    await u.host.handle({ rid: 51, actor: bot(2, "ops"), verb: "set", body: { "companion.width": 400 } });
    u.host.answerQuestion("rcq-1", { button: "left" });
    expect(await v.done).toMatchObject({ body: { steps: { done: 0, failed: { code: "rc_in_use" } } } });
  });

  it("gives the owner's own question no chat to go to", async () => {
    const t = setup();
    const q = await t.ask(ASK, owner);
    expect(t.shown()).toMatchObject([{ bot: null, toChat: false }]);
    t.host.answerQuestion("rcq-1", { button: "left" });
    expect(await q.done).toMatchObject({ body: { steps: { done: 2 } } });
  });
});

describe("always the owner's", () => {
  const OWNERS: [string, string][] = [
    ["chat.send", "sending a message as the owner"],
    ["chat.message.sendNow", "sending a message as the owner"],
    ["chat.button.press", "sending a message as the owner"],
    ["form.submit", "sending a message as the owner"],
    ["settings.password", "passwords and sealed forms"],
    ["form.sealed", "passwords and sealed forms"],
    ["rc.allow", "remote control's own permissions"],
    ["settings.remote.enabled", "remote control's own permissions"],
    ["settings.privacy.reports", "privacy choices"],
    ["settings.telemetry", "privacy choices"],
    ["chat.delete", "deleting"],
    ["chat.archive", "deleting"],
    ["settings.updates.install", "installing updates"],
    ["profile.switch", "switching the profile"],
    ["window.close", "closing the window"],
    ["chat.rename", "renaming in the window"],
    ["bot.create", "changing a bot"],
    ["bot.set", "changing a bot"],
    ["bot.edit", "changing a bot"],
    ["bot.pause", "changing a bot"],
    ["bot.resume", "changing a bot"],
    ["bot.stop", "changing a bot"],
    ["bot.reset", "changing a bot"],
    ["bot.move", "changing a bot"],
    ["bot.rename", "changing a bot"],
    ["bot.archive", "changing a bot"],
    ["bot.unarchive", "changing a bot"],
    ["bot.runtime", "changing a bot"],
    ["bot.backup", "changing a bot"],
    ["bot.node", "changing a bot"],
    ["bot.identity", "changing a bot"],
    ["bot.conduct", "changing a bot"],
    ["bot.label", "changing a bot"],
    ["bot.repos", "changing a bot"],
    ["bot.nudge", "changing a bot"],
    ["bot.telegram.connect", "changing a bot"],
    ["bot.telegram.pair", "changing a bot"],
    ["bot.telegram.token", "changing a bot"],
    ["bot.telegram.set", "changing a bot"],
    ["bot.telegram.disconnect", "changing a bot"],
    ["bot.telegram.resetOwner", "changing a bot"],
    ["runtime.add", "changing a runtime"],
    ["runtime.install", "changing a runtime"],
    ["runtime.login", "changing a runtime"],
    ["runtime.check", "changing a runtime"],
    ["runtime.retry", "changing a runtime"],
    ["runtime.switch", "changing a runtime"],
    ["runtime.upgrade", "changing a runtime"],
    ["runtime.name", "changing a runtime"],
    ["runtime.rename", "changing a runtime"],
    ["runtime.remove", "changing a runtime"],
    ["runtime.cancel", "changing a runtime"],
    ["node.add", "changing a node"],
    ["node.addNode", "changing a node"],
    ["node.join", "changing a node"],
    ["node.joinCode", "changing a node"],
    ["node.code", "changing a node"],
    ["node.drain", "changing a node"],
    ["node.undrain", "changing a node"],
    ["node.migrate", "changing a node"],
    ["node.moveBots", "changing a node"],
    ["node.set", "changing a node"],
    ["node.labels", "changing a node"],
    ["node.key", "changing a node"],
    ["node.rotate", "changing a node"],
    ["node.rotateKey", "changing a node"],
    ["node.reconcile", "changing a node"],
    ["node.fix", "changing a node"],
    ["node.remove", "changing a node"],
    ["node.start", "changing a node"],
    ["node.stop", "changing a node"],
    ["node.speech", "changing a node"],
    ["node.speech.install", "changing a node"],
    ["node.speech.cancel", "changing a node"],
    ["node.speech.remove", "changing a node"],
    ["node.stt", "changing a node"],
    ["rule.add", "changing a rule"],
    ["rule.addRule", "changing a rule"],
    ["rule.save", "changing a rule"],
    ["rule.change", "changing a rule"],
    ["rule.replace", "changing a rule"],
    ["rule.order", "changing a rule"],
    ["rule.rm", "changing a rule"],
    ["rule.remove", "changing a rule"],
    ["routing.add", "changing a rule"],
    ["routing.change", "changing a rule"],
    ["routing.remove", "changing a rule"],
  ];
  it.each(OWNERS)("refuses %s by name, to a bot and in steps, and it cannot be declared", async (name, what) => {
    expect(ownerOnly(name)).toBe(what);
    const t = setup();
    for (const verb of ["do", "set"] as const) {
      const r = await t.host.handle(verb === "do" ? { rid: 1, actor: bot(1), verb, path: name, body: {} } : { rid: 1, actor: bot(1), verb, body: { [name]: true } });
      expect(r).toMatchObject({ ok: false, error: { status: 403, code: "rc_denied", message: `${name}: ${what} is always the owner's` } });
    }
    expect(await t.host.handle({ rid: 1, actor: bot(1), verb: "run", body: { steps: [{ do: name }] } })).toMatchObject({ ok: false, error: { code: "rc_denied" } });
    expect(t.calls).toEqual([]);
    expect(() => defineRc({ name, action: true, kind: "write", scope: "view", summary: "x", schema: {} })).toThrow("always the owner's");
  });

  it("has nothing in the manifest that is the owner's", () => {
    const all = rcEntries();
    expect(all.length).toBeGreaterThan(20);
    expect(all.filter((e) => ownerOnly(e.name))).toEqual([]);
    expect(all.find((e) => e.name === "profile.active")!.kind).toBe("read");
    expect(all.find((e) => e.name === "rc.leases")!.kind).toBe("read");
  });
});
