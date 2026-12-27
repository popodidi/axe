/**
 * Remote control on Desktop's side: RcHost validates and answers relayed
 * requests (only the owner's are applied), RcUiChannel carries them to the
 * window and back, and the real bridge on a real `ws` server opens with
 * `?rc=1` only on a server with capability `rc`, registers with
 * `rc_hello` and answers each `rc_req` with `rc_res`.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import { RC_IDLE_TIMEOUT_MS, RC_LOOK_MS, rcEntries, type RcRequest, type RcUiCall, type RcUiReply } from "../../shared/rc";
import { ClientBridge, type WsLike } from "../client/client-bridge";
import { RcHost } from "./rc-host";
import { RcUiChannel } from "./rc-ui-channel";

const owner = { principal: "owner", kind: "owner" as const, run: null };
const info = () => ({ client_id: "c1", name: "test-mac", profile: "Home", app_version: "0.1.0" });

const SUMMARY = { chat: { form: "full" }, canvas: null, over: null };

/** A window holding the companion's state, answering like renderer/rc-ui.ts. */
function window() {
  const state: Record<string, unknown> = {
    "companion.form": "full",
    "companion.side": "right",
    "companion.width": 380,
    "companion.messages": { chatId: 1, threadId: null },
  };
  const calls: RcUiCall[] = [];
  const ui = async (call: RcUiCall): Promise<RcUiReply> => {
    calls.push(call);
    if (call.op === "window") return { ok: true, value: SUMMARY };
    if (call.op === "read") return { ok: true, value: Object.fromEntries(call.paths.filter((p) => p in state).map((p) => [p, state[p]])) };
    if (call.op === "apply") {
      Object.assign(state, call.patch);
      return { ok: true, value: Object.fromEntries(Object.keys(call.patch).map((p) => [p, state[p]])) };
    }
    return { ok: true, value: {} };
  };
  return { state, calls, ui };
}

function fakeTimers() {
  let nowMs = 1_700_000_000_000;
  const list: { id: number; at: number; fn: () => void; ms: number; cleared: boolean }[] = [];
  let nextId = 1;
  const timers = {
    setTimeout: (fn: () => void, ms: number) => {
      const t = { id: nextId++, at: nowMs + ms, fn, ms, cleared: false };
      list.push(t);
      return t;
    },
    clearTimeout: (h: unknown) => {
      (h as { cleared: boolean }).cleared = true;
    },
  };
  const advance = (ms: number) => {
    nowMs += ms;
    while (true) {
      const due = list
        .filter((t) => !t.cleared && t.at <= nowMs)
        .sort((a, b) => a.at - b.at || a.id - b.id)[0];
      if (!due) break;
      due.cleared = true;
      due.fn();
    }
  };
  return { timers, now: () => nowMs, advance, pending: list };
}

const req = (verb: RcRequest["verb"], body: unknown, extra: Partial<RcRequest> = {}): RcRequest => ({ rid: 1, actor: owner, verb, body, ...extra });

