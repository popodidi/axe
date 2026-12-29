import type { ChatMessage } from "@axe-os/api-types";
import { expect, test } from "vitest";
import { decisionOn, messageActions, pressesIn, PressKeys, quoteOf, replyingTo } from "./messages";

const m = (id: number, more: object = {}) => ({ id, chat_id: 1, sender: "bot:ledger", kind: "text", text: "Send it?", refs: [], attachments: [], reply_to: null, flags: {}, ...more }) as unknown as ChatMessage;
const press = (id: number, message: number, data: string) => m(id, { sender: "owner", kind: "button", text: data, flags: { press: { message, data } } });
const here = { me: "owner", readOnly: false, inThread: false, root: false };

test("what a person may do depends on whose message it is, and where", () => {
  const mine = m(2, { sender: "owner" });
  expect(messageActions(m(1), here)).toEqual(["reply", "thread", "text"]);
  expect(messageActions(mine, here)).toEqual(["reply", "thread", "text", "edit", "delete"]);
  expect(messageActions(mine, { ...here, inThread: true })).toEqual(["reply", "text", "edit", "delete"]);
  expect(messageActions(mine, { ...here, inThread: true, root: true })).toEqual(["text", "edit", "delete"]);
  expect(messageActions(mine, { ...here, readOnly: true })).toEqual(["text"]);
  expect(messageActions(m(3, { sender: "owner", flags: { deleted: true } }), here)).toEqual([]);
  expect(messageActions(press(4, 1, "ok"), here)).toEqual(["text", "delete"]);
  expect(messageActions(m(5, { text: "" }), here)).toEqual(["reply", "thread"]);
});

test("a quote names the sender, and has words for one that is not there", () => {
  expect(quoteOf(m(1), "owner")).toEqual({ name: "ledger", text: "Send it?", missing: false });
  expect(quoteOf(m(1, { flags: { deleted: true } }), "owner")).toMatchObject({ text: "Message deleted", missing: true });
  expect(quoteOf(undefined, "owner")).toEqual({ name: "", text: "Earlier message", missing: true });
  expect([replyingTo("owner", "owner"), replyingTo("bot:ledger", "owner")]).toEqual(["yourself", "ledger"]);
});

test("the last press decides, until the bot gives the message other buttons", () => {
  const asked = m(1, { flags: { buttons: [["Yes", "y"], ["No", "n"]] } });
  const last = pressesIn([asked, press(2, 1, "n"), press(3, 1, "y"), press(4, 9, "n")]).get(1);
  expect(last).toEqual({ data: "y", id: 3 });
  expect(decisionOn(asked, last)).toBe(last);
  expect(decisionOn(m(1, { flags: { buttons: [["Undo", "u"]] } }), last)).toBeUndefined();
  expect(decisionOn(asked, undefined)).toBeUndefined();
});

test("a message's press keeps its key for every button, until a press shows or the buttons change", () => {
  let n = 0;
  const keys = new PressKeys(() => `k${++n}`);
  const asked = m(1, { flags: { buttons: [["Yes", "y"], ["No", "n"]] } });
  expect([keys.keyFor(asked, undefined), keys.keyFor(asked, undefined)]).toEqual(["k1", "k1"]);
  expect(keys.keyFor(m(2, { flags: asked.flags }), undefined)).toBe("k2");
  expect(keys.keyFor(m(1, { flags: { buttons: [["Undo", "u"]] } }), undefined)).toBe("k3");
  expect(keys.keyFor(asked, { data: "u", id: 7 })).toBe("k4");
});
