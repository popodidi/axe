import { describe, expect, it } from "vitest";
import {
  authorizeTier2Capabilities,
  forWidget,
  isTouchScopeAuthorized,
  NODE_PROTOCOL,
  portalPath,
  TIER2_ALLOWED_VIEW_KINDS,
  validateTier2ViewSpec,
} from "@axe-os/client-core";
import { MANAGE_SCOPES, type HubAction, type ManageType } from "@axe-os/data-hub";
import { flagsOf, isReadOnly, isVoice, refsOf } from "./api-types";
import { HUB_ACTION_TYPES, InvalidPayload, validate } from "./ipc";
import { chatWake, ruleText, rulesOf, workWake } from "./notify-rules";
import { nodeSkew } from "../main/node/node-controller";
import { joinCode, pairingLink, plainHttpRisk, serverUrl, shortKey, validateProfile } from "./profiles";

describe("wire helpers", () => {
  it("reads messages defensively", () => {
    expect(flagsOf({ flags: { buttons: [["A", "a"], ["bad"]], reactions: { owner: "👍", x: 1 }, deleted: true } })).toEqual({
      buttons: [["A", "a"]],
      reactions: { owner: "👍" },
      deleted: true,
    });
    expect(refsOf({ refs: [{ kind: "task", id: "42" }, "doc:a.md", 3] })).toEqual(["task:42", "doc:a.md"]);
    expect(isVoice({ sha256: "", name: "v.webm", mime: "audio/webm;codecs=opus" })).toBe(true);
    expect(isVoice({ sha256: "", name: "song.mp3", mime: "audio/mpeg" })).toBe(false);
    expect(isReadOnly({ kind: "direct", members: [{ principal: "bot:a" }, { principal: "bot:b" }] } as never)).toBe(true);
    expect(isReadOnly({ kind: "direct", members: [{ principal: "owner" }, { principal: "bot:b" }] } as never)).toBe(false);
  });

  it("maps refs to Portal paths", () => {
    expect(portalPath("task:42")).toBe("/tasks/42");
    expect(portalPath("task:#42")).toBe("/tasks/42");
    expect(portalPath("doc:harvis/docs/x.md")).toBe("/d/harvis/docs/x.md");
    // A blob has no unsigned page: Main signs a link for it.
    expect(portalPath(`blob:${"a".repeat(64)}`)).toBeNull();
    expect(portalPath("chat:3")).toBeNull();
    expect(portalPath("task:abc")).toBeNull();
    expect(portalPath("javascript:alert(1)")).toBeNull();
  });
});

