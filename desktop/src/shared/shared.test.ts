import { describe, expect, it } from "vitest";
import { flagsOf, isReadOnly, isVoice, refsOf } from "./api-types";
import { parseFrame } from "./frames";
import { compat, maxBlobBytes } from "./protocol";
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
    expect(portalPath(`blob:${"a".repeat(64)}`)).toBe(`/b/${"a".repeat(64)}`);
    expect(portalPath("chat:3")).toBeNull();
    expect(portalPath("task:abc")).toBeNull();
    expect(portalPath("javascript:alert(1)")).toBeNull();
  });
});
