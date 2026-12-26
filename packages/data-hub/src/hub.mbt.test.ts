/**
 * Model-Based Testing (MBT) suite for `AxeDataHub` + `computePatch`/`applyViewPatch`
 * following the axe-os MBT methodology:
 * - Seeded fast-check action sequences with out-of-order REST delivery, WS deltas,
 *   reconnect/resync, profile reset, unread consistency, and observer-aware eviction.
 * - Asserts state, projection, diff roundtrip, and isolation invariants after every step.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { Chat, ChatMessage, Result } from "@axe-os/api-types";
import {
  applyViewPatch,
  AxeDataHub,
  computePatch,
  type AxeTransport,
  type HubClock,
  type ViewSnapshot,
} from "./index";

const PINNED_SEED = 20261217;
const SEED = Number(process.env.AXE_MBT_SEED || PINNED_SEED);
// An exploring seed runs first, then the pinned one into the same coverage, so
// the rare ops and faults the pinned run reaches count on every run.
const SEEDS = SEED === PINNED_SEED ? [SEED] : [SEED, PINNED_SEED];
const CASES = Number(process.env.AXE_MBT_CASES || 120);

class VirtualClock implements HubClock {
  time = 10_000;
  private nextId = 1;
  private timers = new Map<number, { at: number; fn: () => void }>();

  now() {
    return this.time;
  }
  setTimeout(fn: () => void, ms: number) {
    const id = this.nextId++;
    this.timers.set(id, { at: this.time + ms, fn });
    return id;
  }
  clearTimeout(h: unknown) {
    this.timers.delete(h as number);
  }
  advance(ms: number) {
    const target = this.time + ms;
    for (;;) {
      let next: [number, { at: number; fn: () => void }] | null = null;
      for (const e of this.timers.entries()) {
        if (e[1].at <= target && (!next || e[1].at < next[1].at)) next = e;
      }
      if (!next) break;
      this.timers.delete(next[0]);
      this.time = next[1].at;
      next[1].fn();
    }
    this.time = target;
  }
}

type PendingOp = {
  kind: "listChats" | "listMessages";
  profile: number;
  chatId?: number;
  deliver: () => void;
};

type Step =
  | { op: "wsMsg"; chatId: number; fromOwner: boolean }
  | { op: "wsEdit"; chatId: number }
  | { op: "wsRemoveChat"; chatId: number }
  | { op: "deliverRest"; idx: number }
  | { op: "wsResync" }
  | { op: "profileSwitch" }
  | { op: "subMessages"; chatId: number }
  | { op: "unsubMessages"; chatId: number }
  | { op: "setViewing"; chatId: number | null }
  | { op: "markRead"; chatId: number }
  | { op: "advanceTime"; ms: number };

function makeChat(id: number, profile: number, status = "idle"): Chat {
  return {
    id,
    title: `p${profile}-c${id}`,
    kind: "direct",
    created_by: "owner",
    policy: { bot_wake: "all" },
    archived_at: null,
    created_at: "2026-12-17T00:00:00Z",
    updated_at: "2026-12-17T00:00:00Z",
    members: [
      { principal: "owner", role: "owner", joined_at: "2026-12-17T00:00:00Z", left_at: null, read_seq: 0 },
      { principal: `bot:b${id}`, role: "member", joined_at: "2026-12-17T00:00:00Z", left_at: null, read_seq: 0 },
    ],
    last_message: null,
    unread: 0,
    status,
    parent_chat_id: null,
    root_message_id: null,
  };
}

function makeMsg(id: number, chatId: number, profile: number, text: string, sender: string): ChatMessage {
  return {
    id,
    chat_id: chatId,
    sender,
    kind: "text",
    text: `p${profile}:${text}`,
    refs: [],
    attachments: [],
    reply_to: null,
    edit_of: null,
    cause: null,
    hops: 0,
    flags: {},
    at: `2026-12-17T00:00:${String(id % 60).padStart(2, "0")}Z`,
    client: "mbt",
  };
}

const stepArb: fc.Arbitrary<Step> = fc.oneof(
  fc.record({ op: fc.constant("wsMsg" as const), chatId: fc.integer({ min: 1, max: 3 }), fromOwner: fc.boolean() }),
  fc.record({ op: fc.constant("wsEdit" as const), chatId: fc.integer({ min: 1, max: 3 }) }),
  fc.record({ op: fc.constant("wsRemoveChat" as const), chatId: fc.integer({ min: 1, max: 3 }) }),
  fc.record({ op: fc.constant("deliverRest" as const), idx: fc.integer({ min: 0, max: 5 }) }),
  fc.constant({ op: "wsResync" as const }),
  fc.constant({ op: "profileSwitch" as const }),
  fc.record({ op: fc.constant("subMessages" as const), chatId: fc.integer({ min: 1, max: 3 }) }),
  fc.record({ op: fc.constant("unsubMessages" as const), chatId: fc.integer({ min: 1, max: 3 }) }),
  fc.record({ op: fc.constant("setViewing" as const), chatId: fc.option(fc.integer({ min: 1, max: 3 }), { nil: null }) }),
  fc.record({ op: fc.constant("markRead" as const), chatId: fc.integer({ min: 1, max: 3 }) }),
  fc.record({ op: fc.constant("advanceTime" as const), ms: fc.constantFrom(100, 15_000, 35_000) }),
);

describe("AxeDataHub (MBT)", () => {
  it("preserves race safety, profile isolation, ordering, eviction, and diff roundtrip invariants", async () => {
    const opsHit = new Set<string>();
    const faultsHit = new Set<string>();
    let totalSteps = 0;
    let invariantChecks = 0;

    for (const seed of SEEDS) await fc.assert(
      fc.asyncProperty(fc.array(stepArb, { minLength: 8, maxLength: 28 }), async (steps) => {
        const clock = new VirtualClock();
        let profile = 1;
        let nextMsgId = 100;
        const pending: PendingOp[] = [];

        // Per-profile server model
        const serverChats = new Map<number, Map<number, Chat>>();
        const serverMsgs = new Map<number, Map<number, ChatMessage[]>>();
        const initProfile = (p: number) => {
          const chats = new Map<number, Chat>();
          const msgs = new Map<number, ChatMessage[]>();
          for (const id of [1, 2, 3]) {
            chats.set(id, makeChat(id, p));
            msgs.set(id, [makeMsg(++nextMsgId, id, p, `seed-${id}`, `bot:b${id}`)]);
          }
          serverChats.set(p, chats);
          serverMsgs.set(p, msgs);
        };
        initProfile(profile);

        // Track live WS overrides per profile so we can verify stale REST never overwrites newer WS
        const liveTextByMsgId = new Map<number, string>();

        const transport: AxeTransport = {
          listChats: () => {
            const p = profile;
            const snapshot = [...(serverChats.get(p)?.values() ?? [])].map((c) => structuredClone(c));
            return new Promise<Result<Chat[]>>((resolve) => {
              pending.push({ kind: "listChats", profile: p, deliver: () => resolve({ ok: true, value: snapshot }) });
            });
          },
          pageChats: async () => ({ ok: true, value: { chats: [], next: null } }),
          listMessages: (chatId) => {
            const p = profile;
            const snapshot = (serverMsgs.get(p)?.get(chatId) ?? []).map((m) => structuredClone(m));
            return new Promise<Result<ChatMessage[]>>((resolve) => {
              pending.push({ kind: "listMessages", profile: p, chatId, deliver: () => resolve({ ok: true, value: snapshot }) });
            });
          },
          resolveRefs: async () => ({ ok: true, value: [] }),
          sendMessage: async (m) => ({ ok: true, value: makeMsg(++nextMsgId, m.chatId, profile, m.text, "owner") }),
          editMessage: async (chatId, msgId, body) => ({
            ok: true,
            value: makeMsg(msgId, chatId, profile, "text" in body ? body.text : "", "owner"),
          }),
          pressButton: async (chatId, _msgId, data) => ({ ok: true, value: makeMsg(++nextMsgId, chatId, profile, data, "owner") }),
          openThread: async (chatId, msgId) => ({
            ok: true,
            value: makeChat(99, profile, "idle"),
          }),
          pairChat: async () => ({ ok: true, value: makeChat(1, profile) }),
          markRead: async () => ({ ok: true, value: null }),
        };

        const hub = new AxeDataHub({ transport, clock, lingerMs: 30_000, coalesceMs: 0 });
        const msgSubs = new Map<number, { unsub: () => void; rev: number; snap: ViewSnapshot }>();
        let summaryRev = 0;
        let summarySnap: ViewSnapshot | null = null;

        const summarySub = hub.subscribe({ kind: "chats.summary" }, (next, rev) => {
          const patch = computePatch("summary", summaryRev, rev, summarySnap, next);
          const applied = applyViewPatch(summarySnap, patch);
          expect(applied).toEqual(next);
          summaryRev = rev;
          summarySnap = applied;
        });
        summaryRev = summarySub.rev;
        summarySnap = summarySub.snapshot;

        for (const step of steps) {
          totalSteps++;
          opsHit.add(step.op);

          switch (step.op) {
            case "subMessages": {
              if (!msgSubs.has(step.chatId)) {
                let rev = 0;
                let snap: ViewSnapshot | null = null;
                const sub = hub.subscribe({ kind: "chat.messages", chatId: step.chatId, limit: 100 }, (next, nextRev) => {
                  const patch = computePatch(`m-${step.chatId}`, rev, nextRev, snap, next);
                  const applied = applyViewPatch(snap, patch);
                  expect(applied).toEqual(next);
                  rev = nextRev;
                  snap = applied;
                  const entry = msgSubs.get(step.chatId);
                  if (entry) {
                    entry.rev = rev;
                    entry.snap = applied;
                  }
                });
                rev = sub.rev;
                snap = sub.snapshot;
                msgSubs.set(step.chatId, { unsub: sub.unsubscribe, rev, snap });
              }
              break;
            }
            case "unsubMessages": {
              const s = msgSubs.get(step.chatId);
              if (s) {
                s.unsub();
                msgSubs.delete(step.chatId);
              }
              break;
            }
            case "wsMsg": {
              const chats = serverChats.get(profile)!;
              if (!chats.has(step.chatId)) break;
              const m = makeMsg(++nextMsgId, step.chatId, profile, `ws-${nextMsgId}`, step.fromOwner ? "owner" : `bot:b${step.chatId}`);
              serverMsgs.get(profile)!.get(step.chatId)!.push(m);
              liveTextByMsgId.set(m.id, m.text);
              hub.applyEvent({ type: "message", chat_id: step.chatId, message: structuredClone(m) });
              break;
            }
            case "wsEdit": {
              const list = serverMsgs.get(profile)?.get(step.chatId);
              if (!list || list.length === 0) break;
              const target = list[list.length - 1];
              target.text = `p${profile}:edited-${++nextMsgId}`;
              liveTextByMsgId.set(target.id, target.text);
              if (pending.some((p) => p.profile === profile)) faultsHit.add("stale_rest_vs_newer_ws");
              hub.applyEvent({ type: "message_updated", chat_id: step.chatId, message: structuredClone(target) });
              break;
            }
            case "wsRemoveChat": {
              const chats = serverChats.get(profile)!;
              if (!chats.has(step.chatId)) break;
              chats.delete(step.chatId);
              serverMsgs.get(profile)!.delete(step.chatId);
              hub.applyEvent({ type: "chat_removed", chat_id: step.chatId });
              break;
            }
            case "deliverRest": {
              if (pending.length === 0) break;
              const i = step.idx % pending.length;
              const [op] = pending.splice(i, 1);
              if (op.profile !== profile) faultsHit.add("late_old_profile_rest");
              op.deliver();
              await Promise.resolve();
              await Promise.resolve();
              break;
            }
            case "wsResync": {
              faultsHit.add("ws_resync");
              hub.applyEvent({ type: "resync" });
              break;
            }
            case "profileSwitch": {
              faultsHit.add("profile_switch");
              profile++;
              initProfile(profile);
              liveTextByMsgId.clear();
              hub.setConnected(false);
              hub.reset();
              hub.setConnected(true);
              break;
            }
            case "setViewing": {
              hub.setViewing(step.chatId === null ? [] : [step.chatId]);
              break;
            }
            case "markRead": {
              await hub.action({ type: "markRead", chatId: step.chatId, seq: nextMsgId });
              break;
            }
            case "advanceTime": {
              clock.advance(step.ms);
              break;
            }
          }

          // Invariant 1: Profile isolation — no chat or message from an older profile ever appears
          for (const c of hub.getChats()) {
            expect(c.title.startsWith(`p${profile}-`)).toBe(true);
          }
          // Invariant 2: Strictly ascending unique message IDs & no stale REST overwriting newer WS
          for (const chatId of [1, 2, 3]) {
            const msgs = hub.getMessages(chatId);
            for (let i = 0; i < msgs.length; i++) {
              expect(msgs[i].text.startsWith(`p${profile}:`)).toBe(true);
              if (i > 0) expect(msgs[i].id).toBeGreaterThan(msgs[i - 1].id);
              const live = liveTextByMsgId.get(msgs[i].id);
              if (live !== undefined) expect(msgs[i].text).toBe(live);
            }
          }
          // Invariant 3: Observed message slices are never evicted
          for (const chatId of msgSubs.keys()) {
            const entry = msgSubs.get(chatId)!;
            expect(entry.snap).toEqual(hub.snapshot({ kind: "chat.messages", chatId, limit: 100 }));
          }
          // Invariant 4: Summary view matches direct hub projection
          expect(summarySnap).toEqual(hub.snapshot({ kind: "chats.summary" }));
          invariantChecks += 4;
        }

        summarySub.unsubscribe();
        for (const s of msgSubs.values()) s.unsub();
        hub.dispose();
      }),
      { seed, numRuns: CASES },
    );

    expect(opsHit.size).toBe(11);
    expect(faultsHit.has("stale_rest_vs_newer_ws")).toBe(true);
    expect(faultsHit.has("late_old_profile_rest")).toBe(true);
    expect(faultsHit.has("ws_resync")).toBe(true);
    expect(faultsHit.has("profile_switch")).toBe(true);
    expect(invariantChecks).toBeGreaterThan(0);
    console.log(
      `MBT data-hub: seed=${SEEDS.join("+")} cases=${CASES} steps=${totalSteps} ops=${opsHit.size}/11 faults=${[...faultsHit].sort().join(",")} invariantChecks=${invariantChecks}`,
    );
  });

  it("preserves profile isolation, form race safety, resync, and diff roundtrip invariants for bots/nodes/runtimes/forms/node.stt", async () => {
    type PrimOp =
      | { op: "touchBots" }
      | { op: "touchNodes" }
      | { op: "touchRuntimes" }
      | { op: "touchForm" }
      | { op: "submitForm" }
      | { op: "wsFormDelivered" }
      | { op: "setNodeStt"; model: string }
      | { op: "flushPending"; idx: number }
      | { op: "wsResync" }
      | { op: "wsTopicsChanged"; topics: readonly string[]; stale: boolean }
      | { op: "profileSwitch" }
      | { op: "advanceTime"; ms: number };

    const opArb: fc.Arbitrary<PrimOp> = fc.oneof(
      fc.constant({ op: "touchBots" as const }),
      fc.constant({ op: "touchNodes" as const }),
      fc.constant({ op: "touchRuntimes" as const }),
      fc.constant({ op: "touchForm" as const }),
      fc.constant({ op: "submitForm" as const }),
      fc.constant({ op: "wsFormDelivered" as const }),
      fc.record({ op: fc.constant("setNodeStt" as const), model: fc.constantFrom("sensevoice-small", "whisper-small") }),
      fc.record({ op: fc.constant("flushPending" as const), idx: fc.integer({ min: 0, max: 6 }) }),
      fc.constant({ op: "wsResync" as const }),
      fc.record({
        op: fc.constant("wsTopicsChanged" as const),
        topics: fc.constantFrom(["bots"], ["node"], ["runtimes"], ["forms"], ["tasks"], ["*"]),
        stale: fc.boolean(),
      }),
      fc.constant({ op: "profileSwitch" as const }),
      fc.record({ op: fc.constant("advanceTime" as const), ms: fc.constantFrom(250, 15_001, 30_001) }),
    );

    const opsHit = new Set<string>();
    const faultsHit = new Set<string>();
    let invariantChecks = 0;
    let totalSteps = 0;
    const FORM_ID = "f".repeat(32);

    for (const seed of SEEDS) await fc.assert(
      fc.asyncProperty(fc.array(opArb, { minLength: 10, maxLength: 25 }), async (steps) => {
        const clock = new VirtualClock();
        let profile = 1;
        let version = 1;
        let topicSeq = 0;
        let formDeliveredInProfile = false;
        const pending: { profile: number; resolve: () => void }[] = [];

        const transport: AxeTransport = {
          listChats: async () => ({ ok: true, value: [] }),
          pageChats: async () => ({ ok: true, value: { chats: [], next: null } }),
          listMessages: async () => ({ ok: true, value: [] }),
          resolveRefs: async () => ({ ok: true, value: [] }),
          sendMessage: async () => ({ ok: false, status: 500, error: "unused" }),
          editMessage: async () => ({ ok: false, status: 500, error: "unused" }),
          pressButton: async () => ({ ok: false, status: 500, error: "unused" }),
          openThread: async () => ({ ok: false, status: 500, error: "unused" }),
          pairChat: async () => ({ ok: false, status: 500, error: "unused" }),
          markRead: async () => ({ ok: true, value: null }),
          listBots: () => {
            const p = profile;
            const v = version++;
            return new Promise((res) => {
              pending.push({
                profile: p,
                resolve: () =>
                  res({
                    ok: true,
                    value: [{ name: `p${p}-bot-${v}`, agent: "claude-1", state: "active", archived: false, live_run: null }],
                  }),
              });
            });
          },
          listNodes: () => {
            const p = profile;
            const v = version++;
            return new Promise((res) => {
              pending.push({
                profile: p,
                resolve: () => res({ ok: true, value: [{ name: `p${p}-node-${v}`, state: "active", connected: true }] }),
              });
            });
          },
          getRuntimes: () => {
            const p = profile;
            return new Promise((res) => {
              pending.push({
                profile: p,
                resolve: () =>
                  res({
                    ok: true,
                    value: { runtimes: [], harnesses: [{ harness: `p${p}-h`, display: `P${p}` }], not_installed: [], failed_logins: {}, clis: {} },
                  }),
              });
            });
          },
          getForm: () => {
            const p = profile;
            const snapState = formDeliveredInProfile ? ("delivered" as const) : ("open" as const);
            return new Promise((res) => {
              pending.push({
                profile: p,
                resolve: () => res({ ok: true, value: { state: snapState, error: null } }),
              });
            });
          },
          submitForm: async () => ({ ok: true, value: { state: "delivered", error: null } }),
          getNodeStt: () => {
            const p = profile;
            return new Promise((res) => {
              pending.push({
                profile: p,
                resolve: () =>
                  res({
                    ok: true,
                    value: { configured: null, active: `p${p}-default`, default: `p${p}-default`, models: [] },
                  }),
              });
            });
          },
          setNodeStt: async (_node, model) => ({
            ok: true,
            value: { configured: model, active: model ?? `p${profile}-default`, default: `p${profile}-default`, models: [] },
          }),
        };

        const hub = new AxeDataHub({ transport, clock, coalesceMs: 0 });
        let botsSnap: ViewSnapshot | null = null;
        let botsRev = 0;
        const botsSub = hub.subscribe({ kind: "bots.list" }, (next, rev) => {
          const patch = computePatch("bots", botsRev, rev, botsSnap, next);
          botsSnap = applyViewPatch(botsSnap, patch);
          botsRev = rev;
        });
        botsSnap = botsSub.snapshot;
        botsRev = botsSub.rev;

        let nodesSnap: ViewSnapshot | null = null;
        let nodesRev = 0;
        const nodesSub = hub.subscribe({ kind: "nodes.list" }, (next, rev) => {
          const patch = computePatch("nodes", nodesRev, rev, nodesSnap, next);
          nodesSnap = applyViewPatch(nodesSnap, patch);
          nodesRev = rev;
        });
        nodesSnap = nodesSub.snapshot;
        nodesRev = nodesSub.rev;

        const rtSub = hub.subscribe({ kind: "runtimes.list" }, () => {});
        const formSub = hub.subscribe({ kind: "form.detail", formId: FORM_ID }, () => {});
        const sttSub = hub.subscribe({ kind: "node.stt", node: "mac" }, () => {});

        for (const step of steps) {
          opsHit.add(step.op);
          totalSteps++;
          switch (step.op) {
            case "touchBots":
              hub.touch("bots");
              break;
            case "touchNodes":
              hub.touch("nodes");
              break;
            case "touchRuntimes":
              hub.touch("runtimes");
              break;
            case "touchForm":
              hub.touch({ kind: "form.detail", formId: FORM_ID });
              break;
            case "submitForm": {
              await hub.action({ type: "submitForm", formId: FORM_ID, sealed: `sealed.v1.${FORM_ID}.abc` });
              formDeliveredInProfile = true;
              break;
            }
            case "wsFormDelivered": {
              hub.applyEvent({
                type: "message_updated",
                chat_id: 1,
                message: {
                  ...makeMsg(1, 1, profile, "", "bot:cos"),
                  flags: { form: { id: FORM_ID, link: "https://x/#f=a.b", purpose: "p", expires: "2026-12-18T00:00:00Z", state: "delivered" } },
                },
              });
              formDeliveredInProfile = true;
              if (pending.length > 0) faultsHit.add("stale_rest_vs_newer_ws_form");
              break;
            }
            case "setNodeStt":
              await hub.action({ type: "setNodeStt", node: "mac", model: step.model });
              break;
            case "flushPending": {
              if (pending.length > 0) {
                const idx = step.idx % pending.length;
                const item = pending.splice(idx, 1)[0];
                if (item.profile !== profile) faultsHit.add("late_old_profile_rest");
                item.resolve();
                await Promise.resolve();
                await Promise.resolve();
              }
              break;
            }
            case "wsResync":
              faultsHit.add("ws_resync");
              topicSeq = 0;
              hub.applyEvent({ type: "resync" });
              break;
            case "wsTopicsChanged": {
              const seq = step.stale && topicSeq > 0 ? topicSeq : ++topicSeq;
              if (step.stale) faultsHit.add("stale_topic_seq");
              hub.applyEvent({ type: "topics_changed", seq, topics: [...step.topics] });
              break;
            }
            case "profileSwitch":
              faultsHit.add("profile_switch");
              profile++;
              topicSeq = 0;
              formDeliveredInProfile = false;
              hub.setConnected(false);
              hub.reset();
              hub.setConnected(true);
              break;
            case "advanceTime":
              clock.advance(step.ms);
              break;
          }

          // Invariant 1: Profile isolation across bots, nodes, runtimes
          for (const b of hub.getBots()) expect(b.name.startsWith(`p${profile}-`)).toBe(true);
          for (const n of hub.getNodes()) expect(n.name.startsWith(`p${profile}-`)).toBe(true);
          const rt = hub.getRuntimes();
          if (rt) expect(rt.harnesses[0]?.harness).toBe(`p${profile}-h`);

          // Invariant 2: Delivered form state never reverts to stale REST "open"
          if (formDeliveredInProfile) {
            expect(hub.getForm(FORM_ID)?.state).toBe("delivered");
          }

          // Invariant 3: Diff roundtrip matches direct snapshots for bots.list & nodes.list
          expect(botsSnap).toEqual(hub.snapshot({ kind: "bots.list" }));
          expect(nodesSnap).toEqual(hub.snapshot({ kind: "nodes.list" }));
          invariantChecks += 5;
        }

        botsSub.unsubscribe();
        nodesSub.unsubscribe();
        rtSub.unsubscribe();
        formSub.unsubscribe();
        sttSub.unsubscribe();
        hub.dispose();
      }),
      { seed, numRuns: CASES },
    );

    expect(opsHit.size).toBe(12);
    expect(faultsHit.has("late_old_profile_rest")).toBe(true);
    expect(faultsHit.has("profile_switch")).toBe(true);
    expect(faultsHit.has("ws_resync")).toBe(true);
    expect(faultsHit.has("stale_rest_vs_newer_ws_form")).toBe(true);
    expect(faultsHit.has("stale_topic_seq")).toBe(true);
    console.log(
      `MBT data-hub primitives: seed=${SEEDS.join("+")} cases=${CASES} steps=${totalSteps} ops=${opsHit.size}/12 faults=${[...faultsHit].sort().join(",")} invariantChecks=${invariantChecks}`,
    );
  });
});
