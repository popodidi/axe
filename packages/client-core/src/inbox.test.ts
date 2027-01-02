import type { InboxGroup, InboxNotification } from "@axe-os/api-types";
import { describe, expect, it } from "vitest";
import {
  describeInboxEvent,
  describeInboxGroup,
  dropInboxUndo,
  formatInboxMenuRowLabel,
  formatInboxRelativeTime,
  inboxEventOpenTarget,
  inboxGroupOfNotification,
  inboxOpenTarget,
  mergeInboxEvents,
  moreInboxEventsLabel,
  nextInboxGroupAfterRemoval,
  popInboxUndo,
  pushInboxUndo,
  splitInboxGroups,
  type InboxUndoEntry,
} from "./inbox";

const NOW = Date.parse("2027-01-01T10:00:00Z");

function ev(id: number, overrides: Partial<InboxNotification> = {}): InboxNotification {
  return {
    id,
    principal: "owner",
    kind: "task.escalated",
    origin_channel: "",
    source_ref: "task:512",
    title: "January price list",
    body: "Task escalated",
    severity: "high",
    data: {},
    created_at: "2027-01-01T09:56:00Z",
    read_at: null,
    ...overrides,
  };
}

function grp(overrides: Partial<InboxGroup>): InboxGroup {
  return {
    group: "task:512",
    kind: "task",
    name: "January price list",
    new: 1,
    state: "escalated",
    waiting: true,
    events: [ev(10)],
    more: false,
    ...overrides,
  };
}

