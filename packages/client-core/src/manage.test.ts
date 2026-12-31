import { readFileSync } from "node:fs";
import type { Result } from "@axe-os/api-types";
import { MANAGE_SCOPES, serverHas, TOO_OLD, type ManageAction, type ManageType } from "@axe-os/data-hub";
import { describe, expect, it } from "vitest";
import { ServerLink, type LinkSocket } from "./server-link";

/** A link to a server at `protocol` that answers every write with `reply`. */
async function link(protocol = 6, reply: (path: string) => { status?: number; body: unknown } = () => ({ body: { ok: true } })) {
  const seen: { method: string; path: string; body: unknown }[] = [];
  const l = new ServerLink(
    { serverUrl: "https://axe.example.com", bearerToken: "key" },
    {
      client: "test",
      timers: { setTimeout: () => 0, clearTimeout: () => {} },
      fetch: async (url, init) => {
        const path = url.slice("https://axe.example.com".length);
        if (path === "/healthz") return { ok: true, status: 200, text: async () => "" };
        if (path === "/api/version") return { ok: true, status: 200, text: async () => JSON.stringify({ version: "0.18.0", protocol }) };
        seen.push({ method: init.method, path, body: init.body === undefined ? undefined : JSON.parse(init.body) });
        const { status = 200, body } = reply(path);
        return { ok: status < 400, status, text: async () => JSON.stringify(body) };
      },
      openWs: () => ({ on: () => {}, close: () => {} }) as unknown as LinkSocket,
    },
  );
  await l.start();
  return { l, seen };
}

const rule = { match: { bot: "cos" }, use: [{ harness: "claude-code", model: "opus" }], priority: 5 };

/** Every write with the request it is: method, path and body. */
const WRITES: { [K in ManageType]: [Omit<Extract<ManageAction, { type: K }>, "type">, string, string, unknown] } = {
  editBot: [{ bot: "cos", edit: { agent: "codex-1", backup: "none" } }, "PATCH", "/api/bots/cos", { agent: "codex-1", backup: "none", why: "edited in Axe" }],
  pauseBot: [{ bot: "cos" }, "POST", "/api/bots/cos/pause", {}],
  resumeBot: [{ bot: "cos" }, "POST", "/api/bots/cos/resume", {}],
  stopBot: [{ bot: "cos" }, "POST", "/api/bots/cos/stop", {}],
  resetBot: [{ bot: "cos" }, "POST", "/api/bots/cos/reset", {}],
  archiveBot: [{ bot: "cos", transferTo: "ops" }, "POST", "/api/bots/cos/archive", { transfer_to: "bot:ops" }],
  unarchiveBot: [{ bot: "cos" }, "POST", "/api/bots/cos/unarchive", {}],
  connectTelegram: [{ bot: "cos", token: "1:secret" }, "PUT", "/api/bots/cos/channels/telegram", { token: "1:secret", take_over: false }],
  editTelegram: [{ bot: "cos", edit: { options: { thinking_activity: true } } }, "PATCH", "/api/bots/cos/channels/telegram", { options: { thinking_activity: true } }],
  pairTelegram: [{ bot: "cos" }, "POST", "/api/bots/cos/channels/telegram/pair", {}],
  disconnectTelegram: [{ bot: "cos" }, "DELETE", "/api/bots/cos/channels/telegram", {}],
  resetTelegramOwner: [{}, "DELETE", "/api/owner/identities/telegram", {}],
  createJoinCode: [{ name: "studio" }, "POST", "/api/nodes/join-codes", { name: "studio" }],
  createPairingCode: [{}, "POST", "/api/tokens/pairing", {}],
  drainNode: [{ node: "studio", stopServices: true }, "POST", "/api/nodes/studio/drain", { stop_services: true }],
  undrainNode: [{ node: "studio" }, "POST", "/api/nodes/studio/undrain", {}],
  migrateNode: [{ node: "studio", to: "cloud", why: "moving" }, "POST", "/api/nodes/studio/migrate", { to: "cloud", why: "moving", dry_run: false, stop: false }],
  labelNode: [{ node: "studio", add: ["gpu"], remove: ["old"] }, "PATCH", "/api/nodes/studio", { label: ["gpu"], unlabel: ["old"] }],
  rotateNodeKey: [{ node: "studio", graceSeconds: 0 }, "POST", "/api/nodes/studio/rotate-key", { grace_seconds: 0 }],
  reconcileNode: [{ node: "studio", note: "disk died" }, "POST", "/api/nodes/studio/reconcile", { note: "disk died" }],
  removeNode: [{ node: "studio" }, "DELETE", "/api/nodes/studio", { force: false }],
  cancelAddRuntime: [{ name: "codex-2", node: "studio" }, "DELETE", "/api/runtimes/codex-2?pending=1&node=studio", {}],
  checkRuntime: [{ name: "codex-2", node: "studio" }, "POST", "/api/runtimes/codex-2/check?node=studio", {}],
  retryRuntime: [{ name: "codex-2", node: "studio" }, "POST", "/api/runtimes/codex-2/retry?node=studio", {}],
  upgradeRuntime: [{ name: "codex-2", node: "studio" }, "POST", "/api/runtimes/upgrade?node=studio", { runtime: "codex-2" }],
  nameRuntime: [{ name: "codex-2", displayName: "Night shift", node: "studio" }, "POST", "/api/runtimes/codex-2/name?node=studio", { display_name: "Night shift" }],
  removeRuntime: [{ name: "codex-2", node: "studio" }, "DELETE", "/api/runtimes/codex-2?node=studio", {}],
  addRule: [{ rule }, "POST", "/api/rules", { rule }],
  removeRule: [{ id: 4 }, "DELETE", "/api/rules/4", {}],
};
const types = Object.keys(MANAGE_SCOPES) as ManageType[];
const action = (t: ManageType) => ({ type: t, ...WRITES[t][0] }) as ManageAction;