describe("multi-node contract (decision D, axe-multi-node-ux.md)", () => {
  it("reads only well-formed axe-desktop://connect links", () => {
    expect(pairingLink("axe-desktop://connect?server=changhao.axe-os.app&code=pr_8x2m")).toEqual({ server: "https://changhao.axe-os.app", host: "changhao.axe-os.app", code: "pr_8x2m" });
    expect(pairingLink("axe-desktop://connect?server=https%3A%2F%2Faxe.example.com%2F&code=ABCD-EFGH-JKLM-NPQR")).toEqual({ server: "https://axe.example.com", host: "axe.example.com", code: "ABCD-EFGH-JKLM-NPQR" });
    // A pairing code (`axe token pair`), alone or beside a join code.
    const pair = `axe_p_${"A".repeat(42)}-`;
    expect(pairingLink(`axe-desktop://connect?server=axe.example.com&pair=${pair}`)).toEqual({ server: "https://axe.example.com", host: "axe.example.com", pair });
    expect(pairingLink(`axe-desktop://connect?server=axe.example.com&pair=${pair}&code=ABCD`)).toEqual({ server: "https://axe.example.com", host: "axe.example.com", pair, code: "ABCD" });
    // Axe Edge's own scheme.
    expect(pairingLink(`axe-desktop-edge://connect?server=axe.example.com&pair=${pair}`)).toEqual({ server: "https://axe.example.com", host: "axe.example.com", pair });
    expect(pairingLink(`axe-desktop-beta://connect?server=axe.example.com&pair=${pair}`)).toBeNull();
    expect(pairingLink("axe-desktop://connect?server=axe.example.com&pair=axe_k_notapaircode")).toBeNull();
    expect(pairingLink(`axe-desktop://connect?server=axe.example.com&pair=${pair}x`)).toBeNull();
    // Plain http on any host: a LAN name, or a domain that resolves to a
    // private address (the server answers only on its configured domain).
    expect(pairingLink("axe-desktop://connect?server=http://axe.hlab&code=abcd")?.server).toBe("http://axe.hlab");
    expect(pairingLink("axe-desktop://connect?server=http://10-0-0-5.nip.io:8790&code=abcd")?.server).toBe("http://10-0-0-5.nip.io:8790");
    for (const bad of [
      "axe-desktop://connect?server=ftp://axe.example.com&code=abcd",
      "axe-desktop://connect?server=https://u:p@axe.example.com&code=abcd",
      "axe-desktop://connect?server=javascript:alert(1)&code=abcd",
      "axe-desktop://connect?server=axe.example.com&code=a",
      "axe-desktop://connect?server=axe.example.com&code=has space",
      "axe-desktop://connect?code=abcd",
      "axe-desktop://disconnect?server=axe.example.com&code=abcd",
      "https://connect?server=axe.example.com&code=abcd",
      "not a url",
    ])
      expect(pairingLink(bad), bad).toBeNull();
  });

  it("takes http and https server URLs on any host, and flags plain http off a LAN", () => {
    for (const u of ["https://axe.example.com", "http://axe.example.com:8790", "http://10-0-0-5.nip.io:8790", "http://axe.hlab", "http://127.0.0.1:8790"]) expect(serverUrl(`${u}/`)).toBe(u);
    for (const bad of ["ftp://axe.example.com", "javascript:alert(1)", "http://u:p@axe.example.com", "http://axe.example.com/?k=1", "http://axe.example.com/#x", `https://a.example/${"x".repeat(2048)}`, "not a url"])
      expect(() => serverUrl(bad), bad).toThrow(InvalidPayload);
    expect(plainHttpRisk("http://10-0-0-5.nip.io:8790")).toBe(true);
    expect(plainHttpRisk("http://axe.example.com")).toBe(true);
    // Only the standard private endings count as a LAN; any other name is
    // accepted above and gets the warning.
    expect(plainHttpRisk("http://axe.hlab")).toBe(true);
    for (const safe of ["https://axe.example.com", "http://axe.local", "http://mac.local:8790", "http://192.168.1.20:8790", "http://10.0.0.5", "http://172.16.0.9:8790", "http://localhost:8790", "http://[::1]:8790", "", "not a url"])
      expect(plainHttpRisk(safe), safe).toBe(false);
  });

  it("validates join codes and node leave options at the boundary", () => {
    expect(joinCode(" ABCD-EFGH ")).toBe("ABCD-EFGH");
    expect(() => joinCode("../x")).toThrow();
    expect(validateProfile.create({ server: { mode: "remote", url: "https://a.example.com" }, node: { enabled: true, joinCode: "ABCD-EFGH" } })[0].node).toEqual({ enabled: true, joinCode: "ABCD-EFGH" });
    expect(() => validateProfile.create({ server: { mode: "local" }, node: { enabled: true, joinCode: "ABCD-EFGH" } })).toThrow(/only for a remote server/);
    expect(validateProfile.update("p", { nodeEnabled: false, removeNode: true })[1]).toEqual({ nodeEnabled: false, removeNode: true });
    expect(() => validateProfile.update("p", { removeNode: true })).toThrow(/only with nodeEnabled false/);
    expect(validateProfile.leave(undefined)[0]).toEqual({});
    // The companion's side, docked width, and full-area sidebar width, per profile.
    expect(validateProfile.update("p", { companionSide: "left", sideWidth: 420, railWidth: 300 })[1]).toEqual({
      companionSide: "left",
      sideWidth: 420,
      railWidth: 300,
    });
    expect(() => validateProfile.update("p", { companionSide: "top" })).toThrow(/left or right/);
    for (const w of [319, 561, 400.5, "400"]) expect(() => validateProfile.update("p", { sideWidth: w })).toThrow(/320 to 560/);
    for (const w of [199, 421, 250.5, "250"]) expect(() => validateProfile.update("p", { railWidth: w })).toThrow(/200 to 420/);
    expect(validateProfile.leave({ removeNode: true })[0]).toEqual({ removeNode: true });
    expect(() => validateProfile.leave({ removeNode: "yes" })).toThrow();
    expect(() => validateProfile.leave({ other: 1 })).toThrow();
  });

  it("shows a node key short, and names Portal pages", () => {
    const key = Buffer.from("7c4e" + "00".repeat(28) + "a91b", "hex").toString("base64url");
    expect(shortKey(key)).toBe("ed25519:7c4e…a91b");
    expect(portalPath("page:runtimes")).toBe("/settings?section=runtimes");
    expect(portalPath("page:nodes")).toBe("/nodes");
    expect(portalPath("page:../admin")).toBeNull();
    expect(portalPath("page:constructor")).toBeNull();
  });

  it("finds the local node below its server's min_protocol", () => {
    const conn = { host: "changhao.axe-os.app", minProtocol: NODE_PROTOCOL + 1 };
    expect(nodeSkew("running", conn, "0.12.0")).toEqual({ host: "changhao.axe-os.app", need: NODE_PROTOCOL + 1, have: NODE_PROTOCOL, version: "0.12.0" });
    expect(nodeSkew("running", { ...conn, minProtocol: NODE_PROTOCOL }, "0.12.0")).toBeNull();
    expect(nodeSkew("off", conn, "0.12.0")).toBeNull();
    expect(nodeSkew("unmanaged", conn, "0.12.0")).toBeNull();
  });
});

