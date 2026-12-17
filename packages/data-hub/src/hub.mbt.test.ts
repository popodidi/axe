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

const SEED = Number(process.env.AXE_MBT_SEED || 20261217);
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

    await fc.assert(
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
      { seed: SEED, numRuns: CASES },
    );

    expect(opsHit.size).toBe(11);
    expect(faultsHit.has("stale_rest_vs_newer_ws")).toBe(true);
    expect(faultsHit.has("late_old_profile_rest")).toBe(true);
    expect(faultsHit.has("ws_resync")).toBe(true);
    expect(faultsHit.has("profile_switch")).toBe(true);
    expect(invariantChecks).toBeGreaterThan(0);
    console.log(
      `MBT data-hub: seed=${SEED} cases=${CASES} steps=${totalSteps} ops=${opsHit.size}/11 faults=${[...faultsHit].sort().join(",")} invariantChecks=${invariantChecks}`,
    );
  });
});