/** The server's own list of its routes (`service_catalog.rs` pins it). */
const catalog = JSON.stringify(JSON.parse(readFileSync(new URL("../../../crates/axe/tests/fixtures/service_catalog_golden.json", import.meta.url), "utf8")));

describe.each(types)("%s", (t) => {
  const [, method, path, body] = WRITES[t];

  it("sends its request once, to a route the server has", async () => {
    const { l, seen } = await link(6, () => ({ body: { answer: 1 } }));
    expect(await l.manage(action(t))).toEqual({ ok: true, value: { answer: 1 } });
    expect(seen).toEqual([{ method, path, body }]);
    const route = path
      .replace(/\?.*/, "")
      .replace(/^(\/api\/bots\/)[^/]+/, "$1{name}")
      .replace("/channels/telegram", "/channels/{kind}")
      .replace("/identities/telegram", "/identities/{kind}")
      .replace(/^(\/api\/nodes\/)(?!join-codes)[^/]+/, "$1{name}")
      .replace(/^(\/api\/runtimes\/)(?!upgrade)[^/]+/, "$1{name}")
      .replace(/^(\/api\/rules\/)[^/]+/, "$1{id}");
    expect(catalog).toMatch(new RegExp(`"method":"${method}","path":"${route.replace(/[{}]/g, "\\$&")}"|"path":"${route.replace(/[{}]/g, "\\$&")}","method":"${method}"`));
  });

  it("keeps the server's refusal, and tries nothing again", async () => {
    for (const status of [403, 404, 409, 500]) {
      const { l, seen } = await link(6, () => ({ status, body: { error: "not now" } }));
      expect(await l.manage(action(t))).toEqual({ ok: false, status, error: "not now" });
      expect(seen).toHaveLength(1);
    }
  });

  it("says so when the server has no such route", async () => {
    const missing = { ok: false, status: 501, error: TOO_OLD };
    const none = await link(6, (p) => ({ status: 404, body: { error: `no route for ${method} ${p}` } }));
    expect(await none.l.manage(action(t))).toEqual(missing);
    const other = await link(6, () => ({ status: 405, body: {} }));
    expect(await other.l.manage(action(t))).toEqual(missing);
  });
});