describe("notification rules", () => {
  it("validates rule bodies and sink changes before they leave Main", () => {
    expect(validate.rule({ chat: "*", wake: ["message", "mention"] })).toEqual([{ chat: "*", wake: ["message", "mention"] }]);
    expect(validate.rule({ all: true, wake: [] })).toEqual([{ all: true, wake: [] }]);
    expect(validate.removeRule({ bot: "cos" })).toEqual([{ bot: "cos" }]);
    for (const ok of [{ task: 7 }, { bot: "cos" }, { bot: "cos", channel: "telegram" }] as const) expect(validate.placement(ok)).toEqual([ok]);
    for (const bad of [{}, { task: 7, channel: "telegram" }, { channel: "telegram" }, { bot: "cos", task: 7 }, { bot: "cos", channel: "telegram&bot=x" }, { bot: "cos", more: 1 }]) expect(() => validate.placement(bad)).toThrow(InvalidPayload);
    for (const bad of [{ chat: "x", wake: [] }, { all: true, chat: "*", wake: [] }, { service: "db", wake: ["failed"] }, { all: true, wake: ["explode"] }, { label: "p", wake: [] }])
      expect(() => validate.rule(bad)).toThrow(InvalidPayload);
    expect(validate.sink({ sink: "telegram", enabled: true, config: { bot: "cos", delay_seconds: 300 } })).toEqual([{ sink: "telegram", enabled: true, config: { bot: "cos", delay_seconds: 300 } }]);
    const choice = { sink: "desktop", config: { server_notices: "both" } };
    expect(validate.sink(choice)).toEqual([choice]);
    for (const bad of [
      { sink: "email" },
      { sink: "telegram", config: { delay_seconds: 90000 } },
      { sink: "telegram", config: { token: "x" } },
      { sink: "telegram", config: choice.config },
      { sink: "desktop", config: { server_notices: "email" } },
    ])
      expect(() => validate.sink(bad)).toThrow(InvalidPayload);
  });

  it("reads the section's rules out of the subscriptions", () => {
    const r = rulesOf([
      { target_kind: "chat", target_id: "*", wake: ["mention", "observed"] },
      { target_kind: "bot", target_id: "ci", wake: [] },
      { target_kind: "all", target_id: "*", wake: ["new", "escalated", "done"] },
      { target_kind: "service", target_id: "*", wake: ["failed", "crash_loop"] },
      { target_kind: "task", target_id: "12", wake: ["done"] },
    ]);
    expect(r).toMatchObject({ chats: "mentions", observed: true, bots: { ci: "mute" }, escalations: true, doneTasks: true, newTasks: true, services: true, routines: false });
    expect(r.other.map(ruleText)).toEqual(["task 12: done"]);
    expect(chatWake("all", true)).toEqual(["message", "mention", "observed"]);
  });

  const all = (...wake: string[]) => (wake.length ? [{ target_kind: "all", target_id: "*", wake }] : []);

  it.each([
    [[], false, false],
    [["done"], true, false],
    [["new"], false, true],
    [["new", "done"], true, true],
    [["escalated", "blocked"], false, false],
  ])("reads new and done tasks apart: %j", (wake, doneTasks, newTasks) => {
    expect(rulesOf(all(...wake))).toMatchObject({ doneTasks, newTasks });
  });

  it("switches one event of the all rule and keeps the rest", () => {
    expect(workWake([], "all", ["done"], true)).toEqual(["done"]);
    expect(workWake(all("done"), "all", ["new"], true)).toEqual(["done", "new"]);
    expect(workWake(all("new", "blocked", "escalated", "done"), "all", ["new"], false)).toEqual(["blocked", "escalated", "done"]);
    expect(workWake(all("new", "blocked", "escalated", "done"), "all", ["done"], false)).toEqual(["new", "blocked", "escalated"]);
    expect(workWake(all("pending", "escalated"), "all", ["escalated"], false)).toEqual(["pending"]);
    expect(workWake(all("done"), "all", ["done"], true)).toEqual(["done"]);
    expect(workWake(all("done"), "all", ["done"], false)).toEqual([]);
  });

  it("accepts an all rule with every event the server can store on it", () => {
    const wake = ["new", "pending", "blocked", "escalated", "done", "started", "stopped", "failed", "crash_loop", "run_finished", "fired"];
    expect(validate.rule({ all: true, wake })).toEqual([{ all: true, wake }]);
  });
});

