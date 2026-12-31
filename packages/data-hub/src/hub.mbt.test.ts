/**
 * Generated sequences over the views of `AxeDataHub` that are not chats: bots,
 * nodes, runtimes, forms and speech models, with answers out of order,
 * resyncs, profile switches and patches. Chats, threads and messages are
 * checked against the shared models, together with the connection, in
 * `desktop/src/main/client/app.mbt.test.ts`.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { ChatMessage } from "@axe-os/api-types";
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
  /** Timers that are set. */
  get waiting() {
    return this.timers.size;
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

describe("AxeDataHub (MBT)", () => {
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
              const again = step.stale && topicSeq > 0;
              const seq = again ? topicSeq : ++topicSeq;
              const before = [pending.length, clock.waiting];
              hub.applyEvent({ type: "topics_changed", seq, topics: [...step.topics] });
              // A change told again is read no second time.
              if (again) {
                faultsHit.add("stale_topic_seq");
                expect([pending.length, clock.waiting]).toEqual(before);
              }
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
