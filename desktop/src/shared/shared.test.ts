import { describe, expect, it } from "vitest";
import { flagsOf, isReadOnly, isVoice, refsOf } from "./api-types";
import { parseFrame } from "./frames";
import { InvalidPayload, validate } from "./ipc";
import { chatWake, ruleText, rulesOf, workWake } from "./notify-rules";
import { nodeSkew } from "../main/node/node-controller";
import { joinCode, pairingLink, shortKey, validateProfile } from "./profiles";
import { compat, maxBlobBytes, NODE_PROTOCOL } from "./protocol";
import { portalPath } from "./refs";

const msg = { id: 5, chat_id: 2, sender: "bot:cos", kind: "text", text: "hi", at: "t", refs: [], attachments: [], flags: {}, hops: 0, client: "" };

describe("wire helpers", () => {
  it("parses only well-formed frames", () => {
    expect(parseFrame(JSON.stringify({ type: "message", chat_id: 2, message: msg }))).toMatchObject({ type: "message" });
    expect(parseFrame(JSON.stringify({ type: "message", chat_id: 3, message: msg }))).toBeNull();
    expect(parseFrame(JSON.stringify({ type: "message", chat_id: 2, message: { id: "x" } }))).toBeNull();
    expect(parseFrame("{not json")).toBeNull();
    expect(parseFrame(JSON.stringify({ type: "who_knows", chat_id: 1 }))).toBeNull();
    expect(parseFrame(JSON.stringify({ type: "hello", protocol: 2, principal: "owner", last: 9 }))).toMatchObject({ capabilities: [], last: 9 });
    expect(parseFrame(JSON.stringify({ type: "chat_removed", chat_id: 4 }))).toEqual({ type: "chat_removed", chat_id: 4 });
  });

  it("negotiates by protocol overlap, not by version", () => {
    expect(compat({ protocol: 2, min_protocol: 0 })).toEqual({ ok: true });
    expect(compat({ protocol: 5, min_protocol: 2 })).toEqual({ ok: true });
    expect(compat({ protocol: 5, min_protocol: 3 })).toEqual({ ok: false, reason: "client_too_old", need: 3 });
    expect(compat({ protocol: 1, min_protocol: 0 })).toEqual({ ok: false, reason: "server_too_old", have: 1 });
    expect(maxBlobBytes({ capabilities: ["chat_threads", "max_blob_bytes:1048576"] })).toBe(1048576);
    expect(maxBlobBytes({ max_blob_bytes: 7 })).toBe(7);
    expect(maxBlobBytes({})).toBeNull();
  });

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
  it("pins the bundled node's protocol to axe's own", async () => {
    const { readFileSync } = await import("node:fs");
    const rust = readFileSync(new URL("../../../crates/axe-core/src/version.rs", import.meta.url), "utf8");
    expect(Number(/pub const PROTOCOL: u32 = (\d+);/.exec(rust)?.[1])).toBe(NODE_PROTOCOL);
  });

  it("reads only well-formed axe-desktop://connect links", () => {
    expect(pairingLink("axe-desktop://connect?server=changhao.axe-os.app&code=pr_8x2m")).toEqual({ server: "https://changhao.axe-os.app", host: "changhao.axe-os.app", code: "pr_8x2m" });
    expect(pairingLink("axe-desktop://connect?server=https%3A%2F%2Faxe.example.com%2F&code=ABCD-EFGH-JKLM-NPQR")).toEqual({ server: "https://axe.example.com", host: "axe.example.com", code: "ABCD-EFGH-JKLM-NPQR" });
    // A pairing code (`axe token pair`), alone or beside a join code.
    const pair = `axe_p_${"A".repeat(42)}-`;
    expect(pairingLink(`axe-desktop://connect?server=axe.example.com&pair=${pair}`)).toEqual({ server: "https://axe.example.com", host: "axe.example.com", pair });
    expect(pairingLink(`axe-desktop://connect?server=axe.example.com&pair=${pair}&code=ABCD`)).toEqual({ server: "https://axe.example.com", host: "axe.example.com", pair, code: "ABCD" });
    expect(pairingLink("axe-desktop://connect?server=axe.example.com&pair=axe_k_notapaircode")).toBeNull();
    expect(pairingLink(`axe-desktop://connect?server=axe.example.com&pair=${pair}x`)).toBeNull();
    // A LAN server may be plain http; the internet may not.
    expect(pairingLink("axe-desktop://connect?server=http://axe.hlab&code=abcd")?.server).toBe("http://axe.hlab");
    for (const bad of [
      "axe-desktop://connect?server=http://evil.example.com&code=abcd",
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
    expect(portalPath("page:runtimes")).toBe("/runtimes");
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
    for (const bad of [{ chat: "x", wake: [] }, { all: true, chat: "*", wake: [] }, { service: "db", wake: ["failed"] }, { all: true, wake: ["explode"] }, { label: "p", wake: [] }])
      expect(() => validate.rule(bad)).toThrow(InvalidPayload);
    expect(validate.sink({ sink: "telegram", enabled: true, config: { bot: "cos", delay_seconds: 300 } })).toEqual([{ sink: "telegram", enabled: true, config: { bot: "cos", delay_seconds: 300 } }]);
    for (const bad of [{ sink: "email" }, { sink: "telegram", config: { delay_seconds: 90000 } }, { sink: "telegram", config: { token: "x" } }])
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
    expect(r).toMatchObject({ chats: "mentions", observed: true, bots: { ci: "mute" }, escalations: true, newDone: true, services: true, routines: false });
    expect(r.other.map(ruleText)).toEqual(["task 12: done"]);
    expect([workWake(true, false), workWake(false, false), chatWake("all", true)]).toEqual([["escalated"], null, ["message", "mention", "observed"]]);
  });
});