describe("hubAction validation", () => {
  it("validates updateChat payloads and rejects invalid fields", () => {
    expect(validate.hubAction({ type: "updateChat", chatId: 12, body: { archived: true } })).toEqual([
      { type: "updateChat", chatId: 12, body: { archived: true } },
    ]);
    expect(validate.hubAction({ type: "updateChat", chatId: 12, body: { archived: false } })).toEqual([
      { type: "updateChat", chatId: 12, body: { archived: false } },
    ]);
    expect(validate.hubAction({ type: "updateChat", chatId: 12, body: { title: "  Renamed thread  " } })).toEqual([
      { type: "updateChat", chatId: 12, body: { title: "Renamed thread" } },
    ]);
    expect(validate.hubAction({ type: "updateChat", chatId: 12, body: { title: "a".repeat(200) } })).toEqual([
      { type: "updateChat", chatId: 12, body: { title: "a".repeat(200) } },
    ]);
    expect(validate.hubAction({ type: "updateChat", chatId: 12, body: { title: "" } })).toEqual([
      { type: "updateChat", chatId: 12, body: { title: "" } },
    ]);
    expect(validate.hubAction({ type: "updateChat", chatId: 12, body: { bot_wake: "all" } })).toEqual([
      { type: "updateChat", chatId: 12, body: { bot_wake: "all" } },
    ]);
    expect(validate.hubAction({ type: "updateChat", chatId: 12, body: { bot_wake: "mention" } })).toEqual([
      { type: "updateChat", chatId: 12, body: { bot_wake: "mention" } },
    ]);
    expect(
      validate.hubAction({
        type: "updateChat",
        chatId: 12,
        body: { title: "  Release triage ", bot_wake: "mention", archived: false },
      }),
    ).toEqual([
      {
        type: "updateChat",
        chatId: 12,
        body: { title: "Release triage", bot_wake: "mention", archived: false },
      },
    ]);

    const badPayloads: unknown[] = [
      { type: "updateChat", chatId: 0, body: { archived: true } },
      { type: "updateChat", chatId: -5, body: { archived: true } },
      { type: "updateChat", chatId: "12", body: { archived: true } },
      { type: "updateChat", chatId: 12, body: null },
      { type: "updateChat", chatId: 12, body: undefined },
      { type: "updateChat", chatId: 12, body: "archived" },
      { type: "updateChat", chatId: 12, body: [] },
      { type: "updateChat", chatId: 12, body: {} },
      { type: "updateChat", chatId: 12, body: { extra: 1 } },
      { type: "updateChat", chatId: 12, body: { archived: true, unknown: "x" } },
      { type: "updateChat", chatId: 12, body: { title: 42 } },
      { type: "updateChat", chatId: 12, body: { title: "a".repeat(201) } },
      { type: "updateChat", chatId: 12, body: { title: "line 1\nline 2" } },
      { type: "updateChat", chatId: 12, body: { title: "line 1\rline 2" } },
      { type: "updateChat", chatId: 12, body: { title: " ".repeat(1025) } },
      { type: "updateChat", chatId: 12, body: { bot_wake: "always" } },
      { type: "updateChat", chatId: 12, body: { bot_wake: "" } },
      { type: "updateChat", chatId: 12, body: { bot_wake: true } },
      { type: "updateChat", chatId: 12, body: { archived: "true" } },
      { type: "updateChat", chatId: 12, body: { archived: 1 } },
      { type: "toString" },
      { type: "constructor" },
      { type: "__proto__" },
    ];
    for (const payload of badPayloads) {
      expect(() => validate.hubAction(payload), JSON.stringify(payload)).toThrow(InvalidPayload);
    }
  });

  it("covers every HubAction type in @axe-os/data-hub", () => {
    const formId = "a".repeat(32);
    const samples: { [K in HubAction["type"]]: Extract<HubAction, { type: K }> } = {
      sendMessage: { type: "sendMessage", chatId: 1, text: "hello", attachments: [], idempotencyKey: "k1" },
      editMessage: { type: "editMessage", chatId: 1, msgId: 2, body: { text: "edited" } },
      pressButton: { type: "pressButton", chatId: 1, msgId: 2, data: "ok", idempotencyKey: "k2" },
      openThread: { type: "openThread", chatId: 1, msgId: 2 },
      startThread: { type: "startThread", chatId: 1, text: "hi", attachments: [], idempotencyKey: "k3", title: "Topic" },
      updateChat: { type: "updateChat", chatId: 1, body: { archived: true } },
      stopRun: { type: "stopRun", chatId: 1 },
      pairChat: { type: "pairChat", bot: "cos" },
      markRead: { type: "markRead", chatId: 1, seq: 5 },
      loadOlderMessages: { type: "loadOlderMessages", chatId: 1, limit: 50 },
      findMessages: { type: "findMessages", chatId: 1, q: "100% ", before: 10 },
      loadMessagesUntil: { type: "loadMessagesUntil", chatId: 1, targetId: 10, limit: 50 },
      loadOlderRunLog: { type: "loadOlderRunLog", source: "bot", runId: 7 },
      resetRunLog: { type: "resetRunLog", source: "task", runId: 7 },
      loadMoreChats: { type: "loadMoreChats", q: "ops", limit: 20 },
      loadMoreThreads: { type: "loadMoreThreads", parentChatId: 1, limit: 20 },
      loadMoreResources: { type: "loadMoreResources", q: "doc", limit: 10 },
      createBot: { type: "createBot", bot: { name: "helper", agent: "claude-1", identity: "" } },
      renameBot: { type: "renameBot", bot: "helper", to: "aide" },
      addRuntime: { type: "addRuntime", harness: "claude-code" },
      installRuntime: { type: "installRuntime", harness: "claude-code" },
      loginRuntime: { type: "loginRuntime", name: "claude-1", method: "oauth" },
      submitForm: { type: "submitForm", formId, sealed: `sealed.v1.${formId}.abc123` },
      setNodeStt: { type: "setNodeStt", node: "local", model: null },
      installNodeStt: { type: "installNodeStt", node: "local", model: "whisper-tiny" },
      cancelNodeStt: { type: "cancelNodeStt", node: "local", model: "whisper-tiny" },
      removeNodeStt: { type: "removeNodeStt", node: "local", model: "whisper-tiny" },
      addPin: { type: "addPin", item: "widget:axe.tasks", size: "wide", before: null },
      setPin: { type: "setPin", item: "doc:notes/plan.md", before: "widget:axe.pulse" },
      removePin: { type: "removePin", item: "widget:axe.tasks" },
      readInbox: { type: "readInbox", group: "task:12", upto: 42 },
      archiveInbox: { type: "archiveInbox", group: "task:12", upto: 42 },
      unarchiveInbox: { type: "unarchiveInbox", body: { group: "task:12", archived: [42], read: [42] } },
      unreadInbox: { type: "unreadInbox", group: "task:12" },
      listInboxEvents: { type: "listInboxEvents", group: "task:12", before: 42, archived: false },
      editBot: { type: "editBot", bot: "helper", edit: { identity: "", agent: "claude-1", repos: [], allow_nodes: ["n2"], max_concurrent_runs: 2 }, expect: { identity: "", repos: ["shop"] } },
      pauseBot: { type: "pauseBot", bot: "helper" },
      resumeBot: { type: "resumeBot", bot: "helper" },
      stopBot: { type: "stopBot", bot: "helper" },
      resetBot: { type: "resetBot", bot: "helper" },
      archiveBot: { type: "archiveBot", bot: "helper", transferTo: "aide" },
      unarchiveBot: { type: "unarchiveBot", bot: "helper" },
      connectTelegram: { type: "connectTelegram", bot: "helper", token: "1:a", takeOver: true },
      editTelegram: { type: "editTelegram", bot: "helper", edit: { ops: true, options: { thinking_activity: false }, token: "1:a", new_bot: true } },
      pairTelegram: { type: "pairTelegram", bot: "helper" },
      disconnectTelegram: { type: "disconnectTelegram", bot: "helper" },
      resetTelegramOwner: { type: "resetTelegramOwner" },
      createJoinCode: { type: "createJoinCode", name: "studio" },
      createPairingCode: { type: "createPairingCode" },
      drainNode: { type: "drainNode", node: "studio", stopServices: true },
      undrainNode: { type: "undrainNode", node: "studio" },
      migrateNode: { type: "migrateNode", node: "studio", to: "cloud", why: "moving", dryRun: true, stop: false, oldNodeStopped: true },
      labelNode: { type: "labelNode", node: "studio", add: ["gpu"], remove: [] },
      rotateNodeKey: { type: "rotateNodeKey", node: "studio", graceSeconds: 0 },
      reconcileNode: { type: "reconcileNode", node: "studio", note: "disk died" },
      removeNode: { type: "removeNode", node: "studio", force: true, note: "sold" },
      cancelAddRuntime: { type: "cancelAddRuntime", name: "codex-2", node: "studio" },
      checkRuntime: { type: "checkRuntime", name: "codex-2", node: "studio" },
      retryRuntime: { type: "retryRuntime", name: "codex-2" },
      upgradeRuntime: { type: "upgradeRuntime", name: "codex-2" },
      nameRuntime: { type: "nameRuntime", name: "codex-2", displayName: "" },
      removeRuntime: { type: "removeRuntime", name: "codex-2" },
      addRule: { type: "addRule", rule: { match: { bot: "helper", channel: "telegram" }, use: [{ node: "studio", harness: "codex-2", effort: "high" }], priority: -1 } },
      removeRule: { type: "removeRule", id: 4 },
    };

    expect([...HUB_ACTION_TYPES].sort()).toEqual(Object.keys(samples).sort());
    for (const action of Object.values(samples)) {
      const [validated] = validate.hubAction(action);
      expect(validated.type).toBe(action.type);
    }
    expect(validate.hubAction(samples.addPin)).toEqual([samples.addPin]);
    const managed = Object.keys(MANAGE_SCOPES) as ManageType[];
    for (const t of managed) expect(validate.hubAction({ ...samples[t], extra: 1 })).toEqual([samples[t]]);
    for (const bad of [
      { type: "editBot", bot: "helper", edit: {} },
      { type: "editBot", bot: "../x", edit: { agent: "claude-1" } },
      { type: "editBot", bot: "helper", edit: { repos: "all" } },
      { type: "editBot", bot: "helper", edit: { identity: "a" }, expect: "a" },
      { type: "editBot", bot: "helper", edit: { identity: "a" }, expect: { identity: 1 } },
      { type: "migrateNode", node: "studio", to: "cloud", why: " " },
      { type: "removeNode", node: "a/b" },
      { type: "rotateNodeKey", node: "studio", graceSeconds: -1 },
      { type: "removeRuntime", name: "../x" },
      { type: "addRule", rule: { match: {}, use: [] } },
      { type: "removeRule", id: "4" },
    ])
      expect(() => validate.hubAction(bad), JSON.stringify(bad)).toThrow(InvalidPayload);
    const secret = "123:" + "s".repeat(300);
    expect(() => validate.hubAction({ type: "connectTelegram", bot: "helper", token: secret })).toThrow(/^token: a string of at most 256 characters$/);
    expect(validate.hubAction(samples.setPin)).toEqual([samples.setPin]);
    for (const bad of [{ item: "task:12" }, { item: "widget:axe.doc" }, { item: "widget:axe.tasks", size: "huge" }, { item: "widget:axe.tasks", before: 4 }])
      expect(() => validate.hubAction({ type: "setPin", ...bad })).toThrow(/item|size/);
  });
});