describe("RcHost", () => {
  it("shows the companion paths with their schemas, state and a stable schema_rev", async () => {
    const w = window();
    const host = new RcHost({ ui: w.ui, info });
    const r = await host.handle(req("show", {}));
    expect(r.ok).toBe(true);
    const body = (r as { body: { manifest: { name: string }[]; state: Record<string, unknown>; schema_rev: string; client: unknown } }).body;
    expect(body.manifest.map((e) => e.name)).toEqual([
      "chat.draft",
      "chat.open",
      "chat.threadFocus",
      "chat.threadWidth",
      "companion.form",
      "companion.messages",
      "companion.side",
      "companion.width",
      "profile.active",
      "rc.leases",
      "search.open",
      "settings.appIcon",
      "settings.close",
      "settings.notifications.badge",
      "settings.notifications.mute",
      "settings.notifications.preview",
      "settings.notifications.quietWhenViewing",
      "settings.notifications.sound",
      "settings.open",
      "settings.rules.axe",
      "settings.rules.botChats",
      "settings.rules.bots",
      "settings.rules.chats",
      "settings.rules.doneTasks",
      "settings.rules.escalations",
      "settings.rules.newTasks",
      "settings.rules.routineFailures",
      "settings.rules.serverNotices",
      "settings.rules.serviceFailures",
      "settings.rules.telegram",
      "settings.rules.telegramBot",
      "settings.rules.telegramDelay",
      "settings.theme",
      "settings.updates",
      "settings.updates.check",
      "settings.voice.download",
      "settings.voice.language",
      "settings.voice.microphone",
      "settings.voice.model",
      "settings.voice.models",
      "sidebar.open",
      "sidebar.width",
      "ui.back",
      "ui.click",
      "ui.controls",
      "ui.highlight",
      "ui.preview",
      "ui.toast",
      "window.fullScreen",
      "window.size",
      "workspace.batch",
      "workspace.focus",
      "workspace.layout",
      "workspace.layouts",
      "workspace.layouts.open",
      "workspace.layouts.save",
      "workspace.pane.close",
      "workspace.pane.configure",
      "workspace.pane.inspect",
      "workspace.pane.move",
      "workspace.pane.navigate",
      "workspace.pane.open",
      "workspace.pane.resize",
      "workspace.pane.split",
      "workspace.pane.window",
      "workspace.redo",
      "workspace.screenshot",
      "workspace.tab.close",
      "workspace.tab.create",
      "workspace.tab.move",
      "workspace.tab.rename",
      "workspace.tab.select",
      "workspace.tabRail.collapsed",
      "workspace.tabRail.placement",
      "workspace.undo",
      "workspace.zoom",
    ]);
    expect(body.state).toEqual({
      "companion.form": "full",
      "companion.messages": { chatId: 1, threadId: null },
      "companion.side": "right",
      "companion.width": 380,
      "profile.active": "Home",
      "rc.leases": [],
      "settings.appIcon": null,
      "settings.notifications.badge": true,
      "settings.notifications.mute": "off",
      "settings.notifications.preview": true,
      "settings.notifications.quietWhenViewing": true,
      "settings.notifications.sound": "silent",
      "settings.theme": "system",
    });
    expect(body.client).toEqual(info());
    expect(body.schema_rev).toMatch(/^[0-9a-f]{12}$/);
    expect(new RcHost({ ui: w.ui, info }).schemaRev).toBe(body.schema_rev);
    // A prefix narrows it; an unknown one names the nearest.
    const narrowed = await host.handle(req("show", { paths: ["companion.side"] }));
    expect((narrowed as { body: { manifest: unknown[] } }).body.manifest).toHaveLength(1);
    const unknown = await host.handle(req("show", { paths: ["companion.sid"] }));
    expect(unknown).toMatchObject({ ok: false, error: { status: 404, code: "rc_unknown" } });
    expect((unknown as { error: { hint: string } }).error.hint).toContain("companion.side");
  });

  it("validates every value before the window sees it, then applies the patch", async () => {
    const w = window();
    const host = new RcHost({ ui: w.ui, info });
    expect(await host.handle(req("set", { "companion.form": "sideways" }))).toMatchObject({
      ok: false,
      error: { status: 400, code: "rc_invalid", message: expect.stringContaining("hidden, full, side") },
    });
    expect(await host.handle(req("set", { "companion.form": "focus" }))).toMatchObject({
      ok: false,
      error: { status: 400, code: "rc_invalid", message: expect.stringContaining("hidden, full, side") },
    });
    expect(await host.handle(req("set", { "companion.form": "card" }))).toMatchObject({
      ok: false,
      error: { status: 400, code: "rc_invalid", message: expect.stringContaining("hidden, full, side") },
    });
    expect(await host.handle(req("set", { "companion.width": 900 }))).toMatchObject({ ok: false, error: { code: "rc_invalid" } });
    expect(await host.handle(req("set", { "companion.width": 400.5 }))).toMatchObject({ ok: false, error: { code: "rc_invalid" } });
    expect(await host.handle(req("set", { "companion.color": "red" }))).toMatchObject({ ok: false, error: { code: "rc_unknown" } });
    expect(await host.handle(req("set", { "search.open": {} }))).toMatchObject({ ok: false, error: { code: "rc_unknown" } });
    expect(await host.handle(req("set", {}))).toMatchObject({ ok: false, error: { code: "rc_invalid" } });
    expect(w.calls).toEqual([]);
    const r = await host.handle(req("set", { "companion.form": "side", "companion.width": 420 }));
    expect(r).toEqual({ ok: true, body: { state: { "companion.form": "side", "companion.width": 420 }, changed: "opened the chat at the side; made the chat 420 px wide", rev: 1, window: SUMMARY } });
    expect(w.state["companion.form"]).toBe("side");
  });

  it("runs an action with valid arguments only", async () => {
    const w = window();
    const host = new RcHost({ ui: w.ui, info });
    expect(await host.handle(req("do", {}, { path: "search.open" }))).toEqual({ ok: true, body: { changed: "opened search", rev: 0, window: SUMMARY } });
    expect(await host.handle(req("do", { query: 1 }, { path: "search.open" }))).toMatchObject({ ok: false, error: { code: "rc_invalid" } });
    expect(await host.handle(req("do", {}, { path: "search.close" }))).toMatchObject({ ok: false, error: { code: "rc_unknown", hint: expect.stringContaining("search.open") } });
    expect(w.calls).toEqual([{ op: "act", name: "search.open", args: {} }, { op: "window" }]);
  });

  it("denies task, other and non-run bot credentials; prompts consented bot runs without leaking state", async () => {
    const w = window();
    const host = new RcHost({ ui: w.ui, info });
    for (const actor of [
      { principal: "agent", kind: "task" as const, run: 8 },
      { principal: "ops", kind: "other" as const, run: null },
      { principal: "bot:cos", kind: "bot" as const, run: null },
    ]) {
      expect(await host.handle({ rid: 1, actor, verb: "show", body: {} })).toMatchObject({ ok: false, error: { status: 403, code: "rc_denied" } });
      expect(await host.handle({ rid: 1, actor, verb: "set", body: { "companion.form": "hidden" } })).toMatchObject({ ok: false, error: { code: "rc_denied" } });
    }
    // Explicit private read is denied BEFORE opening any consent prompt (no junk prompt, no leak).
    const botRun = { principal: "bot:cos", kind: "bot" as const, run: 7 };
    expect(await host.handle({ rid: 2, actor: botRun, verb: "show", body: { paths: ["companion.messages"] } })).toMatchObject({
      ok: false,
      error: { status: 403, code: "rc_denied" },
    });
    expect(host.driveView().prompt).toBeNull();
    // First permitted bot run call opens consent without touching the window.
    expect(await host.handle({ rid: 3, actor: botRun, verb: "show", body: { paths: ["companion.form"] } })).toMatchObject({
      ok: false,
      error: { status: 409, code: "rc_consent_pending" },
    });
    expect(w.calls).toEqual([]);
    expect(host.driveView().prompt).toMatchObject({ kind: "request", bot: "cos", run: 7 });
  });

  it("answers rc_unavailable with no window, or one that does not answer", async () => {
    const none = new RcUiChannel(() => false);
    const host = new RcHost({ ui: (c) => none.call(c), info });
    expect(await host.handle(req("show", {}))).toMatchObject({ ok: false, error: { status: 409, code: "rc_unavailable" } });
    const silent = new RcUiChannel(() => true, undefined, 20);
    expect(await new RcHost({ ui: (c) => silent.call(c), info }).handle(req("set", { "companion.form": "hidden" }))).toMatchObject({
      ok: false,
      error: { code: "rc_unavailable" },
    });
    // A window answers by call id; a late answer is dropped.
    const sent: [number, RcUiCall][] = [];
    const ch = new RcUiChannel((id, call) => (sent.push([id, call]), true));
    const p = ch.call({ op: "read", paths: ["companion.form"] })!;
    ch.reply(sent[0][0] + 1, { ok: true, value: "wrong" });
    ch.reply(sent[0][0], { ok: true, value: { "companion.form": "full" } });
    expect(await p).toEqual({ ok: true, value: { "companion.form": "full" } });
  });

  it("declares each name once", () => {
    const names = rcEntries().map((e) => e.name);
    expect(new Set(names).size).toBe(names.length);
  });

  it("watches state with initial snapshot, path filtering, ordered revisions and 50 ms coalescing", async () => {
    const w = window();
    const pendingTimers: { id: number; fn: () => void; ms: number; cleared: boolean }[] = [];
    let nextTimer = 1;
    const timers = {
      setTimeout: (fn: () => void, ms: number) => {
        const t = { id: nextTimer++, fn, ms, cleared: false };
        pendingTimers.push(t);
        return t;
      },
      clearTimeout: (h: unknown) => {
        (h as { cleared: boolean }).cleared = true;
      },
    };
    const host = new RcHost({ ui: w.ui, info, timers, coalesceMs: 50 });
    const allEvs: unknown[] = [];
    const formEvs: unknown[] = [];
    await host.watch({ sid: 1, actor: owner, paths: [] }, (ev) => allEvs.push(ev));
    await host.watch({ sid: 2, actor: owner, paths: ["companion.form"] }, (ev) => formEvs.push(ev));
    expect(host.watchCount).toBe(2);
    expect(allEvs).toEqual([
      {
        type: "snapshot",
        rev: 0,
        state: {
          "companion.form": "full",
          "companion.messages": { chatId: 1, threadId: null },
          "companion.side": "right",
          "companion.width": 380,
          "profile.active": "Home",
          "rc.leases": [],
          "settings.appIcon": null,
          "settings.notifications.badge": true,
          "settings.notifications.mute": "off",
          "settings.notifications.preview": true,
          "settings.notifications.quietWhenViewing": true,
          "settings.notifications.sound": "silent",
          "settings.theme": "system",
        },
      },
    ]);
    expect(formEvs).toEqual([{ type: "snapshot", rev: 0, state: { "companion.form": "full" } }]);

    // Rapid changes within one 50 ms window coalesce into a single patch per watcher.
    await host.handle(req("set", { "companion.form": "hidden" }));
    host.notify({ "companion.form": "side", "companion.width": 440 });
    // Duplicate notify of the same value does not bump rev or emit noise.
    host.notify({ "companion.form": "side", "companion.width": 440 });
    // The rest ends the line in the window about this change.
    expect(pendingTimers.filter((t) => !t.cleared && t.ms !== 50).map((t) => t.ms)).toEqual([10_000]);
    for (const t of pendingTimers.splice(0)) if (!t.cleared) t.fn();

    expect(allEvs[1]).toEqual({ type: "patch", rev: 2, patch: { "companion.form": "side", "companion.width": 440 } });
    expect(formEvs[1]).toEqual({ type: "patch", rev: 2, patch: { "companion.form": "side" } });

    // Changing only companion.width notifies the all-path watcher, not the form-only watcher.
    host.notify({ "companion.width": 460 });
    for (const t of pendingTimers.splice(0)) if (!t.cleared) t.fn();
    expect(allEvs).toHaveLength(3);
    expect(allEvs[2]).toEqual({ type: "patch", rev: 3, patch: { "companion.width": 460 } });
    expect(formEvs).toHaveLength(2);

    // Unwatching cancels pending coalesce timers and stops delivery.
    host.notify({ "companion.form": "hidden" });
    host.unwatch(2);
    expect(host.watchCount).toBe(1);
    for (const t of pendingTimers.splice(0)) if (!t.cleared) t.fn();
    expect(formEvs).toHaveLength(2);
    expect(allEvs[3]).toEqual({ type: "patch", rev: 4, patch: { "companion.form": "hidden" } });

    host.unwatchAll();
    expect(host.watchCount).toBe(0);
  });

  it("reads a group for a bot without its private entry", async () => {
    const w = window();
    const host = new RcHost({ ui: w.ui, info });
    const bot = { principal: "bot:cos", kind: "bot" as const, run: 9 };
    // A group with a private entry in it asks like any other read.
    expect(await host.handle({ rid: 1, actor: bot, verb: "show", body: { paths: ["companion"] } })).toMatchObject({ ok: false, error: { code: "rc_consent_pending" } });
    expect(host.respondConsent(host.driveView().prompt!.id, "allow_run")).toBe(true);
    const shown = await host.handle({ rid: 2, actor: bot, verb: "show", body: { paths: ["companion"] } });
    const state = (shown as { body: { state: Record<string, unknown> } }).body.state;
    expect(state).toHaveProperty(["companion.form"]);
    expect(state).not.toHaveProperty(["companion.messages"]);
    const evs: { type: string; state?: object }[] = [];
    await host.watch({ sid: 1, actor: bot, paths: ["companion"] }, (ev) => evs.push(ev as (typeof evs)[number]));
    expect(evs[0]).toMatchObject({ type: "snapshot" });
    expect(evs[0].state).not.toHaveProperty(["companion.messages"]);
    // Named, alone or beside others, it is refused.
    for (const paths of [["companion.messages"], ["companion", "companion.messages"]])
      expect(await host.handle({ rid: 3, actor: bot, verb: "show", body: { paths } })).toMatchObject({ ok: false, error: { code: "rc_denied", message: "companion.messages is owner-only" } });
  });

  it("gates bot watch on consent, denies task watch before reading state, and rejects unknown paths", async () => {
    const w = window();
    const host = new RcHost({ ui: w.ui, info });
    const botEvs: unknown[] = [];
    await host.watch({ sid: 10, actor: { principal: "bot:cos", kind: "bot", run: 4 }, paths: [] }, (ev) => botEvs.push(ev));
    expect(botEvs).toEqual([{ type: "error", error: expect.objectContaining({ status: 409, code: "rc_consent_pending" }) }]);
    const taskEvs: unknown[] = [];
    await host.watch({ sid: 11, actor: { principal: "agent", kind: "task", run: 5 }, paths: [] }, (ev) => taskEvs.push(ev));
    expect(taskEvs).toEqual([{ type: "error", error: expect.objectContaining({ status: 403, code: "rc_denied" }) }]);
    expect(w.calls).toEqual([]);
    expect(host.watchCount).toBe(0);

    const badEvs: unknown[] = [];
    await host.watch({ sid: 12, actor: owner, paths: ["companion.nope"] }, (ev) => badEvs.push(ev));
    expect(badEvs).toEqual([{ type: "error", error: expect.objectContaining({ status: 404, code: "rc_unknown" }) }]);
    expect(host.watchCount).toBe(0);
  });

  it("enforces Allow once, Allow this run, Always allow, 3-refusal muting, private reads, data/task denials, and revocation", async () => {
    const w = window();
    const clk = fakeTimers();
    let theme: "system" | "dark" | "light" = "system";
    const policyState = { enabled: true, allowedBots: [] as string[], mutedBots: [] as string[] };
    const host = new RcHost({
      ui: w.ui,
      info,
      timers: clk.timers,
      now: clk.now,
      theme: { get: () => theme, set: (t) => (theme = t) },
      policy: {
        get: () => ({ ...policyState, allowedBots: [...policyState.allowedBots], mutedBots: [...policyState.mutedBots] }),
        set: (p) => Object.assign(policyState, p),
      },
    });
    const cosRun1 = { principal: "bot:cos", kind: "bot" as const, run: 101 };
    const cosRun2 = { principal: "bot:cos", kind: "bot" as const, run: 102 };

    // Task actors are always denied before consent.
    expect(await host.handle({ rid: 0, actor: { principal: "task:99", kind: "task", run: 1 }, verb: "show", body: {} })).toMatchObject({
      ok: false,
      error: { status: 403, code: "rc_denied" },
    });

    // First call (--no-wait) requests consent; second run of same bot does not open a duplicate prompt.
    expect(await host.handle({ rid: 1, actor: cosRun1, verb: "show", body: {}, reason: "arrange window" })).toMatchObject({
      ok: false,
      error: { status: 409, code: "rc_consent_pending" },
    });
    expect(await host.handle({ rid: 2, actor: cosRun2, verb: "show", body: {} })).toMatchObject({
      ok: false,
      error: { status: 409, code: "rc_consent_pending" },
    });
    const p1 = host.driveView().prompt!;
    expect(p1).toMatchObject({ kind: "request", bot: "cos", run: 101, reason: "arrange window", detail: "Read window state" });

    // Allow once (--no-wait) grants THAT exact request once; consumed on execution without creating a run lease.
    expect(host.respondConsent(p1.id, "allow_once")).toBe(true);
    expect(host.driveView().leases).toEqual([]);
    const shown = await host.handle({ rid: 3, actor: cosRun1, verb: "show", body: {} });
    expect(shown.ok).toBe(true);
    // Allow once covers that request, not the window's summary beside it.
    expect((shown as { body: object }).body).not.toHaveProperty("window");
    // Private path omitted from wildcard show and denied on explicit read.
    const state = (shown as { body: { state: Record<string, unknown> } }).body.state;
    expect(state).not.toHaveProperty("companion.messages");
    expect(await host.handle({ rid: 4, actor: cosRun1, verb: "show", body: { paths: ["companion.messages"] } })).toMatchObject({
      ok: false,
      error: { status: 403, code: "rc_denied" },
    });

    // Replay of the exact same show OR a write prompts again (no silent promotion from Allow once read).
    expect(await host.handle({ rid: 5, actor: cosRun1, verb: "set", body: { "companion.form": "side" } })).toMatchObject({
      ok: false,
      error: { status: 409, code: "rc_consent_pending" },
    });
    const pRun = host.driveView().prompt!;
    expect(pRun.detail).toContain('companion.form = "side"');

    // Allow this run grants view + settings (including theme light/dark) for run 101 with NO extra prompts.
    expect(host.respondConsent(pRun.id, "allow_run")).toBe(true);
    expect(await host.handle({ rid: 6, actor: cosRun1, verb: "set", body: { "companion.form": "side" } })).toMatchObject({ ok: true });
    expect(await host.handle({ rid: 7, actor: cosRun1, verb: "set", body: { "settings.theme": "light" } })).toMatchObject({ ok: true });
    expect(theme).toBe("light");
    expect(await host.handle({ rid: 71, actor: cosRun1, verb: "set", body: { "settings.theme": "dark" } })).toMatchObject({ ok: true });
    expect(theme).toBe("dark");
    expect(host.driveView().prompt).toBeNull();

    // Run 101 lets go of control, and may take it again without another prompt.
    expect(await host.handle({ rid: 8, actor: cosRun1, verb: "end", body: {} })).toEqual({ ok: true, body: { ended: true, reason: "ended" } });
    expect(host.driveView().leases).toEqual([]);
    expect(await host.handle({ rid: 9, actor: cosRun1, verb: "show", body: {} })).toMatchObject({ ok: true, body: { window: SUMMARY } });
    // The owner's `axe rc end` is final, also for a run that had just let go.
    await host.handle({ rid: 91, actor: cosRun1, verb: "end", body: {} });
    await host.handle({ rid: 92, actor: owner, verb: "end", body: {} });
    expect(await host.handle({ rid: 93, actor: cosRun1, verb: "show", body: {} })).toMatchObject({
      ok: false,
      error: { status: 403, code: "rc_ended", reason: "ended" },
    });

    // Separate run 102 still prompts; Always allow lets run 102 & run 103 use view + settings without prompts.
    expect(await host.handle({ rid: 10, actor: cosRun2, verb: "show", body: {} })).toMatchObject({ ok: false, error: { code: "rc_consent_pending" } });
    host.respondConsent(host.driveView().prompt!.id, "always_allow");
    expect(await host.handle({ rid: 11, actor: cosRun2, verb: "set", body: { "settings.theme": "light" } })).toMatchObject({ ok: true });
    host.onRunEnded(102);
    const cosRun3 = { principal: "bot:cos", kind: "bot" as const, run: 103 };
    expect(await host.handle({ rid: 12, actor: cosRun3, verb: "set", body: { "settings.theme": "dark" } })).toMatchObject({ ok: true });
    expect(theme).toBe("dark");

    // Revoking cos from Settings invalidates active control for cos immediately.
    policyState.allowedBots = [];
    host.onPolicyChanged();
    expect(await host.handle({ rid: 13, actor: cosRun3, verb: "show", body: {} })).toMatchObject({
      ok: false,
      error: { status: 403, code: "rc_ended", reason: "revoked" },
    });

    // Three consecutive refusals mute a bot.
    for (const run of [201, 202, 203]) {
      const ops = { principal: "bot:ops", kind: "bot" as const, run };
      expect(await host.handle({ rid: run, actor: ops, verb: "show", body: {} })).toMatchObject({ ok: false, error: { code: "rc_consent_pending" } });
      host.respondConsent(host.driveView().prompt!.id, "deny");
    }
    expect(await host.handle({ rid: 204, actor: { principal: "bot:ops", kind: "bot", run: 204 }, verb: "show", body: {} })).toMatchObject({
      ok: false,
      error: { status: 403, code: "rc_denied" },
    });
  });

  it("enforces one driver, human-wins 2s pause, owner CLI pause, optimistic conflict, rate limits, idle watch expiry, takeover and safe undo", async () => {
    const w = window();
    const clk = fakeTimers();
    const policyState = { enabled: true, allowedBots: ["cos", "ops"], mutedBots: [] as string[] };
    const takeOverChats: string[] = [];
    const host = new RcHost({
      ui: w.ui,
      info,
      timers: clk.timers,
      now: clk.now,
      policy: {
        get: () => ({ ...policyState }),
        set: (p) => Object.assign(policyState, p),
      },
      onTakeOverChat: (bot) => takeOverChats.push(bot),
    });

    const cos = { principal: "bot:cos", kind: "bot" as const, run: 301 };
    const ops = { principal: "bot:ops", kind: "bot" as const, run: 302 };

    // Owner watch sees real lease events.
    const ownerEvs: { type: string; lease?: { run: number; state: string } }[] = [];
    await host.watch({ sid: 1, actor: owner, paths: [] }, (ev) => ownerEvs.push(ev as { type: string; lease?: { run: number; state: string } }));

    // cos drives; ops gets rc_in_use on write but can still read.
    expect(await host.handle({ rid: 1, actor: cos, verb: "set", body: { "companion.form": "side" } })).toMatchObject({ ok: true });
    expect(await host.handle({ rid: 2, actor: ops, verb: "set", body: { "companion.form": "hidden" } })).toMatchObject({
      ok: false,
      error: { status: 409, code: "rc_in_use", driver: { run: 301, bot: "cos" } },
    });
    expect(await host.handle({ rid: 3, actor: ops, verb: "show", body: {} })).toMatchObject({ ok: true });

    // Human input pauses cos for 2s; writes get rc_user_active with retry_after_ms.
    host.noteHumanInput();
    expect(host.driveView().driver?.state).toBe("paused");
    expect(await host.handle({ rid: 4, actor: cos, verb: "set", body: { "companion.width": 440 } })).toMatchObject({
      ok: false,
      error: { status: 409, code: "rc_user_active", retry_after_ms: expect.any(Number) },
    });
    clk.advance(2000);
    expect(host.driveView().driver?.state).toBe("driving");

    // Owner CLI write also pauses cos.
    expect(await host.handle({ rid: 5, actor: owner, verb: "set", body: { "companion.width": 420 } })).toMatchObject({ ok: true });
    expect(host.driveView().driver?.state).toBe("paused");
    expect(host.resumeDriver()).toBe(true);
    expect(host.driveView().driver?.state).toBe("driving");

    // Optimistic revision check (if_rev).
    expect(await host.handle({ rid: 6, actor: cos, verb: "set", body: { "companion.width": 460 }, if_rev: 0 })).toMatchObject({
      ok: false,
      error: { status: 409, code: "rc_conflict", rev: 2 },
    });
    expect(await host.handle({ rid: 7, actor: cos, verb: "set", body: { "companion.width": 460 }, if_rev: 2 })).toMatchObject({ ok: true });

    // Human edits companion.width after bot write; Undo all reverts companion.form but preserves human's companion.width!
    w.state["companion.width"] = 500;
    host.notify({ "companion.width": 500 });
    expect(host.takeOver()).toBe(true);
    expect(takeOverChats).toEqual(["cos"]);
    expect(host.driveView().takenOver).toMatchObject({ bot: "cos", canUndoAll: true });
    await host.undo();
    expect(w.state["companion.form"]).toBe("full");
    expect(w.state["companion.width"]).toBe(500);

    // Rate limit (20/s) on a fresh run.
    const fast = { principal: "bot:cos", kind: "bot" as const, run: 303 };
    for (let i = 0; i < 20; i++) {
      expect(await host.handle({ rid: 100 + i, actor: fast, verb: "set", body: { "companion.width": 320 + i } })).toMatchObject({ ok: true });
    }
    expect(await host.handle({ rid: 121, actor: fast, verb: "set", body: { "companion.width": 350 } })).toMatchObject({
      ok: false,
      error: { status: 429, code: "rc_busy" },
    });

    // Idle watch traffic must not bypass 2-minute lease expiry, and post-expiry patches must not leak.
    const watcherRun = { principal: "bot:ops", kind: "bot" as const, run: 304 };
    const botWatchEvs: { type: string }[] = [];
    await host.watch({ sid: 50, actor: watcherRun, paths: ["companion.form"] }, (ev) => botWatchEvs.push(ev as { type: string }));
    expect(botWatchEvs[0].type).toBe("snapshot");
    // Emit local state changes during the 2 minutes (idle watch traffic).
    clk.advance(60_000);
    host.notify({ "companion.form": "side" });
    clk.advance(60_000);
    // Lease expired at 120s: watcher received ended lease + rc_ended error and was removed.
    expect(botWatchEvs.some((e) => e.type === "error")).toBe(true);
    const countAfterExpiry = botWatchEvs.length;
    host.notify({ "companion.form": "hidden" });
    clk.advance(100);
    expect(botWatchEvs.length).toBe(countAfterExpiry);
    expect(ownerEvs.some((e) => e.type === "lease" && e.lease?.run === 301 && e.lease?.state === "driving")).toBe(true);
  });

  describe("the ring's looks", () => {
    const bot = (run: number, name = "cos") => ({ principal: `bot:${name}`, kind: "bot" as const, run });
    const setup = (ui?: (call: RcUiCall) => Promise<RcUiReply>) => {
      const clock = fakeTimers();
      const w = window();
      const views: { looking: boolean; watcher: string | null }[] = [];
      let policy = { enabled: true, allowedBots: ["cos", "ops"], mutedBots: [] as string[] };
      const host = new RcHost({
        ui: ui ?? w.ui,
        info,
        timers: clock.timers,
        now: clock.now,
        policy: { get: () => policy, set: (p) => (policy = { ...policy, ...p }) },
        onDriveChange: (v) => views.push({ looking: v.looking, watcher: v.watcher?.bot ?? null }),
      });
      return { host, clock, views, w };
    };

    it("rest a few seconds after the last one, while the bot may still look", async () => {
      const { host, clock, views } = setup();
      await host.handle(req("show", {}, { actor: bot(7) }));
      expect(host.driveView()).toMatchObject({ looking: true, watcher: { bot: "cos" } });

      // Another look in time keeps it on, from that look.
      clock.advance(RC_LOOK_MS - 1);
      await host.handle(req("show", {}, { actor: bot(7) }));
      clock.advance(RC_LOOK_MS - 1);
      expect(host.driveView().looking).toBe(true);
      clock.advance(1);
      expect(host.driveView()).toMatchObject({ looking: false, watcher: { bot: "cos" } });
      expect(views.at(-1)).toEqual({ looking: false, watcher: "cos" });

      // The next look lights it at once, before its answer.
      const next = host.handle(req("show", {}, { actor: bot(7) }));
      expect(views.at(-1)).toEqual({ looking: true, watcher: "cos" });
      await next;

      // The lease ends as before: nothing is left of either.
      clock.advance(RC_IDLE_TIMEOUT_MS);
      expect(host.driveView()).toMatchObject({ looking: false, watcher: null });
    });

    it("last as long as a slow call, and a failed one ends like any other", async () => {
      const w = window();
      let answer: (() => void) | null = null;
      let slow = false;
      const { host, clock } = setup(async (call) => {
        if (!slow || call.op !== "read") return w.ui(call);
        await new Promise<void>((ok) => (answer = ok));
        throw new Error("the window went away");
      });
      await host.handle(req("show", {}, { actor: bot(7) }));
      slow = true;
      const pending = host.handle(req("show", {}, { actor: bot(7) }));
      clock.advance(RC_LOOK_MS * 3);
      expect(host.driveView().looking).toBe(true);
      await expect.poll(() => answer).not.toBeNull();
      answer!();
      expect((await pending).ok).toBe(false);
      expect(host.driveView().looking).toBe(true);
      clock.advance(RC_LOOK_MS);
      expect(host.driveView()).toMatchObject({ looking: false, watcher: { bot: "cos" } });
    });

    it("go on while a watch is open", async () => {
      const { host, clock } = setup();
      await host.watch({ sid: 5, actor: bot(7), paths: [] }, () => {});
      clock.advance(RC_LOOK_MS * 5);
      expect(host.driveView().looking).toBe(true);
      host.unwatch(5);
      await new Promise((ok) => setTimeout(ok));
      expect(host.driveView().looking).toBe(true);
      clock.advance(RC_LOOK_MS);
      expect(host.driveView()).toMatchObject({ looking: false, watcher: { bot: "cos" } });
    });

    it("name the bot that looks when two may", async () => {
      const { host, clock } = setup();
      await host.handle(req("show", {}, { actor: bot(7) }));
      clock.advance(RC_LOOK_MS);
      await host.handle(req("show", {}, { actor: bot(8, "ops") }));
      expect(host.driveView()).toMatchObject({ looking: true, watcher: { bot: "ops" } });
    });

    it("never dim a driver, and leave nothing after a takeover or a disconnect", async () => {
      const { host, clock } = setup();
      await host.handle(req("set", { "companion.side": "left" }, { actor: bot(7) }));
      clock.advance(RC_LOOK_MS * 2);
      expect(host.driveView()).toMatchObject({ driver: { state: "driving" }, looking: false });
      host.takeOver();
      expect(host.driveView()).toMatchObject({ driver: null, watcher: null, looking: false });

      await host.handle(req("show", {}, { actor: bot(8, "ops") }));
      expect(host.driveView().looking).toBe(true);
      host.onDisconnect();
      expect(host.driveView()).toMatchObject({ watcher: null, looking: false });
    });
  });

  it("validates requests before opening any consent prompt (no junk prompts or private leaks)", async () => {
    const w = window();
    const host = new RcHost({ ui: w.ui, info });
    const bot = { principal: "bot:cos", kind: "bot" as const, run: 400 };

    const unknown = await host.handle({ rid: 1, actor: bot, verb: "set", body: { "companion.nope": "x" }, consent_timeout_ms: 60_000 });
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) expect(unknown.error.code).toBe("rc_unknown");
    expect(host.driveView().prompt).toBeNull();
    expect(host.driveView().leases).toEqual([]);

    const invalid = await host.handle({ rid: 2, actor: bot, verb: "set", body: { "companion.width": 9999 }, consent_timeout_ms: 60_000 });
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) expect(invalid.error.code).toBe("rc_invalid");
    expect(host.driveView().prompt).toBeNull();

    const ro = await host.handle({ rid: 3, actor: bot, verb: "set", body: { "profile.active": "x" }, consent_timeout_ms: 60_000 });
    expect(ro.ok).toBe(false);
    if (!ro.ok) expect(ro.error.code).toBe("rc_denied");
    expect(host.driveView().prompt).toBeNull();

    const priv = await host.handle({ rid: 4, actor: bot, verb: "show", body: { paths: ["companion.messages"] }, consent_timeout_ms: 60_000 });
    expect(priv.ok).toBe(false);
    if (!priv.ok) expect(priv.error.code).toBe("rc_denied");
    expect(host.driveView().prompt).toBeNull();
  });

  it("continues Allow once exact-once (next action prompts), Allow this run (includes settings), and Always allow across runs", async () => {
    const w = window();
    const clk = fakeTimers();
    let theme: "system" | "dark" | "light" = "system";
    const host = new RcHost({
      ui: w.ui,
      info,
      timers: clk.timers,
      now: clk.now,
      theme: { get: () => theme, set: (t) => (theme = t) },
    });
    const run1 = { principal: "bot:cos", kind: "bot" as const, run: 401 };

    // 1. Allow once: executes that exact pending write once, shows one-shot attribution with Undo,
    // does NOT leave a driving lease, and the next request prompts again.
    const pendingOnce = host.handle({
      rid: 10,
      actor: run1,
      verb: "set",
      body: { "companion.form": "side" },
      reason: "dock chat",
      consent_timeout_ms: 60_000,
    });
    const prompt1 = host.driveView().prompt;
    expect(prompt1).toMatchObject({ kind: "request", run: 401, bot: "cos", reason: "dock chat", detail: 'companion.form = "side"' });

    // Parallel call from the same pending run fails fast with rc_consent_pending.
    const parallel = await host.handle({ rid: 11, actor: run1, verb: "show", body: {}, consent_timeout_ms: 60_000 });
    expect(parallel.ok).toBe(false);
    if (!parallel.ok) expect(parallel.error.code).toBe("rc_consent_pending");

    expect(host.respondConsent(prompt1!.id, "allow_once")).toBe(true);
    const onceRes = await pendingOnce;
    expect(onceRes.ok).toBe(true);
    expect(w.state["companion.form"]).toBe("side");
    expect(host.driveView().driver).toBeNull();
    expect(host.driveView().leases).toEqual([]);
    expect(host.driveView().lastChange).toMatchObject({ actor: "cos", oneShot: true, canUndo: true });
    // Undo works for one-shot write!
    const undone = await host.undo(host.driveView().lastChange!.id);
    expect(undone).toEqual({ ok: true, reverted: 1 });
    expect(w.state["companion.form"]).toBe("full");

    // Next action in the same run prompts again (no replay / no silent promotion to run scope).
    const pendingRun = host.handle({
      rid: 12,
      actor: run1,
      verb: "set",
      body: { "companion.form": "side" },
      consent_timeout_ms: 60_000,
    });
    const promptRun = host.driveView().prompt;
    expect(promptRun?.run).toBe(401);

    // 2. Allow this run: executes pending write, enters driving, and allows subsequent view + settings
    // (including theme light & dark) in run1 without any extra prompts.
    expect(host.respondConsent(promptRun!.id, "allow_run")).toBe(true);
    expect((await pendingRun).ok).toBe(true);
    expect(host.driveView().driver?.state).toBe("driving");
    expect(await host.handle({ rid: 13, actor: run1, verb: "set", body: { "settings.theme": "light" }, consent_timeout_ms: 60_000 })).toMatchObject({ ok: true });
    expect(theme).toBe("light");
    expect(await host.handle({ rid: 14, actor: run1, verb: "set", body: { "settings.theme": "dark" }, consent_timeout_ms: 60_000 })).toMatchObject({ ok: true });
    expect(theme).toBe("dark");
    expect(await host.handle({ rid: 15, actor: run1, verb: "show", body: { paths: ["companion.form"] }, consent_timeout_ms: 60_000 })).toMatchObject({ ok: true });
    expect(host.driveView().prompt).toBeNull();

    // Isolation: another bot (ops) still prompts while cos holds a run grant.
    const opsRun = { principal: "bot:ops", kind: "bot" as const, run: 450 };
    const opsPending = host.handle({ rid: 16, actor: opsRun, verb: "show", body: {}, consent_timeout_ms: 60_000 });
    expect(host.driveView().prompt?.bot).toBe("ops");
    host.respondConsent(host.driveView().prompt!.id, "deny");
    expect((await opsPending).ok).toBe(false);

    // 3. New run re-prompts after run1 ends; Always allow executes pending write AND persists across runs.
    const run2 = { principal: "bot:cos", kind: "bot" as const, run: 402 };
    host.onRunEnded(401);
    const pendingRun2 = host.handle({ rid: 17, actor: run2, verb: "set", body: { "companion.form": "hidden" }, consent_timeout_ms: 60_000 });
    const prompt2 = host.driveView().prompt;
    expect(prompt2?.run).toBe(402);
    expect(host.respondConsent(prompt2!.id, "always_allow")).toBe(true);
    expect((await pendingRun2).ok).toBe(true);
    expect(w.state["companion.form"]).toBe("hidden");

    // Run 3 gets immediate lease covering view + settings without prompting.
    host.onRunEnded(402);
    const run3 = { principal: "bot:cos", kind: "bot" as const, run: 403 };
    expect(await host.handle({ rid: 18, actor: run3, verb: "set", body: { "settings.theme": "light" }, consent_timeout_ms: 60_000 })).toMatchObject({ ok: true });
    expect(theme).toBe("light");
    expect(await host.handle({ rid: 19, actor: run3, verb: "set", body: { "settings.theme": "dark" }, consent_timeout_ms: 60_000 })).toMatchObject({ ok: true });
    expect(theme).toBe("dark");
    expect(host.driveView().prompt).toBeNull();
  });

  it("treats pre-existing local allowedBots setting identically to Always allow (including settings.theme)", async () => {
    const w = window();
    let theme: "system" | "dark" | "light" = "system";
    const policyState = { enabled: true, allowedBots: ["cos"], mutedBots: [] as string[] };
    const host = new RcHost({
      ui: w.ui,
      info,
      theme: { get: () => theme, set: (t) => (theme = t) },
      policy: {
        get: () => ({ ...policyState, allowedBots: [...policyState.allowedBots], mutedBots: [...policyState.mutedBots] }),
        set: (p) => Object.assign(policyState, p),
      },
    });
    const run1 = { principal: "bot:cos", kind: "bot" as const, run: 901 };
    expect(await host.handle({ rid: 1, actor: run1, verb: "set", body: { "companion.form": "side" }, consent_timeout_ms: 60_000 })).toMatchObject({ ok: true });
    expect(await host.handle({ rid: 2, actor: run1, verb: "set", body: { "settings.theme": "light" }, consent_timeout_ms: 60_000 })).toMatchObject({ ok: true });
    expect(await host.handle({ rid: 3, actor: run1, verb: "set", body: { "settings.theme": "dark" }, consent_timeout_ms: 60_000 })).toMatchObject({ ok: true });
    expect(theme).toBe("dark");
    expect(host.driveView().prompt).toBeNull();

    // Master RC Off immediately invalidates active lease and denies subsequent calls.
    policyState.enabled = false;
    host.onPolicyChanged();
    expect(host.driveView().leases).toEqual([]);
    expect(await host.handle({ rid: 4, actor: run1, verb: "show", body: {} })).toMatchObject({
      ok: false,
      error: { status: 403, code: "rc_denied" },
    });
  });

  it("handles consent timeout (no mute), rc_cancel race, rc_run_ended cleanup, disconnect, and multi-bot cap", async () => {
    const clk = fakeTimers();
    const w = window();
    const host = new RcHost({ ui: w.ui, info, timers: clk.timers, now: clk.now });

    // Consent timeout: expires cleanly with 408 rc_consent_timeout, no Watching pill, no refusal mute.
    const botA = { principal: "bot:alpha", kind: "bot" as const, run: 501 };
    const pTimeout = host.handle({ rid: 20, actor: botA, verb: "show", body: {}, consent_timeout_ms: 5_000 });
    expect(host.driveView().prompt?.bot).toBe("alpha");
    clk.advance(5_000);
    const resTimeout = await pTimeout;
    expect(resTimeout.ok).toBe(false);
    if (!resTimeout.ok) expect([resTimeout.error.status, resTimeout.error.code]).toEqual([408, "rc_consent_timeout"]);
    expect(host.driveView().prompt).toBeNull();
    expect(host.driveView().watcher).toBeNull();
    expect(host.driveView().leases).toEqual([]);

    // Same run can prompt again after timeout, and rc_cancel dismisses it before approval.
    const pCancel = host.handle({ rid: 21, actor: botA, verb: "set", body: { "companion.form": "hidden" }, consent_timeout_ms: 60_000 });
    const cancelPromptId = host.driveView().prompt!.id;
    expect(host.cancelRequest(21)).toBe(true);
    // Late click after cancel is a no-op (no execution, no Watching pill).
    expect(host.respondConsent(cancelPromptId, "allow_once")).toBe(false);
    const resCancel = await pCancel;
    expect(resCancel.ok).toBe(false);
    expect(w.state["companion.form"]).toBe("full");
    expect(host.driveView().watcher).toBeNull();

    // Multi-bot pending cap (4 FIFO prompts, 5th gets 429 rc_busy) while owner stays unblocked.
    const pendingBots = [1, 2, 3, 4].map((i) =>
      host.handle({ rid: 30 + i, actor: { principal: `bot:b${i}`, kind: "bot", run: 600 + i }, verb: "show", body: {}, consent_timeout_ms: 60_000 }),
    );
    expect(host.driveView().prompt?.bot).toBe("b1");
    const fifth = await host.handle({ rid: 35, actor: { principal: "bot:b5", kind: "bot", run: 605 }, verb: "show", body: {}, consent_timeout_ms: 60_000 });
    expect(fifth.ok).toBe(false);
    if (!fifth.ok) expect([fifth.error.status, fifth.error.code]).toEqual([429, "rc_busy"]);
    // Owner CLI call succeeds immediately even with 4 pending bot prompts.
    const ownerRes = await host.handle({ rid: 36, actor: owner, verb: "set", body: { "companion.form": "side" } });
    expect(ownerRes.ok).toBe(true);

    // onRunEnded immediately clears a pending prompt and permanently blocks that run.
    host.onRunEnded(601);
    const b1Res = await pendingBots[0];
    expect(b1Res.ok).toBe(false);
    if (!b1Res.ok) expect(b1Res.error.code).toBe("rc_ended");
    expect(host.driveView().prompt?.bot).toBe("b2");
    expect(host.driveView().takenOver).toBeNull();
    const revive = await host.handle({ rid: 37, actor: { principal: "bot:b1", kind: "bot", run: 601 }, verb: "show", body: {}, consent_timeout_ms: 60_000 });
    expect(revive.ok).toBe(false);
    if (!revive.ok) expect(revive.error.code).toBe("rc_ended");

    // onDisconnect cancels all remaining prompts and active leases cleanly.
    host.onDisconnect();
    for (const p of pendingBots.slice(1)) {
      const r = await p;
      expect(r.ok).toBe(false);
    }
    expect(host.driveView().prompt).toBeNull();
    expect(host.driveView().leases).toEqual([]);
  });

  it("supports watch continuation after Allow once without escalating to writes, and cancels on rc_unwatch", async () => {
    const w = window();
    const host = new RcHost({ ui: w.ui, info });
    const bot = { principal: "bot:watcher", kind: "bot" as const, run: 701 };
    const evs: unknown[] = [];

    // Watch waits for consent, then streams snapshot on Allow once (shows Watching pill).
    const watchDone = host.watch({ sid: 1, actor: bot, paths: ["companion.form"], consent_timeout_ms: 60_000 }, (e) => evs.push(e));
    const pid = host.driveView().prompt!.id;
    expect(host.respondConsent(pid, "allow_once")).toBe(true);
    await watchDone;
    expect(evs[0]).toMatchObject({ type: "snapshot", state: { "companion.form": "full" } });
    expect(host.driveView().watcher?.bot).toBe("watcher");
    expect(host.driveView().leases).toEqual([]);

    // One-time watch must NOT escalate to writes: a set call from the same run still prompts!
    const writeAttempt = host.handle({ rid: 70, actor: bot, verb: "set", body: { "companion.form": "side" }, consent_timeout_ms: 60_000 });
    expect(host.driveView().prompt?.bot).toBe("watcher");
    host.cancelRequest(70);
    expect((await writeAttempt).ok).toBe(false);

    // Unwatch clears the one-shot Watching pill immediately.
    host.unwatch(1);
    expect(host.watchCount).toBe(0);
    expect(host.driveView().watcher).toBeNull();

    // Watch cancelled by unwatch before approval dismisses prompt and clears pending state.
    const bot2 = { principal: "bot:watcher", kind: "bot" as const, run: 702 };
    const evs2: unknown[] = [];
    const watch2 = host.watch({ sid: 2, actor: bot2, paths: ["companion.form"], consent_timeout_ms: 60_000 }, (e) => evs2.push(e));
    expect(host.driveView().prompt?.run).toBe(702);
    host.unwatch(2);
    await watch2;
    expect(host.driveView().prompt).toBeNull();
    expect(host.driveView().leases).toEqual([]);
  });

  it("re-checks if_rev after consent and returns rc_conflict when state moved", async () => {
    const w = window();
    const host = new RcHost({ ui: w.ui, info });
    const bot = { principal: "bot:cos", kind: "bot" as const, run: 801 };
    const pending = host.handle({ rid: 40, actor: bot, verb: "set", body: { "companion.form": "side" }, if_rev: 0, consent_timeout_ms: 60_000 });
    const pid = host.driveView().prompt!.id;
    // Owner changes state while modal is open -> rev becomes 1.
    await host.handle({ rid: 41, actor: owner, verb: "set", body: { "companion.form": "hidden" } });
    host.respondConsent(pid, "allow_once");
    const res = await pending;
    expect(res.ok).toBe(false);
    if (!res.ok) expect([res.error.status, res.error.code, res.error.rev]).toEqual([409, "rc_conflict", 1]);
  });
});

