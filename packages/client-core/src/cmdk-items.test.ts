import { expect, test } from "vitest";
import { cmdkAnswers, cmdkAsks, cmdkEmptyMessage, cmdkResourceItems, type CmdkResources } from "./cmdk-items";
import { typedWebUrl } from "./web-url";
import { sample } from "./cmdk-sample";

const got = (q: string, kinds: string, more: Partial<CmdkResources> = {}): CmdkResources => ({ q, kindsKey: kinds, items: sample.items, facets: {}, loaded: true, error: null, ...more });

test("asks chats and resources for typed words, only chats for none, and one kind under a filter", () => {
  expect(cmdkAsks("", null)).toEqual({ chats: { q: "", kind: undefined }, resources: null });
  expect(cmdkAsks(" sync ", null)).toEqual({ chats: { q: "sync", kind: undefined }, resources: { q: "sync", kinds: ["task", "doc", "blob"], exactPrefix: null } });
  expect(cmdkAsks("#418", null).resources).toEqual({ q: "418", kinds: ["task"], exactPrefix: "task" });
  expect(cmdkAsks("sync", "thread")).toEqual({ chats: { q: "sync", kind: "thread" }, resources: null });
  expect(cmdkAsks("", "doc")).toEqual({ chats: null, resources: { q: "", kinds: ["doc"], exactPrefix: "doc" } });
  expect(cmdkAsks("sync", "widget")).toEqual({ chats: null, resources: null });
});

test("an answer to other words, or to other kinds, is not one", () => {
  const asks = cmdkAsks("sync", null);
  expect(cmdkAnswers(asks, got("sync", "task,doc,blob"))).toBe(true);
  expect(cmdkAnswers(asks, got("syn", "task,doc,blob"))).toBe(false);
  expect(cmdkAnswers(asks, got("sync", "task"))).toBe(false);
  expect(cmdkAnswers(asks, got("sync", "task,doc,blob", { loaded: false }))).toBe(false);
  expect(cmdkAnswers(asks, got("sync", "task,doc,blob", { error: "no" }))).toBe(false);
});

test("the exact id or name is first", () => {
  expect(cmdkResourceItems(sample.items, "421").map((i) => i.rank)).toEqual([1, 0, 1, 1, 1]);
  expect(cmdkResourceItems(sample.items, "guides/calendar").map((i) => i.rank)).toEqual([1, 1, 1, 0, 1]);
});

test("a task's state reads as everywhere else, whatever the server adds", () => {
  const meta = (subtitle: string) => cmdkResourceItems([{ ...sample.items[0]!, subtitle }])[0]!.meta;
  expect(["#418 · in_progress", "#418 · on_hold · cos", "#418", ""].map(meta)).toEqual(["Task · #418 · In progress", "Task · #418 · On hold · cos", "Task · #418", "Task · #418"]);
});

test("says what was not found, or not allowed", () => {
  const denied = { status: "denied", has_more: false, next_cursor: null, hint: null } as never;
  expect(cmdkEmptyMessage(null, "x", cmdkAsks("x", null), got("x", "task,doc,blob"))).toBe("No matches");
  expect(cmdkEmptyMessage("doc", "parking", cmdkAsks("parking", "doc"), got("parking", "doc"))).toBe("No docs matching “parking”");
  expect(cmdkEmptyMessage("doc", "parking", cmdkAsks("parking", "doc"), got("parking", "doc", { facets: { doc: denied } }))).toBe("No accessible matches");
});

test("typed words that are a web address", () => {
  const read = (raw: string) => typedWebUrl(raw, (url) => new URL(url))?.url ?? null;
  expect(read("example.com")).toBe("https://example.com/");
  expect(read("http://example.com/a?b#c")).toBe("http://example.com/a?b#c");
  for (const no of ["notes.md", "task:418", "javascript:alert(1)", "https://me:pw@example.com", "two words.com", "calendar"]) expect(read(no)).toBeNull();
});