describe("the management views", () => {
  it("name one bot or node, and refuse bad names", () => {
    expect(validate.hubSubscribe({ kind: "bot.detail", bot: "cos", extra: 1 })).toEqual([{ kind: "bot.detail", bot: "cos" }]);
    expect(validate.hubSubscribe({ kind: "node.detail", node: "studio" })).toEqual([{ kind: "node.detail", node: "studio" }]);
    expect(validate.hubSubscribe({ kind: "node.logs", node: "studio", lines: 500 })).toEqual([{ kind: "node.logs", node: "studio", lines: 500 }]);
    expect(validate.hubSubscribe({ kind: "rules.list" })).toEqual([{ kind: "rules.list" }]);
    expect(validate.hubTouch({ kind: "node.logs", node: "studio" }, { force: true })).toEqual([{ kind: "node.logs", node: "studio" }, { force: true }]);
    expect(validate.hubTouch("rules", undefined)).toEqual(["rules", undefined]);
    for (const bad of [{ kind: "bot.detail", bot: "../x" }, { kind: "node.detail" }, { kind: "node.logs", node: "studio", lines: 5000 }])
      expect(() => validate.hubSubscribe(bad)).toThrow(InvalidPayload);
  });

  it("give a widget no more of a runtime than before", () => {
    const runtime = {
      name: "claude-1", harness: "claude-code", state: "ok", pending: false, healthy: true, never_logged_in: false,
      last_failure: null, logins: [], login_providers: [], quota: null, in_use: 0, until: null,
    };
    const view = { runtimes: [runtime], harnesses: [], not_installed: [], clis: {}, failed_logins: {} };
    const full = { ...view, managed: true, stale: false, key: { fingerprint: "ab" }, runtimes: [{ ...runtime, spend_7d: 3, meter: "spend", providers: [{ id: "x", state: "ok" }] }] };
    const snap = { kind: "runtimes.list" as const, status: "ready" as const, error: null };
    expect(forWidget({ ...snap, view: full })).toEqual({ ...snap, view });
    const other = { kind: "bots.list" as const, status: "ready" as const, bots: [], error: null };
    expect(forWidget(other)).toBe(other);
  });
});