describe("an older server", () => {
  const nodeRule: ManageAction = { type: "addRule", rule: { match: {}, use: [{ node: "studio", harness: "codex-1" }] } };
  const channelRule: ManageAction = { type: "addRule", rule: { match: { channel: "telegram" }, use: [{ harness: "codex" }] } };
  const allow: ManageAction = { type: "editBot", bot: "cos", edit: { allow_nodes: ["cloud"] } };
  const disallow: ManageAction = { type: "editBot", bot: "cos", edit: { disallow_nodes: ["cloud"] } };

  it.each([
    ["a bot's allowed nodes", allow, "allowedNodes", 3],
    ["dropping one of them", disallow, "allowedNodes", 3],
    ["a rule for one node", nodeRule, "ruleNode", 3],
    ["a rule for one channel", channelRule, "ruleChannel", 4],
    ["a runtime's name", action("nameRuntime"), "runtimeName", 6],
  ] as const)("is never sent %s, which it would ignore", async (_, a, feature, since) => {
    const old = await link(since - 1);
    expect(await old.l.manage(a)).toEqual({ ok: false, status: 501, error: TOO_OLD });
    expect(old.seen).toEqual([]);
    expect([serverHas(since - 1, feature), serverHas(since, feature)]).toEqual([false, true]);
    const now = await link(since);
    expect(await now.l.manage(a)).toMatchObject({ ok: true });
  });

  it("takes everything else", async () => {
    const { l, seen } = await link(2);
    const all = types.filter((t) => t !== "nameRuntime");
    for (const t of all) expect(((await l.manage(action(t))) as Result<unknown>).ok, t).toBe(true);
    expect(seen).toHaveLength(all.length);
  });
});

it("names are one path segment", async () => {
  const { l, seen } = await link();
  await l.manage({ type: "pauseBot", bot: "a/../b?c" });
  await l.manage({ type: "checkRuntime", name: "x/y", node: "a&b" });
  expect(seen.map((s) => s.path)).toEqual(["/api/bots/a%2F..%2Fb%3Fc/pause", "/api/runtimes/x%2Fy/check?node=a%26b"]);
});

describe("reads", () => {
  it("one bot with its channels, and refuses when either is refused", async () => {
    const answer = (p: string) => ({ body: p.endsWith("/channels") ? { channels: [{ id: 1, kind: "telegram" }] } : { name: "cos" } });
    const { l, seen } = await link(6, answer);
    expect(await l.getBot("cos")).toEqual({ ok: true, value: { bot: { name: "cos" }, channels: [{ id: 1, kind: "telegram" }] } });
    expect(seen.map((s) => s.path)).toEqual(["/api/bots/cos", "/api/bots/cos/channels"]);
    for (const part of ["/api/bots/cos", "/api/bots/cos/channels"]) {
      const no = await link(6, (p) => (p === part ? { status: 403, body: { error: "no" } } : answer(p)));
      expect(await no.l.getBot("cos")).toEqual({ ok: false, status: 403, error: "no" });
    }
  });

  it("one node, its log and the rules", async () => {
    const { l, seen } = await link(6, (p) => ({ body: p === "/api/rules" ? [{ id: 1 }] : { node: "studio", lines: ["a"] } }));
    await l.getNode("studio");
    expect(await l.getNodeLogs("studio", 50)).toEqual({ ok: true, value: { node: "studio", lines: ["a"] } });
    await l.getNodeLogs("studio");
    expect(await l.listRules()).toEqual({ ok: true, value: [{ id: 1 }] });
    expect(seen.map((s) => `${s.method} ${s.path}`)).toEqual(["GET /api/nodes/studio", "GET /api/nodes/studio/logs?lines=50", "GET /api/nodes/studio/logs", "GET /api/rules"]);
  });
});