describe("client-core inbox", () => {
  it("gives a waiting escalated task 3 lines, danger tone, and its question", () => {
    const row = describeInboxGroup(
      grp({
        events: [ev(10, { data: { task_id: 512, question: "Should schools that already booked keep the old rate?" } })],
      }),
      { nowMs: NOW },
    );
    expect(row.prefix).toBe("Escalated");
    expect(row.prefixTone).toBe("danger");
    expect(row.tone).toBe("danger");
    expect(row.maxLines).toBe(3);
    expect(row.summary).toBe("Should schools that already booked keep the old rate?");
    expect(row.time).toBe("4m");
    expect(row.openTarget).toEqual({ kind: "ref", ref: "task:512" });
    expect(row.accessibleLabel).toContain("January price list");
    expect(row.accessibleLabel).toContain("waiting for you");
  });

  it("drops red and adds 'running again' when a failed service is running again", () => {
    const failed = describeInboxGroup(
      grp({
        group: "service:payments",
        kind: "service",
        name: "payments",
        state: "failed",
        failures: 3,
        waiting: false,
        events: [ev(20, { kind: "service.failed", source_ref: "service:payments", body: "The card provider did not answer" })],
      }),
      { nowMs: NOW },
    );
    expect(failed.prefix).toBe("Failed 3 times");
    expect(failed.tone).toBe("danger");
    expect(failed.maxLines).toBe(2);
    expect(failed.openTarget).toEqual({ kind: "ref", ref: "service:payments" });

    const recovered = describeInboxGroup(
      grp({
        group: "service:payments",
        kind: "service",
        name: "payments",
        state: "running",
        failures: 3,
        waiting: false,
        events: [ev(20, { kind: "service.failed", source_ref: "service:payments", body: "The card provider did not answer" })],
      }),
      { nowMs: NOW },
    );
    expect(recovered.prefix).toBe("Failed 3 times · running again");
    expect(recovered.tone).toBe("neutral");
    expect(recovered.prefixTone).toBe("neutral");
  });

  it("shows Resumed when an escalated task moved back to in_progress", () => {
    const row = describeInboxGroup(
      grp({ new: 0, state: "in_progress", waiting: false, events: [ev(10, { kind: "task.escalated", read_at: "2027-01-01T09:58:00Z" })] }),
      { nowMs: NOW },
    );
    expect(row.prefix).toBe("Resumed");
    expect(row.tone).toBe("neutral");
    expect(row.maxLines).toBe(2);
  });

  it("resolves thread, direct chat, observed chat, runtime, node, and server targets", () => {
    const thread = inboxOpenTarget(
      grp({
        group: "chat:42",
        kind: "thread",
        name: "Calendar sync bug",
        waiting: false,
        events: [
          ev(31, { kind: "chat.message", data: { chat_id: 42, parent_chat_id: 7, message_id: 205, sender: "bot:harbor" } }),
          ev(30, { kind: "chat.message", data: { chat_id: 42, parent_chat_id: 7, message_id: 201, sender: "bot:harbor" } }),
        ],
      }),
    );
    expect(thread).toEqual({ kind: "thread", chatId: 42, parentChatId: 7, messageId: 201 });

    const observed = inboxOpenTarget(
      grp({
        group: "chat:9",
        kind: "chat",
        name: "ada ↔ bo",
        waiting: false,
        events: [ev(40, { kind: "chat.observed", data: { chat_id: 9, message_id: 88, sender: "bot:ada" } })],
      }),
    );
    expect(observed).toEqual({ kind: "chat", chatId: 9, threadId: null, readOnly: true, messageId: 88 });

    expect(inboxOpenTarget(grp({ group: "runtime:n1:codex-1", kind: "runtime", name: "Codex 1" }))).toEqual({ kind: "ref", ref: "page:runtimes" });
    expect(inboxOpenTarget(grp({ group: "node:office-mini", kind: "node", name: "office-mini" }))).toEqual({ kind: "ref", ref: "page:nodes" });
    expect(inboxOpenTarget(grp({ group: "server", kind: "server", name: "Server" }))).toEqual({
      kind: "server",
      notices: [expect.objectContaining({ id: 10 })],
    });
  });

  it("keeps just-read rows pinned in New until leaving", () => {
    const a = grp({ group: "task:1", new: 0, waiting: false });
    const b = grp({ group: "task:2", new: 1, waiting: false });
    const c = grp({ group: "task:3", new: 0, waiting: false });

    const pinned = splitInboxGroups([a, b, c], new Set(["task:1"]));
    expect(pinned.newGroups.map((g) => g.group)).toEqual(["task:1", "task:2"]);
    expect(pinned.earlierGroups.map((g) => g.group)).toEqual(["task:3"]);

    const afterLeave = splitInboxGroups([a, b, c]);
    expect(afterLeave.newGroups.map((g) => g.group)).toEqual(["task:2"]);
    expect(afterLeave.earlierGroups.map((g) => g.group)).toEqual(["task:1", "task:3"]);
  });

  it("formats compact relative times", () => {
    expect(formatInboxRelativeTime("2027-01-01T09:59:40Z", NOW)).toBe("now");
    expect(formatInboxRelativeTime("2027-01-01T09:54:00Z", NOW)).toBe("6m");
    expect(formatInboxRelativeTime("2027-01-01T08:00:00Z", NOW)).toBe("2h");
    expect(formatInboxRelativeTime("2026-12-30T10:00:00Z", NOW)).toBe("2d");
  });

  it("picks the next row after archiving (or previous when last)", () => {
    const rows = [{ group: "a" }, { group: "b" }, { group: "c" }];
    expect(nextInboxGroupAfterRemoval(rows, "a")).toBe("b");
    expect(nextInboxGroupAfterRemoval(rows, "b")).toBe("c");
    expect(nextInboxGroupAfterRemoval(rows, "c")).toBe("b");
    expect(nextInboxGroupAfterRemoval([{ group: "only" }], "only")).toBeNull();
  });

  it("manages the bounded Inbox undo stack (push, pop, drop)", () => {
    const mk = (id: number): InboxUndoEntry => ({
      id,
      group: `task:${id}`,
      title: `Task ${id}`,
      receipt: { group: `task:${id}`, archived: [id], read: [id] },
      pending: null,
    });
    let stack: InboxUndoEntry[] = [];
    stack = pushInboxUndo(stack, mk(1), 2);
    stack = pushInboxUndo(stack, mk(2), 2);
    stack = pushInboxUndo(stack, mk(3), 2);
    expect(stack.map((e) => e.id)).toEqual([2, 3]);

    const dropped = dropInboxUndo(stack, 2);
    expect(dropped.map((e) => e.id)).toEqual([3]);

    const p1 = popInboxUndo(dropped);
    expect(p1.entry?.id).toBe(3);
    expect(p1.rest).toEqual([]);
    expect(popInboxUndo(p1.rest).entry).toBeNull();
  });

  it("renders archived rows in quiet Earlier style", () => {
    const row = describeInboxGroup(grp({ new: 1, waiting: true }), { nowMs: NOW, archived: true });
    expect(row.inNewSection).toBe(false);
    expect(row.isUnread).toBe(false);
    expect(row.isWaiting).toBe(false);
    expect(row.accessibleLabel).toContain("archived");
  });

  it("computes stack depth, badge, and unfolded subtitle for 1, 2, 3+, and 40 events", () => {
    const single = describeInboxGroup(grp({ new: 1, events: [ev(10)], more: false }), { nowMs: NOW });
    expect(single.isStack).toBe(false);
    expect(single.stackDepth).toBe(0);
    expect(single.stackBadge).toBeNull();

    const pair = describeInboxGroup(
      grp({ group: "chat:4", kind: "chat", name: "harbor", new: 2, waiting: false, events: [ev(12), ev(11)], more: false }),
      { nowMs: NOW },
    );
    expect(pair.isStack).toBe(true);
    expect(pair.stackDepth).toBe(1);
    expect(pair.stackBadge).toBe("2");
    expect(pair.unfoldedSubtitle).toBe("2 new messages");

    const triple = describeInboxGroup(
      grp({ group: "service:payments", kind: "service", name: "payments", state: "failed", failures: 3, new: 3, waiting: false, events: [ev(13), ev(12), ev(11)], more: false }),
      { nowMs: NOW },
    );
    expect(triple.isStack).toBe(true);
    expect(triple.stackDepth).toBe(2);
    expect(triple.stackBadge).toBe("3");
    expect(triple.unfoldedSubtitle).toBe("Failed 3 times");

    const forty = describeInboxGroup(
      grp({ group: "chat:8", kind: "chat", name: "scout", new: 40, waiting: false, events: [ev(40), ev(39), ev(38), ev(37), ev(36)], more: true }),
      { nowMs: NOW },
    );
    expect(forty.stackDepth).toBe(2);
    expect(forty.stackBadge).toBe("40");
    expect(moreInboxEventsLabel(forty, 5, true)).toBe("35 more");
    expect(moreInboxEventsLabel(forty, 25, true)).toBe("15 more");
    expect(moreInboxEventsLabel(forty, 40, false)).toBeNull();

    const earlierWithMore = describeInboxGroup(
      grp({ group: "chat:9", kind: "chat", name: "ledger", new: 0, waiting: false, events: [ev(5), ev(4), ev(3), ev(2), ev(1)], more: true }),
      { nowMs: NOW },
    );
    expect(earlierWithMore.isStack).toBe(true);
    expect(earlierWithMore.stackDepth).toBe(2);
    expect(earlierWithMore.stackBadge).toBe("5+");
    expect(moreInboxEventsLabel(earlierWithMore, 5, true)).toBe("Show more");
  });

  it("resolves event-level open targets for chat, task, and service events", () => {
    const chatTarget = inboxEventOpenTarget(
      { group: "chat:4", kind: "chat" },
      ev(50, { kind: "chat.message", data: { chat_id: 4, message_id: 777 } }),
    );
    expect(chatTarget).toEqual({ kind: "chat", chatId: 4, threadId: null, readOnly: false, messageId: 777 });

    const taskTarget = inboxEventOpenTarget(
      { group: "task:42", kind: "task" },
      ev(51, { kind: "task.escalated", source_ref: "task:42", body: "Keep old rate?", created_at: "2027-01-01T09:50:00Z" }),
    );
    expect(taskTarget).toEqual({
      kind: "ref",
      ref: "task:42",
      view: { config: { tab: "events", highlightEventAt: "2027-01-01T09:50:00Z", highlightEventText: "Keep old rate?" } },
    });

    const svcEv = describeInboxEvent(
      { group: "service:payments", kind: "service", name: "payments" },
      ev(52, { kind: "service.failed", source_ref: "service:payments", body: "Stopped with code 1 during a refund", created_at: "2027-01-01T09:40:00Z" }),
      { nowMs: NOW },
    );
    expect(svcEv.tone).toBe("danger");
    expect(svcEv.time).toBe("20m");
    expect(svcEv.openTarget).toEqual({
      kind: "ref",
      ref: "service:payments",
      view: { config: { highlightEventId: 52, highlight: "Stopped with code 1 during a refund" } },
    });
  });

  it("merges fresh newest events with older loaded pages without duplicates", () => {
    const merged = mergeInboxEvents(
      [ev(41, { body: "brand new" }), ev(40, { read_at: "2027-01-01T10:00:00Z" }), ev(39)],
      [ev(40, { read_at: null }), ev(35), ev(30)],
    );
    expect(merged.map((e) => e.id)).toEqual([41, 40, 39, 35, 30]);
    expect(merged.find((e) => e.id === 40)?.read_at).toBe("2027-01-01T10:00:00Z");
  });

  it("derives server group_ref for notification banners and formats menu bar labels", () => {
    expect(inboxGroupOfNotification({ kind: "chat.message", source_ref: "chat:4:99", data: { chat_id: 4 } })).toBe("chat:4");
    expect(inboxGroupOfNotification({ kind: "chat.mention", source_ref: "chat:7:12", data: { chat_id: 7, parent_chat_id: 4 } })).toBe("chat:7");
    expect(inboxGroupOfNotification({ kind: "server.runtime", source_ref: "runtime:mac:claude-1:opus", data: { node: "mac", runtime: "claude-1" } })).toBe("runtime:mac:claude-1");
    expect(inboxGroupOfNotification({ kind: "service.failed", source_ref: "service:payments", data: {} })).toBe("service:payments");
    expect(inboxGroupOfNotification({ kind: "task.escalated", source_ref: "task:42", data: { task_id: 42 } })).toBe("task:42");

    expect(formatInboxMenuRowLabel({ kind: "task", title: "January price list", prefix: "Escalated", newCount: 1 })).toBe("January price list · Escalated");
    expect(formatInboxMenuRowLabel({ kind: "service", title: "payments", prefix: "Failed 3 times", newCount: 3 })).toBe("payments · Failed 3 times");
    expect(formatInboxMenuRowLabel({ kind: "thread", title: "Calendar sync bug", prefix: "harbor", newCount: 2 })).toBe("Calendar sync bug · harbor (2)");
    expect(formatInboxMenuRowLabel({ kind: "chat", title: "ledger", prefix: null, newCount: 1 })).toBe("ledger");
  });
});