describe("validate runs.list and asks.list views", () => {
  it("keeps the known fields and refuses bad ones", () => {
    expect(validate.hubSubscribe({ kind: "runs.list", source: "bot", live: true, limit: 50, extra: 1 })).toEqual([
      { kind: "runs.list", source: "bot", live: true, limit: 50 },
    ]);
    expect(validate.hubSubscribe({ kind: "runs.list", source: "bot", bot: "cos", context: "axe_chat:12" })).toEqual([{ kind: "runs.list", source: "bot", bot: "cos", context: "axe_chat:12" }]);
    expect(validate.hubSubscribe({ kind: "runs.list", live: false })).toEqual([{ kind: "runs.list" }]);
    expect(() => validate.hubSubscribe({ kind: "runs.list", source: "node" })).toThrow(/source/);
    expect(() => validate.hubSubscribe({ kind: "runs.list", limit: 5000 })).toThrow(/limit/);
    expect(validate.hubSubscribe({ kind: "asks.list", since: "7d", unrated: true, bot: "cos", label: "axe-os" })).toEqual([
      { kind: "asks.list", since: "7d", unrated: true, bot: "cos", label: "axe-os" },
    ]);
    expect(() => validate.hubSubscribe({ kind: "asks.list", unrated: "yes" })).toThrow(/unrated/);
    expect(validate.hubTouch("runs", undefined)).toEqual(["runs", undefined]);
    expect(validate.hubTouch("asks", { force: true })).toEqual(["asks", { force: true }]);
    expect(validate.hubTouch({ kind: "runs.list", source: "task" }, undefined)).toEqual([{ kind: "runs.list", source: "task" }, undefined]);
  });
});

