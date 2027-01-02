import type { InboxGroup, InboxList, InboxNotification } from "@axe-os/api-types";
import { describe, expect, it, vi } from "vitest";
import { AxeDataHub } from "./hub";
import type { AxeTransport, InboxListSnapshot } from "./types";

function notif(id: number, overrides: Partial<InboxNotification> = {}): InboxNotification {
  return {
    id,
    principal: "owner",
    kind: "task.escalated",
    origin_channel: "",
    source_ref: "task:12",
    title: "January price list",
    body: "Should schools that already booked keep the old rate?",
    severity: "high",
    data: { task_id: 12, question: "Should schools that already booked keep the old rate?" },
    created_at: "2027-01-01T09:00:00Z",
    read_at: null,
    read_seq: null,
    archived_at: null,
    ...overrides,
  };
}

function group(groupRef: string, overrides: Partial<InboxGroup> = {}): InboxGroup {
  return {
    group: groupRef,
    kind: "task",
    name: "January price list",
    new: 1,
    state: "escalated",
    waiting: true,
    events: [notif(10)],
    more: false,
    ...overrides,
  };
}

const okList = (...groups: InboxGroup[]): { ok: true; value: InboxList } => ({
  ok: true,
  value: { count: groups.filter((g) => g.new > 0).length, groups, next: null },
});

function open(transport: Partial<AxeTransport>) {
  const hub = new AxeDataHub({ transport: transport as AxeTransport, connected: true, coalesceMs: 0, topicPaceMs: 0 });
  const seen: InboxListSnapshot[] = [];
  const sub = hub.subscribe({ kind: "inbox.list" }, (s) => seen.push(s));
  return { hub, seen, sub, now: () => hub.snapshot({ kind: "inbox.list" }) };
}

const settle = () => new Promise((r) => setTimeout(r, 0));

describe("inbox.list", () => {
  it("loads the inbox and refreshes on the inbox topic", async () => {
    const listInbox = vi.fn(async () => okList(group("task:12")));
    const t = open({ listInbox });
    await settle();
    expect(t.now().status).toBe("ready");
    expect(t.now().count).toBe(1);
    expect(t.now().groups).toHaveLength(1);
    expect(listInbox).toHaveBeenCalledTimes(1);

    listInbox.mockResolvedValue(okList(group("task:12"), group("service:payments", { kind: "service", name: "payments", state: "failed", waiting: false, events: [notif(11, { kind: "service.failed", source_ref: "service:payments" })] })));
    t.hub.applyEvent({ type: "topics_changed", seq: 2, topics: ["inbox"] });
    await settle();
    expect(listInbox).toHaveBeenCalledTimes(2);
    expect(t.now().count).toBe(2);
    expect(t.now().groups?.map((g) => g.group)).toEqual(["task:12", "service:payments"]);
    t.sub.unsubscribe();
    t.hub.dispose();
  });

  it("treats 404 from an older server as ready with null groups", async () => {
    const t = open({ listInbox: async () => ({ ok: false, status: 404, error: "not found" }) });
    await settle();
    expect(t.now()).toMatchObject({ status: "ready", count: 0, groups: null, error: null });
    t.sub.unsubscribe();
    t.hub.dispose();
  });

  it("optimistically marks a group read and rolls back if the server refuses", async () => {
    let resolveRead!: (r: { ok: false; status: number; error: string }) => void;
    const readInbox = vi.fn(() => new Promise<{ ok: false; status: number; error: string }>((r) => (resolveRead = r)));
    const t = open({
      listInbox: async () => okList(group("service:payments", { kind: "service", name: "payments", waiting: false, events: [notif(10)] })),
      readInbox,
    });
    await settle();
    expect(t.now().count).toBe(1);

    const pending = t.hub.action({ type: "readInbox", group: "service:payments", upto: 10 });
    // Optimistically updated before server responds.
    expect(t.now().count).toBe(0);
    expect(t.now().groups?.[0]?.new).toBe(0);
    expect(t.now().groups?.[0]?.events[0]?.read_at).toBeTruthy();

    resolveRead({ ok: false, status: 500, error: "boom" });
    const res = await pending;
    expect(res.ok).toBe(false);
    // Rolled back cleanly.
    expect(t.now().count).toBe(1);
    expect(t.now().groups?.[0]?.new).toBe(1);
    expect(t.now().groups?.[0]?.events[0]?.read_at).toBeNull();
    t.sub.unsubscribe();
    t.hub.dispose();
  });

  it("optimistically marks all groups read up to upto", async () => {
    const readInbox = vi.fn(async () => ({ ok: true as const, value: { read: 2 } }));
    const t = open({
      listInbox: async () =>
        okList(
          group("task:12", { events: [notif(10)] }),
          group("chat:4", { kind: "chat", name: "ledger", waiting: false, events: [notif(12, { kind: "chat.message", source_ref: "chat:4:99" })] }),
        ),
      readInbox,
    });
    await settle();
    expect(t.now().count).toBe(2);

    const res = await t.hub.action({ type: "readInbox", all: true, upto: 10 });
    expect(res).toEqual({ ok: true, value: { read: 2 } });
    // Only group with event <= 10 became read; group with event 12 stayed unread.
    expect(t.now().count).toBe(1);
    expect(t.now().groups?.find((g) => g.group === "task:12")?.new).toBe(0);
    expect(t.now().groups?.find((g) => g.group === "chat:4")?.new).toBe(1);
    t.sub.unsubscribe();
    t.hub.dispose();
  });
});
