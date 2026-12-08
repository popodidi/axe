import { describe, expect, it } from "vitest";
import { badgeText, botNameProblem, cardState, errorFix, timeLeft, tokenLooksValid, type Channel } from "./channels";

const ch = (state: string): Channel => ({
  id: 1,
  bot: "cos",
  kind: "telegram",
  external_id: "999",
  username: "cos_bot",
  state,
  ops: false,
  options: { web_links: false, thinking_activity: false },
  chats: [],
  owner_paired: false,
  has_token: true,
  last_ok_at: null,
  last_error: null,
  created_at: "",
  updated_at: "",
});

describe("channels", () => {
  it("maps a channel to the card's five states", () => {
    expect(cardState(null)).toBe("none");
    expect(["pairing", "active", "disabled", "error"].map((s) => cardState(ch(s)))).toEqual([
      "pairing",
      "active",
      "disabled",
      "error",
    ]);
  });
  it("picks the one fix for an error", () => {
    expect(errorFix("token unreadable, replace token")).toBe("token");
    expect(errorFix("token missing, replace token")).toBe("token");
    expect(errorFix("Telegram getMe: 401 Unauthorized")).toBe("token");
    expect(errorFix("webhook set: this token delivers updates to a webhook")).toBe("webhook");
    expect(errorFix("getUpdates 409: another poller")).toBe("enable");
  });
  it("shows the handle, and the state unless active", () => {
    expect(badgeText(null)).toBeNull();
    expect(badgeText({ state: "active", username: "cos_bot", ops: true })).toBe("@cos_bot");
    expect(badgeText({ state: "pairing", username: "cos_bot", ops: false })).toBe("@cos_bot · pairing");
    expect(badgeText({ state: "error", username: null, ops: false })).toBe("Telegram · error");
  });
  it("counts down a pairing link", () => {
    const now = Date.parse("2026-12-08T10:00:00Z");
    expect(timeLeft("2026-12-08T10:10:00Z", now)).toBe("10 min");
    expect(timeLeft("2026-12-08T10:10:00.400Z", now)).toBe("10 min");
    expect(timeLeft("2026-12-08T10:01:10Z", now)).toBe("1 min");
    expect(timeLeft("2026-12-08T10:00:30Z", now)).toBe("under a minute");
    expect(timeLeft("2026-12-08T09:59:00Z", now)).toBe("expired");
    expect(timeLeft(undefined, now)).toBeNull();
  });
  it("checks tokens and names as the server does", () => {
    expect(tokenLooksValid("123456:SECRET-cos-token")).toBe(true);
    expect(tokenLooksValid(" 123456:AA_x-y\n")).toBe(true);
    expect(tokenLooksValid("123456")).toBe(false);
    expect(tokenLooksValid("abc:def")).toBe(false);
    expect(tokenLooksValid("123:with space")).toBe(false);
    expect(botNameProblem("cos")).toBeNull();
    expect(botNameProblem("ops-2")).toBeNull();
    expect(botNameProblem("-x")).not.toBeNull();
    expect(botNameProblem("Cos")).not.toBeNull();
    expect(botNameProblem("a_b")).not.toBeNull();
    expect(botNameProblem("x".repeat(41))).not.toBeNull();
  });
});
