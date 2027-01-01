import type { BotView, NodeDetail, Rule } from "@axe-os/api-types";
import { describe, expect, it, vi } from "vitest";
import { AxeDataHub } from "./hub";
import { CHANGED, MANAGE_SCOPES, SAVES, type ManageAction } from "./manage";
import type { AxeTransport } from "./types";

const flush = async () => {
  for (let i = 0; i < 3; i++) await new Promise<void>((r) => setTimeout(r, 0));
};
const bot = { bot: { name: "cos" }, channels: [] } as unknown as BotView;
const node = { name: "studio" } as NodeDetail;
const rule = { id: 1, match: {}, use: [{ harness: "codex" }], priority: 0 } as unknown as Rule;

function open(over: Partial<AxeTransport> = {}) {
  const t = {
    getBot: vi.fn(async () => ({ ok: true as const, value: bot })),
    getNode: vi.fn(async () => ({ ok: true as const, value: node })),
    getNodeLogs: vi.fn(async () => ({ ok: true as const, value: { node: "studio", lines: ["up"] } })),
    listRules: vi.fn(async () => ({ ok: true as const, value: [rule] })),
    manage: vi.fn(async () => ({ ok: true as const, value: {} })),
  };
  const hub = new AxeDataHub({ transport: { ...t, ...over } as unknown as AxeTransport, coalesceMs: 0, topicPaceMs: 0 });
  return { t, hub };
}
const VIEWS = [{ kind: "bot.detail", bot: "cos" }, { kind: "node.detail", node: "studio" }, { kind: "node.logs", node: "studio", lines: 50 }, { kind: "rules.list" }] as const;

describe("the management views", () => {
  it("show one bot, one node, its log and the rules", async () => {
    const { t, hub } = open();
    for (const v of VIEWS) hub.subscribe(v, () => {});
    await flush();
    expect(VIEWS.map((v) => hub.snapshot(v))).toMatchObject([
      { ...VIEWS[0], status: "ready", detail: bot, error: null, stale: false },
      { ...VIEWS[1], status: "ready", detail: node, error: null, stale: false },
      { ...VIEWS[2], status: "ready", log: ["up"], error: null, stale: false },
      { ...VIEWS[3], status: "ready", rules: [rule], error: null, stale: false },
    ]);
    expect(t.getNodeLogs).toHaveBeenCalledWith("studio", 50, expect.anything());
  });

  it("read again on the change that is theirs; a log only when asked", async () => {
    const { t, hub } = open();
    for (const v of VIEWS) hub.subscribe(v, () => {});
    await flush();
    const reads = () => [t.getBot, t.getNode, t.getNodeLogs, t.listRules].map((f) => f.mock.calls.length);
    expect(reads()).toEqual([1, 1, 1, 1]);
    hub.applyEvent({ type: "topics_changed", seq: 1, topics: ["node"] });
    await flush();
    expect(reads()).toEqual([1, 2, 1, 1]);
    hub.applyEvent({ type: "topics_changed", seq: 2, topics: ["bot:3"] });
    await flush();
    expect(reads()).toEqual([2, 2, 1, 1]);
    // A rule written elsewhere names no topic.
    hub.applyEvent({ type: "topics_changed", seq: 3, topics: ["*"] });
    await flush();
    expect(reads()).toEqual([3, 3, 1, 2]);
    hub.touch({ kind: "node.logs", node: "studio", lines: 50 }, { force: true });
    await flush();
    expect(reads()).toEqual([3, 3, 2, 2]);
  });

  it("say why a read was refused", async () => {
    const { hub } = open({ getBot: async () => ({ ok: false, status: 404, error: "no bot cos" }) });
    hub.subscribe(VIEWS[0], () => {});
    await flush();
    expect(hub.snapshot(VIEWS[0])).toMatchObject({ status: "error", detail: null, error: "no bot cos" });
  });
});