describe("validate the services, node metrics, goals and routines views", () => {
  it("keeps the known fields and refuses bad ones", () => {
    expect(validate.hubSubscribe({ kind: "services.list", owner: "bot:cos", label: "", extra: 1 })).toEqual([{ kind: "services.list", owner: "bot:cos" }]);
    expect(validate.hubSubscribe({ kind: "service.logs", name: "web", lines: 100 })).toEqual([{ kind: "service.logs", name: "web", lines: 100 }]);
    expect(() => validate.hubSubscribe({ kind: "service.logs", name: "" })).toThrow(/name/);
    expect(() => validate.hubSubscribe({ kind: "service.logs", name: "web", lines: 5000 })).toThrow(/lines/);
    expect(validate.hubSubscribe({ kind: "node.metrics", node: "n1", range: "6h" })).toEqual([{ kind: "node.metrics", node: "n1", range: "6h" }]);
    expect(validate.hubSubscribe({ kind: "node.metrics" })).toEqual([{ kind: "node.metrics" }]);
    expect(() => validate.hubSubscribe({ kind: "node.metrics", range: "1y" })).toThrow(/range/);
    expect(validate.hubSubscribe({ kind: "runtimes.list", node: "n1", extra: 1 })).toEqual([{ kind: "runtimes.list", node: "n1" }]);
    expect(validate.hubSubscribe({ kind: "runtimes.list" })).toEqual([{ kind: "runtimes.list" }]);
    expect(() => validate.hubSubscribe({ kind: "runtimes.list", node: 7 })).toThrow(/node/);
    expect(validate.hubSubscribe({ kind: "goals.list", state: "active", bot: "cos" })).toEqual([{ kind: "goals.list", state: "active", bot: "cos" }]);
    expect(validate.hubSubscribe({ kind: "routines.list", label: "ops" })).toEqual([{ kind: "routines.list", label: "ops" }]);
    for (const scope of ["services", "goals", "routines"] as const) {
      expect(validate.hubTouch(scope, { force: true })).toEqual([scope, { force: true }]);
    }
  });
});

