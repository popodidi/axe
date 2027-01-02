import type { InboxGroup, InboxNotification } from "@axe-os/api-types";
import { describe, expect, it } from "vitest";
import { describeInboxGroup, formatInboxRelativeTime, inboxOpenTarget, splitInboxGroups } from "./inbox";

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
});