/** A tiny axe server with (or without) capability `rc`: it records the
 * socket's query and the client's frames, and can send it a request. */
function axe(caps: string[]) {
  const upgrades: string[] = [];
  const frames: Record<string, unknown>[] = [];
  let sock: WebSocket | null = null;
  const http: Server = createServer((r, res) => {
    res.setHeader("content-type", "application/json");
    if (r.url === "/healthz") return res.end("{}");
    if (r.url === "/api/version") return res.end(JSON.stringify({ version: "t", commit: null, protocol: 2, min_protocol: 0, capabilities: caps }));
    res.statusCode = 404;
    res.end("{}");
  });
  const wss = new WebSocketServer({ server: http });
  wss.on("connection", (ws, r) => {
    upgrades.push(r.url ?? "");
    sock = ws;
    ws.on("message", (d) => frames.push(JSON.parse(String(d))));
    ws.send(JSON.stringify({ type: "hello", protocol: 2, min_protocol: 0, capabilities: caps, server_version: "t", principal: "owner", last: 0 }));
    ws.send(JSON.stringify({ type: "ready", last: 0 }));
  });
  const send = (v: unknown) => sock?.send(JSON.stringify(v));
  return { http, wss, upgrades, frames, send };
}

async function until(what: string, ok: () => boolean, ms = 3000) {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanup.splice(0)) c();
});

