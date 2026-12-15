import { describe, expect, it } from "vitest";
import type { Wake } from "./bots";
import { contextName, contextOptions, wakeKind, wakeSummary } from "./wake-summary";

// Shapes of the redacted wake view as the server sends them (task 3510).
const base: Wake = {
  id: 1,
  kind: "wake",
  body: "",
  due_at: "2026-12-14T14:04:00Z",
  created_at: "2026-12-14T14:04:00Z",
  actor: "axe",
  run_id: 7,
  delivered_via: "prompt",
  redelivered: false,
  message: null,
  context: "background",
};
const msg = (kind: string, extra = {}) => ({ id: 9166, kind, at: "", text: "", ...extra });

describe("wakeSummary", () => {
  it("shows a wake's note", () => {
    expect(wakeSummary({ ...base, body: "Subscribed task events, 1" })).toBe(
      "Subscribed task events, 1",
    );
  });
  it("names a redacted owner note and a portal wake", () => {
    expect(wakeSummary({ ...base, actor: "owner" })).toBe(
      "Note from the owner (its text stays in Telegram)",
    );
    expect(wakeSummary({ ...base, actor: "owner", client: "axe_control_plane" })).toBe(
      "Wake from the portal",
    );
    expect(wakeSummary({ ...base, actor: "bot:hlab-admin" })).toBe(
      "Wake from hlab-admin, no note",
    );
  });
  it("summarises a message from its metadata", () => {
    const w = { ...base, kind: "message", actor: "owner", context: "telegram:42" };
    expect(wakeSummary({ ...w, message: msg("photo") })).toBe(
      "Photo from the owner · message #9166",
    );
    expect(wakeSummary({ ...w, message: msg("reaction", { reply_to: 9515 }) })).toBe(
      "Reaction from the owner · reply to #9515 · message #9166",
    );
    expect(wakeSummary({ ...w, message: msg("sticker") })).toBe(
      "sticker message from the owner · message #9166",
    );
  });
  it("summarises a chat message with its sender and chat", () => {
    const w = {
      ...base,
      kind: "message",
      actor: "bot:hlab-admin",
      context: "axe_chat:1",
      message: msg("text", { id: 3, chat: 1, sender: "bot:hlab-admin", reply_to: 2 }),
    };
    expect(wakeSummary(w)).toBe("Text message from hlab-admin · chat 1 · reply to #2 · message #3");
    expect(wakeKind(w)).toBe("Chat");
  });
  it("names a button press with its data and card", () => {
    const w = { ...base, kind: "button", actor: "owner" };
    expect(wakeSummary({ ...w, message: msg("button", { text: "t3258_a", reply_to: 9153 }) })).toBe(
      "Pressed button t3258_a on message #9153",
    );
    expect(wakeSummary({ ...w, message: msg("button") })).toBe("Pressed a button");
    expect(wakeKind(w)).toBe("Button");
  });
  it("is never empty", () => {
    for (const kind of ["wake", "message", "button", ""]) {
      for (const actor of ["owner", "axe", "bot:x", "schedule:s"]) {
        for (const message of [null, msg("text"), msg("voice")]) {
          expect(wakeSummary({ ...base, kind, actor, message }).trim()).not.toBe("");
        }
      }
    }
  });
});

describe("contextName", () => {
  const contexts = [
    { context_key: "axe_chat:1", channel: "axe_chat", label: "Bot chat with hlab-admin" },
  ];
  it("uses the server's label, else the key's rule", () => {
    expect(contextName("axe_chat:1", contexts)).toBe("Bot chat with hlab-admin");
    expect(contextName("axe_chat:2", contexts)).toBe("Chat 2");
    expect(contextName("background")).toBe("Background");
    expect(contextName("telegram:401820752")).toBe("Owner Telegram chat");
    expect(contextName("telegram:-1001")).toBe("Telegram group -1001");
    expect(contextName(undefined)).toBe("Unknown context");
  });
  it("offers All, each context, then keys only rows name", () => {
    expect(contextOptions(contexts, [{ context: "background" }, { context: "axe_chat:1" }])).toEqual([
      { value: "", label: "All contexts" },
      { value: "axe_chat:1", label: "Bot chat with hlab-admin" },
      { value: "background", label: "Background" },
    ]);
  });
});
