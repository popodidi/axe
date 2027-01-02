/**
 * Generated sequences over the views of `AxeDataHub` that are not chats: bots,
 * nodes, runtimes, forms and speech models, with answers out of order,
 * resyncs, profile switches and patches. Chats, threads and messages are
 * checked against the shared models, together with the connection, in
 * `desktop/src/main/client/app.mbt.test.ts`.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { BotSummary, Chat, ChatMessage, DocBody, NodeSummary } from "@axe-os/api-types";
import {
  applyViewPatch,
  AxeDataHub,
  computePatch,
  MemoryHubStore,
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

  it("store + sync MBT: random drops, crashes between writes, server restarts, >500 overflow, and old servers converge with no lost or double message", async () => {
    type SyncOp =
      | { op: "postMessage"; chatId: number }
      | { op: "burstOverflow"; chatId: number }
      | { op: "mutateBots" }
      | { op: "mutateNodes" }
      | { op: "mutateDoc" }
      | { op: "dropAndReconnect" }
      | { op: "crashBetweenWrites"; dropPendingViewWrite: boolean }
      | { op: "serverRestart" }
      | { op: "toggleOldServer" }
      | { op: "toggleHiddenNodes" }
      | { op: "advanceTime"; ms: number };

    const syncOpArb: fc.Arbitrary<SyncOp> = fc.oneof(
      fc.record({ op: fc.constant("postMessage" as const), chatId: fc.constantFrom(1, 2) }),
      fc.record({ op: fc.constant("burstOverflow" as const), chatId: fc.constantFrom(1, 2) }),
      fc.constant({ op: "mutateBots" as const }),
      fc.constant({ op: "mutateNodes" as const }),
      fc.constant({ op: "mutateDoc" as const }),
      fc.constant({ op: "dropAndReconnect" as const }),
      fc.record({ op: fc.constant("crashBetweenWrites" as const), dropPendingViewWrite: fc.boolean() }),
      fc.constant({ op: "serverRestart" as const }),
      fc.constant({ op: "toggleOldServer" as const }),
      fc.constant({ op: "toggleHiddenNodes" as const }),
      fc.record({ op: fc.constant("advanceTime" as const), ms: fc.constantFrom(500, 6_000) }),
    );

    const opsHit = new Set<string>();
    const faultsHit = new Set<string>();
    let invariantChecks = 0;
    let totalSteps = 0;

    for (const seed of SEEDS) await fc.assert(
      fc.asyncProperty(fc.array(syncOpArb, { minLength: 10, maxLength: 24 }), async (steps) => {
        const clock = new VirtualClock();
        const store = new MemoryHubStore("https://mbt.example");

        // Authoritative server model.
        let bootNum = 1;
        let bootId = `boot-${bootNum}`;
        let oldServer = false;
        let seq = 0;
        let topicSeqs: Record<string, number> = {};
        let nextMsgId = 1;
        let botVer = 1;
        let nodeVer = 1;
        let docVer = 1;
        const serverMessages = new Map<number, ChatMessage[]>([
          [1, []],
          [2, []],
        ]);
        const serverChats = (): Chat[] =>
          [1, 2].map((id) => {
            const list = serverMessages.get(id)!;
            const last = list.at(-1);
            return {
              id,
              kind: "direct",
              title: `chat-${id}`,
              members: [{ principal: "owner", role: "owner", joined_at: "2027-01-01T00:00:00Z", left_at: null, read_seq: 0 }],
              created_by: "owner",
              created_at: "2027-01-01T00:00:00Z",
              policy: { bot_wake: "all" },
              status: "active",
              last_message: last?.id ?? null,
              updated_at: last?.at ?? "2027-01-01T00:00:00Z",
              unread: 0,
              archived_at: null,
            };
          });
        const bumpTopic = (topic: string) => {
          seq++;
          topicSeqs[topic] = seq;
          return seq;
        };
        const appendServerMsg = (chatId: number, text: string): ChatMessage => {
          const id = nextMsgId++;
          const m = makeMsg(id, chatId, 1, text, "owner");
          serverMessages.get(chatId)!.push(m);
          bumpTopic("chats");
          return m;
        };

        // Seed 2 initial messages per chat.
        appendServerMsg(1, "init-1");
        appendServerMsg(2, "init-2");
        bumpTopic("bots");
        bumpTopic("node");
        bumpTopic("docs");

        let lastDeliveredToClient = 0;
        let disconnected = false;

        const transport: AxeTransport = {
          listChats: async () => ({ ok: true, value: serverChats() }),
          pageChats: async () => ({ ok: true, value: { chats: serverChats(), next: null } }),
          listMessages: async (chatId, opts) => {
            const all = serverMessages.get(chatId) ?? [];
            const lim = opts?.limit ?? 100;
            return { ok: true, value: all.slice(-lim) };
          },
          resolveRefs: async () => ({ ok: true, value: [] }),
          sendMessage: async () => ({ ok: false, status: 500, error: "unused" }),
          editMessage: async () => ({ ok: false, status: 500, error: "unused" }),
          pressButton: async () => ({ ok: false, status: 500, error: "unused" }),
          openThread: async () => ({ ok: false, status: 500, error: "unused" }),
          pairChat: async () => ({ ok: false, status: 500, error: "unused" }),
          markRead: async () => ({ ok: true, value: null }),
          listBots: async () => ({
            ok: true,
            value: [{ name: `bot-v${botVer}`, agent: "a", state: "active", archived: false, live_run: null } as BotSummary],
          }),
          listNodes: async () => ({
            ok: true,
            value: [{ name: `node-v${nodeVer}`, state: "active", connected: true } as NodeSummary],
          }),
          getDoc: async (path) => ({
            ok: true,
            value: { path, version: `v${docVer}`, content: `doc-v${docVer}`, kind: "markdown" } as DocBody,
          }),
        };

        let hub!: AxeDataHub;
        let subs: { unsubscribe(): void }[] = [];
        let nodesVisible = true;
        let nodesSub: { unsubscribe(): void } | null = null;

        const flush = async () => {
          for (let i = 0; i < 6; i++) await Promise.resolve();
        };

        const deliverHello = async (resumed: boolean) => {
          const allAfter = [...serverMessages.get(1)!, ...serverMessages.get(2)!]
            .filter((m) => m.id > lastDeliveredToClient)
            .sort((a, b) => a.id - b.id);
          const overflow = allAfter.length > 500;
          const newest = Math.max(0, nextMsgId - 1);

          if (!oldServer) {
            hub.applyEvent({
              type: "sync_hello",
              bootId,
              seq,
              topicSeqs: { ...topicSeqs },
              missedOverflow: overflow,
              resumed,
              gap: lastDeliveredToClient === 0,
              last: overflow ? newest : lastDeliveredToClient,
            });
            hub.setConnected(true);
            if (!overflow) {
              for (const m of allAfter) {
                hub.applyEvent({ type: "message", chat_id: m.chat_id, message: m });
              }
            }
            lastDeliveredToClient = newest;
          } else {
            hub.setConnected(true);
            if (!overflow) {
              for (const m of allAfter) {
                hub.applyEvent({ type: "message", chat_id: m.chat_id, message: m });
              }
            }
            lastDeliveredToClient = newest;
            if (resumed) hub.applyEvent({ type: "resync", gap: overflow || lastDeliveredToClient === 0 });
          }
          await flush();
        };

        const mountHub = async (resumed: boolean) => {
          hub = new AxeDataHub({ transport, store, clock, connected: false, metered: true, coalesceMs: 0 });
          subs = [
            hub.subscribe({ kind: "chats.summary" }, () => {}),
            hub.subscribe({ kind: "chat.messages", chatId: 1, limit: 100 }, () => {}),
            hub.subscribe({ kind: "chat.messages", chatId: 2, limit: 100 }, () => {}),
            hub.subscribe({ kind: "bots.list" }, () => {}),
            hub.subscribe({ kind: "doc.detail", path: "plan.md" }, () => {}),
          ];
          if (nodesVisible) {
            nodesSub = hub.subscribe({ kind: "nodes.list" }, () => {});
          }
          lastDeliveredToClient = store.getMeta()?.messageAt ?? 0;
          await deliverHello(resumed);
        };

        await mountHub(false);

        for (const step of steps) {
          opsHit.add(step.op);
          totalSteps++;
          switch (step.op) {
            case "postMessage": {
              const m = appendServerMsg(step.chatId, `m-${nextMsgId}`);
              if (!disconnected) {
                hub.applyEvent({ type: "message", chat_id: m.chat_id, message: m });
                lastDeliveredToClient = m.id;
              }
              break;
            }
            case "burstOverflow": {
              faultsHit.add("missed_overflow");
              disconnected = true;
              hub.setConnected(false);
              // Append 505 messages while offline to exceed the 500-message cap.
              for (let i = 0; i < 505; i++) {
                appendServerMsg(step.chatId, `burst-${i}`);
              }
              disconnected = false;
              await deliverHello(true);
              break;
            }
            case "mutateBots": {
              botVer++;
              const s = bumpTopic("bots");
              if (!disconnected) {
                hub.applyEvent({ type: "topics_changed", seq: s, topics: ["bots"] });
                clock.advance(1_100);
                await flush();
              }
              break;
            }
            case "mutateNodes": {
              nodeVer++;
              const s = bumpTopic("node");
              if (!disconnected) {
                hub.applyEvent({ type: "topics_changed", seq: s, topics: ["node"] });
                clock.advance(1_100);
                await flush();
              }
              break;
            }
            case "mutateDoc": {
              docVer++;
              const s = bumpTopic("docs");
              if (!disconnected) {
                hub.applyEvent({ type: "topics_changed", seq: s, topics: ["docs"] });
                clock.advance(1_100);
                await flush();
              }
              break;
            }
            case "dropAndReconnect": {
              faultsHit.add("drop");
              disconnected = true;
              hub.setConnected(false);
              disconnected = false;
              await deliverHello(true);
              break;
            }
            case "crashBetweenWrites": {
              faultsHit.add("crash_between_writes");
              // Simulate a crash before coalesced view writes flush (without calling dispose/flushStore!).
              if (step.dropPendingViewWrite) {
                // Also simulate a lost view write (leaving an older view or missing view on disk):
                // Rule 2 guarantees the row is only older than it could be and is read again.
                store.deleteView("bots.list");
              }
              for (const s of subs) s.unsubscribe();
              nodesSub?.unsubscribe();
              nodesSub = null;
              // Re-instantiate hub cold from the persisted store!
              disconnected = false;
              await mountHub(false);
              break;
            }
            case "serverRestart": {
              faultsHit.add("server_restart");
              bootNum++;
              bootId = `boot-${bootNum}`;
              seq = 0;
              topicSeqs = {};
              botVer++;
              nodeVer++;
              docVer++;
              disconnected = false;
              await deliverHello(true);
              break;
            }
            case "toggleOldServer": {
              faultsHit.add("old_server");
              oldServer = !oldServer;
              botVer++;
              bumpTopic("bots");
              disconnected = false;
              await deliverHello(true);
              break;
            }
            case "toggleHiddenNodes": {
              if (nodesVisible) {
                nodesSub?.unsubscribe();
                nodesSub = null;
                nodesVisible = false;
              } else {
                faultsHit.add("hidden_stale_reload");
                nodesSub = hub.subscribe({ kind: "nodes.list" }, () => {});
                nodesVisible = true;
                await flush();
              }
              break;
            }
            case "advanceTime": {
              clock.advance(step.ms);
              await flush();
              break;
            }
          }
        }

        // Re-open hidden nodes view and settle any paced topic refreshes before final equality check.
        if (!nodesVisible) {
          nodesSub = hub.subscribe({ kind: "nodes.list" }, () => {});
          nodesVisible = true;
        }
        clock.advance(1_500);
        await flush();

        // Invariants: hub equals server for every visible chat & view, with NO lost or duplicate messages!
        for (const chatId of [1, 2]) {
          const got = hub.getMessages(chatId);
          const gotIds = got.map((m) => m.id);
          // Zero duplicates
          expect(new Set(gotIds).size).toBe(gotIds.length);
          // Strictly sorted
          for (let i = 1; i < gotIds.length; i++) expect(gotIds[i]!).toBeGreaterThan(gotIds[i - 1]!);
          // Latest 100 messages match server's latest 100 messages identically (no lost messages!)
          const wantTail = serverMessages.get(chatId)!.slice(-100).map((m) => m.id);
          expect(gotIds.slice(-wantTail.length)).toEqual(wantTail);
        }
        expect(hub.getBots()[0]?.name).toBe(`bot-v${botVer}`);
        expect(hub.getNodes()[0]?.name).toBe(`node-v${nodeVer}`);
        const docSnap = hub.snapshot({ kind: "doc.detail", path: "plan.md" }) as { doc?: { version: string } };
        expect(docSnap.doc?.version).toBe(`v${docVer}`);
        invariantChecks += 6;

        for (const s of subs) s.unsubscribe();
        nodesSub?.unsubscribe();
        hub.dispose();
      }),
      { seed, numRuns: CASES },
    );

    expect(opsHit.size).toBe(11);
    for (const f of ["drop", "crash_between_writes", "server_restart", "old_server", "missed_overflow", "hidden_stale_reload"]) {
      expect(faultsHit.has(f), `missing fault ${f}`).toBe(true);
    }
    console.log(
      `MBT data-hub store+sync: seed=${SEEDS.join("+")} cases=${CASES} steps=${totalSteps} ops=${opsHit.size}/11 faults=${[...faultsHit].sort().join(",")} invariantChecks=${invariantChecks}`,
    );
  });
});