describe("Tier-2 operations views", () => {
  const manifest = (views: string[]) =>
    ({ requestedCapabilities: views.map((view) => ({ view, access: "read" })) }) as unknown as Parameters<typeof authorizeTier2Capabilities>[0];

  it("grants the audited services, node metrics, goals and routines views, never a service's log", () => {
    const granted = authorizeTier2Capabilities(manifest(["services.list", "service.logs", "node.metrics", "goals.list", "routines.list", "chat.messages"]));
    expect(granted.map((c) => c.view)).toEqual(["services.list", "node.metrics", "goals.list", "routines.list"]);
    expect(TIER2_ALLOWED_VIEW_KINDS.has("service.logs")).toBe(false);
    for (const kind of ["bot.detail", "node.detail", "node.logs", "rules.list"] as const) expect(TIER2_ALLOWED_VIEW_KINDS.has(kind)).toBe(false);
  });

  it("lets a widget ask stats.attention for its series, zone and heatmap", () => {
    const allowed = new Set(["stats.attention"]);
    expect(validateTier2ViewSpec({ kind: "stats.attention", since: "14d", bot: "cos", stepDays: 1, tz: "Europe/Berlin", heatmapDays: 14, extra: 1 }, allowed)).toEqual({
      ok: true,
      spec: { kind: "stats.attention", since: "14d", bot: "cos", stepDays: 1, tz: "Europe/Berlin", heatmapDays: 14 },
    });
    expect(validateTier2ViewSpec({ kind: "stats.attention", stepDays: 0, tz: "", heatmapDays: 1.5 }, allowed)).toEqual({ ok: true, spec: { kind: "stats.attention" } });
  });

  it("validates their specs and touch scopes", () => {
    const allowed = new Set(["services.list", "node.metrics", "goals.list", "routines.list"]);
    expect(validateTier2ViewSpec({ kind: "services.list", owner: "bot:cos", env: true }, allowed)).toEqual({ ok: true, spec: { kind: "services.list", owner: "bot:cos" } });
    expect(validateTier2ViewSpec({ kind: "node.metrics", node: "n1", range: "24h" }, allowed)).toEqual({ ok: true, spec: { kind: "node.metrics", node: "n1", range: "24h" } });
    expect(validateTier2ViewSpec({ kind: "node.metrics", range: "1y" }, allowed).ok).toBe(false);
    // A node's runtimes need the same grant as the default node's.
    expect(validateTier2ViewSpec({ kind: "runtimes.list", node: "n1" }, allowed).ok).toBe(false);
    expect(validateTier2ViewSpec({ kind: "runtimes.list", node: "n1" }, new Set(["runtimes.list"]))).toEqual({ ok: true, spec: { kind: "runtimes.list", node: "n1" } });
    expect(validateTier2ViewSpec({ kind: "runtimes.list" }, new Set(["runtimes.list"]))).toEqual({ ok: true, spec: { kind: "runtimes.list" } });
    expect(validateTier2ViewSpec({ kind: "goals.list", state: "active" }, allowed)).toEqual({ ok: true, spec: { kind: "goals.list", state: "active" } });
    expect(validateTier2ViewSpec({ kind: "routines.list" }, allowed)).toEqual({ ok: true, spec: { kind: "routines.list" } });
    expect(validateTier2ViewSpec({ kind: "service.logs", name: "web" }, new Set(["service.logs"])).ok).toBe(false);
    expect(validateTier2ViewSpec({ kind: "goals.list" }, new Set(["services.list"])).ok).toBe(false);
    expect(isTouchScopeAuthorized("services", allowed)).toBe(true);
    expect(isTouchScopeAuthorized("goals", allowed)).toBe(true);
    expect(isTouchScopeAuthorized("routines", allowed)).toBe(true);
    expect(isTouchScopeAuthorized("nodes", new Set(["node.metrics"]))).toBe(true);
    expect(isTouchScopeAuthorized("services", new Set(["goals.list"]))).toBe(false);
  });
});