async function connected(caps: string[]) {
  const srv = axe(caps);
  const port = await new Promise<number>((res) => srv.http.listen(0, "127.0.0.1", () => res((srv.http.address() as AddressInfo).port)));
  const w = window();
  const host: RcHost = new RcHost({ ui: w.ui, info, claim: (rid, answer) => b.claimRc(rid, answer) });
  const b = new ClientBridge({ serverUrl: `http://127.0.0.1:${port}` }, { fetch: globalThis.fetch, openWs: (url, headers) => new WebSocket(url, { headers }) as unknown as WsLike });
  b.setRc({
    hello: () => ({ ...info(), rc: 1 }),
    handle: (r) => host.handle(r),
    cancel: (rid) => host.cancelRequest(rid),
    runEnded: (run) => host.onRunEnded(run),
    watch: (req, emit) => host.watch(req, emit),
    unwatch: (sid) => host.unwatch(sid),
    reset: () => host.onDisconnect(),
  });
  cleanup.push(() => {
    b.stop();
    srv.wss.close();
    srv.http.close();
  });
  void b.configure({ serverUrl: `http://127.0.0.1:${port}` });
  await until("connected", () => b.state.status === "connected");
  return { srv, w, b, host };
}

describe("ClientBridge remote control", () => {
  it("registers on a server with capability rc and answers each request on its socket", async () => {
    const { srv, w } = await connected(["chat_ws_user", "rc"]);
    expect(srv.upgrades[0]).toContain("rc=1");
    await until("rc_hello", () => srv.frames.some((f) => f.type === "rc_hello"));
    expect(srv.frames.find((f) => f.type === "rc_hello")).toEqual({ type: "rc_hello", ...info(), rc: 1 });
    srv.send({ type: "rc_req", rid: 5, actor: owner, verb: "set", body: { "companion.form": "side" } });
    await until("rc_res", () => srv.frames.some((f) => f.type === "rc_res"));
    expect(srv.frames.find((f) => f.type === "rc_res")).toEqual({ type: "rc_res", rid: 5, ok: true, body: { state: { "companion.form": "side" }, changed: "opened the chat at the side", rev: 1, window: SUMMARY } });
    expect(w.state["companion.form"]).toBe("side");
    // A malformed request is dropped, not answered or half-applied.
    srv.send({ type: "rc_req", rid: "x", actor: owner, verb: "set", body: { "companion.form": "hidden" } });
    srv.send({ type: "rc_req", rid: 6, actor: owner, verb: "show", body: { paths: ["companion.form"] } });
    await until("second rc_res", () => srv.frames.filter((f) => f.type === "rc_res").length === 2);
    expect(srv.frames.filter((f) => f.type === "rc_res").map((f) => f.rid)).toEqual([5, 6]);
    expect(w.state["companion.form"]).toBe("side");
  });

  it("does what a question's button carries only when the server counts the press", async () => {
    const { srv, b, w, host } = await connected(["chat_ws_user", "rc"]);
    await until("rc_hello", () => srv.frames.some((f) => f.type === "rc_hello"));
    const claims = () => srv.frames.filter((f) => f.type === "rc_claim");
    const ask = async (rid: number) => {
      srv.send({ type: "rc_req", rid, actor: owner, verb: "ask", body: { question: "Which side?", buttons: [{ id: "left", label: "Left", steps: [{ set: { "companion.side": "left" } }] }] } });
      await until("the question", () => host.driveView().questions[0]?.state === "open");
      host.answerQuestion(host.driveView().questions[0]!.id, { button: "left" });
      await until("rc_claim", () => claims().some((f) => f.rid === rid));
    };
    await ask(5);
    expect(claims()).toEqual([{ type: "rc_claim", rid: 5, answer: { button: "left", label: "Left" } }]);
    expect(w.state["companion.side"]).toBe("right");
    srv.send({ type: "rc_claimed", rid: 5, ok: false });
    await until("rc_res", () => srv.frames.some((f) => f.type === "rc_res" && f.rid === 5));
    expect(w.state["companion.side"]).toBe("right");

    // The connection goes before the server says anything.
    await ask(6);
    b.stop();
    await until("the end", () => !host.driveView().questions.length);
    expect(w.state["companion.side"]).toBe("right");
    void b.retry();
    await until("rc_hello again", () => srv.frames.filter((f) => f.type === "rc_hello").length === 2);
    await ask(7);
    srv.send({ type: "rc_claimed", rid: 7, ok: true });
    await until("rc_res", () => srv.frames.some((f) => f.type === "rc_res" && f.rid === 7));
    expect(w.state["companion.side"]).toBe("left");
  });

  it("stays a plain chat client on a server without rc", async () => {
    const { srv } = await connected(["chat_ws_user"]);
    expect(srv.upgrades[0]).not.toContain("rc=1");
    await new Promise((r) => setTimeout(r, 50));
    expect(srv.frames).toEqual([]);
  });

  it("relays rc_watch/rc_unwatch/rc_event and resets watchers on stop/profile switch", async () => {
    const { srv, b, host } = await connected(["chat_ws_user", "rc"]);
    await until("rc_hello", () => srv.frames.some((f) => f.type === "rc_hello"));
    srv.send({ type: "rc_watch", sid: 7, actor: owner, paths: ["companion.form"] });
    await until("snapshot", () => srv.frames.some((f) => f.type === "rc_event" && f.sid === 7));
    expect(srv.frames.find((f) => f.type === "rc_event" && f.sid === 7)).toEqual({
      type: "rc_event",
      sid: 7,
      body: { type: "snapshot", rev: 0, state: { "companion.form": "full" } },
    });
    expect(host.watchCount).toBe(1);
    host.notify({ "companion.form": "side" });
    await until("patch", () => srv.frames.filter((f) => f.type === "rc_event" && f.sid === 7).length === 2);
    expect(srv.frames.filter((f) => f.type === "rc_event" && f.sid === 7)[1]).toEqual({
      type: "rc_event",
      sid: 7,
      body: { type: "patch", rev: 1, patch: { "companion.form": "side" } },
    });
    // rc_unwatch stops delivery cleanly.
    srv.send({ type: "rc_unwatch", sid: 7 });
    await until("unwatched", () => host.watchCount === 0);
    // Re-open watch, then stop (profile switch / disconnect) clears watchers.
    srv.send({ type: "rc_watch", sid: 8, actor: owner, paths: [] });
    await until("second snapshot", () => srv.frames.some((f) => f.type === "rc_event" && f.sid === 8));
    expect(host.watchCount).toBe(1);
    b.stop();
    expect(host.watchCount).toBe(0);
  });
});