describe("a management write", () => {
  const read = { bots: "getBot", nodes: "getNode", rules: "listRules" } as const;

  it("reads again what it changed, and nothing when it is refused", async () => {
    const writes: ManageAction[] = [{ type: "pauseBot", bot: "cos" }, { type: "drainNode", node: "studio" }, { type: "removeRule", id: 1 }, { type: "createPairingCode" }];
    for (const a of writes)
      for (const ok of [true, false]) {
        const refusal = { ok: false as const, status: 409, error: "busy" };
        const manage = vi.fn(async () => (ok ? { ok: true as const, value: {} } : refusal));
        const { t, hub } = open({ manage: manage as unknown as AxeTransport["manage"] });
        for (const v of VIEWS) hub.subscribe(v, () => {});
        await flush();
        expect(await hub.action(a)).toEqual(ok ? { ok: true, value: {} } : refusal);
        await flush();
        expect(manage).toHaveBeenCalledTimes(1);
        for (const [scope, f] of Object.entries(read))
          expect(t[f].mock.calls.length, `${a.type} ${scope}`).toBe(ok && (MANAGE_SCOPES[a.type] as readonly string[]).includes(scope) ? 2 : 1);
      }
  });

  it("that saves a value answers once it is read back, also past a read from before it", async () => {
    // Every read answers with what the server has when it is asked, and only when let go.
    let saved = "old";
    let waiting: (() => void)[] = [];
    let slow = false;
    const read = <T,>(of: (v: string) => T) => async () => {
      const value = of(saved);
      if (slow) await new Promise<void>((r) => waiting.push(r));
      return { ok: true as const, value };
    };
    const { hub } = open({
      listBots: read((v) => [{ name: "cos", agent: v }]) as unknown as AxeTransport["listBots"],
      listNodes: read((v) => [{ name: "studio", state: v }]) as unknown as AxeTransport["listNodes"],
      getRuntimes: read((v) => ({ runtimes: [v] })) as unknown as AxeTransport["getRuntimes"],
      getBot: read((v) => ({ bot: { name: "cos", identity: v }, channels: [] })) as unknown as AxeTransport["getBot"],
      getNode: read((v) => ({ name: "studio", labels: [v] })) as unknown as AxeTransport["getNode"],
      listRules: read((v) => [{ id: 1, use: [v] }]) as unknown as AxeTransport["listRules"],
      manage: (async () => {
        saved = "new";
        return { ok: true, value: {} };
      }) as unknown as AxeTransport["manage"],
    });
    const views = { bots: [{ kind: "bots.list" }, VIEWS[0]], nodes: [{ kind: "nodes.list" }, VIEWS[1]], runtimes: [{ kind: "runtimes.list" }, { kind: "runtimes.list", node: "studio" }], rules: [VIEWS[3]] } as const;
    for (const v of Object.values(views).flat()) hub.subscribe(v, () => {});
    await flush();
    for (const type of SAVES) {
      saved = "old";
      slow = false;
      for (const scope of MANAGE_SCOPES[type]) hub.touch(scope, { force: true });
      await flush();
      slow = true;
      // These leave before the write, and answer after it.
      for (const scope of MANAGE_SCOPES[type]) hub.touch(scope, { force: true });
      const seen = () => MANAGE_SCOPES[type].flatMap((scope) => views[scope].map((v) => JSON.stringify(hub.snapshot(v))));
      let answered = false;
      const done = hub.action({ type, bot: "cos", node: "studio", name: "r", id: 1, edit: {} } as unknown as ManageAction).then((r) => {
        answered = true;
        expect(r, type).toEqual({ ok: true, value: {} });
        for (const v of seen()) expect(v, type).toMatch(/"new"/);
      });
      await flush();
      expect(answered, type).toBe(false);
      while (!answered) {
        for (const go of waiting.splice(0)) go();
        await flush();
      }
      await done;
    }
    waiting = [];
  });

  it("waits for the read that takes the place of its own, and for no later one", async () => {
    const reads: (() => void)[] = [];
    let slow = false;
    const getBot = async () => {
      if (slow) await new Promise<void>((r) => reads.push(r));
      return { ok: true as const, value: bot };
    };
    const { hub } = open({ getBot: getBot as unknown as AxeTransport["getBot"] });
    hub.subscribe(VIEWS[0], () => {});
    await flush();
    slow = true;
    let answered = false;
    void hub.action({ type: "editBot", bot: "cos", edit: { identity: "Mine" } }).then(() => (answered = true));
    await flush();
    hub.touch("bots", { force: true });
    expect(reads).toHaveLength(2);
    reads[0]!();
    await flush();
    expect(answered).toBe(false);
    reads[1]!();
    hub.touch("rules", { force: true });
    await flush();
    expect(answered).toBe(true);
  });

  it("went through also when it cannot be read back", async () => {
    let up = true;
    const { hub } = open({ getBot: (async () => (up ? { ok: true, value: bot } : { ok: false, status: 0, error: "the server did not answer in time" })) as unknown as AxeTransport["getBot"] });
    hub.subscribe(VIEWS[0], () => {});
    await flush();
    up = false;
    expect(await hub.action({ type: "editBot", bot: "cos", edit: { identity: "Mine" } })).toEqual({ ok: true, value: {} });
  });

  it("hands a secret to its caller and keeps none", async () => {
    const { hub } = open({ manage: (async () => ({ ok: true, value: { secret: "axe_s3cret" } })) as unknown as AxeTransport["manage"] });
    for (const v of VIEWS) hub.subscribe(v, () => {});
    await flush();
    expect(await hub.action({ type: "rotateNodeKey", node: "studio" })).toEqual({ ok: true, value: { secret: "axe_s3cret" } });
    await hub.action({ type: "connectTelegram", bot: "cos", token: "1:t0ken" });
    await flush();
    const seen = new Set<unknown>();
    const held = JSON.stringify(hub, (_k, v: unknown) => {
      if (typeof v !== "object" || v === null) return typeof v === "function" ? undefined : v;
      if (seen.has(v)) return undefined;
      seen.add(v);
      return v instanceof Map ? [...v] : v instanceof Set ? [...v] : v;
    });
    expect(held).toContain("studio");
    expect(held).not.toMatch(/s3cret|t0ken/);
  });

  it("made from a text the bot has changed since is not sent", async () => {
    const was = { name: "cos", identity: "Old", conduct: "", repos: null };
    const getBot = vi.fn(async () => ({ ok: true as const, value: { bot: was, channels: [] } as unknown as BotView }));
    const { t, hub } = open({ getBot });
    const edit = { identity: "Mine" };
    expect(await hub.action({ type: "editBot", bot: "cos", edit, expect: { identity: "Older" } })).toEqual({ ok: false, status: CHANGED, error: "cos's identity changed meanwhile" });
    expect(t.manage).not.toHaveBeenCalled();
    expect(await hub.action({ type: "editBot", bot: "cos", edit, expect: { identity: "Old", repos: [] } })).toMatchObject({ ok: true });
    expect(t.manage).toHaveBeenCalledTimes(1);
    // What cannot be checked is not written.
    const refused = open({ getBot: (async () => ({ ok: false, status: 503, error: "down" })) as unknown as AxeTransport["getBot"] });
    expect(await refused.hub.action({ type: "editBot", bot: "cos", edit, expect: { identity: "Old" } })).toMatchObject({ ok: false, status: 503 });
    expect(refused.t.manage).not.toHaveBeenCalled();
  });

  it("is refused on a client that sends none", async () => {
    const { hub } = open({ manage: undefined });
    expect(await hub.action({ type: "pauseBot", bot: "cos" })).toEqual({ ok: false, status: 501, error: "pauseBot not supported" });
  });
});
