import { describe, expect, it } from "vitest";
import { parseFrame } from "./frames";

const msg = { id: 5, chat_id: 2, sender: "bot:cos", kind: "text", text: "hi", at: "t", refs: [], attachments: [], flags: {}, hops: 0, client: "" };

describe("frames", () => {
  it("parses only well-formed frames", () => {
    expect(parseFrame(JSON.stringify({ type: "message", chat_id: 2, message: msg }))).toMatchObject({ type: "message" });
    expect(parseFrame(JSON.stringify({ type: "message", chat_id: 3, message: msg }))).toBeNull();
    expect(parseFrame(JSON.stringify({ type: "message", chat_id: 2, message: { id: "x" } }))).toBeNull();
    expect(parseFrame("{not json")).toBeNull();
    expect(parseFrame(JSON.stringify({ type: "who_knows", chat_id: 1 }))).toBeNull();
    expect(parseFrame(JSON.stringify({ type: "hello", protocol: 2, principal: "owner", last: 9 }))).toMatchObject({ capabilities: [], last: 9 });
    expect(parseFrame(JSON.stringify({ type: "chat_removed", chat_id: 4 }))).toEqual({ type: "chat_removed", chat_id: 4 });
  });
});
