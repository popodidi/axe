/**
 * The owner's notifications on this Mac: unread from the hello's cursor
 * and live frames, banners coalesced per chat, quiet while muted or while
 * the window shows that chat, a click opens and reads, and a read on any
 * surface closes the banner and drops the count.
 */
import { describe, expect, it, vi } from "vitest";
import type { AxeNotification } from "../../shared/api-types";
import { DEFAULT_NOTIFICATIONS, type NotificationPrefs } from "../../shared/profiles";
import { NotificationCenter, bannerOf, chatTarget, type BannerSpec } from "./notification-center";
import { DEFAULT_RULES, enableDefaults, muteUntil, notificationOffer } from "./offer";

const chat = (id: number, chatId: number, body: string, parent?: number): AxeNotification => ({
  id,
  kind: "chat.message",
  origin_channel: `axe_chat:${chatId}`,
  source_ref: `chat:${chatId}:${id * 10}`,
  title: "cos",
  body,
  severity: "normal",
  data: { chat_id: chatId, message_id: id * 10, sender: "bot:cos", ...(parent ? { parent_chat_id: parent } : {}) },
  created_at: "2026-12-17T00:00:00Z",
  read_at: null,
});
const task = (id: number, n: number): AxeNotification => ({
  id,
  kind: "task.escalated",
  origin_channel: "axe",
  source_ref: `task:${n}`,
  title: `Escalated · task #${n}`,
  body: "Pick a plan",
  severity: "high",
  data: { task_id: n },
  created_at: "2026-12-17T00:00:00Z",
  read_at: null,
});

function rig(o: { prefs?: Partial<NotificationPrefs>; viewing?: number[]; unread?: AxeNotification[] } = {}) {
  const shown: { spec: BannerSpec; click: () => void; closed: boolean }[] = [];
  const timers: (() => void)[] = [];
  const d = {
    prefs: () => ({ ...DEFAULT_NOTIFICATIONS, ...o.prefs }),
    now: () => 1_000,
    show: (spec: BannerSpec, click: () => void) => {
      const b = { spec, click, closed: false };
      shown.push(b);
      return { close: () => (b.closed = true) };
    },
    viewing: () => o.viewing ?? [],
    unread: vi.fn(async () => ({ ok: true as const, value: o.unread ?? [] })),
    read: vi.fn(async () => ({})),
    open: vi.fn(),
    changed: vi.fn(),
    setTimeout: (fn: () => void) => timers.push(fn),
    clearTimeout: () => {},
  };
  const c = new NotificationCenter(d);
  const tick = () => timers.splice(0).forEach((f) => f());
  return { c, d, shown, tick };
}

describe("NotificationCenter", () => {
  it("opens Runtimes from a warning and closes the banner on recovery", () => {
    const { c, d, shown, tick } = rig();
    const n = { ...task(1, 1), kind: "server.runtime", source_ref: "runtime:one:claude-1" };
    c.onEvent({ type: "notification", notification: n, replay: false });
    tick();
    shown[0].click();
    expect(d.open).toHaveBeenCalledWith({ kind: "ref", ref: "page:runtimes" });
    c.onEvent({ type: "notification_read", ids: [1], read_seq: 1 });
    expect(shown[0].closed).toBe(true);
    expect(c.view().unread).toBe(0);
  });

  it("coalesces a chat burst into one banner; other kinds show one each", () => {
    const { c, shown, tick } = rig();
    c.onEvent({ type: "notification", notification: chat(1, 7, "one"), replay: false });
    c.onEvent({ type: "notification", notification: chat(2, 7, "two"), replay: false });
    c.onEvent({ type: "notification", notification: task(3, 12), replay: false });
    expect(shown).toHaveLength(0);
    tick();
    expect(shown.map((s) => s.spec)).toEqual([
      { title: "cos", body: "2 new messages · two", silent: true },
      { title: "Escalated · task #12", body: "Pick a plan", silent: true },
    ]);
    expect(c.view()).toMatchObject({ unread: 3, rows: [{ id: 3, label: "Escalated · task #12" }, { id: 2, label: "Unread · cos (2)" }] });
  });

  it("stays quiet while muted or while the focused window shows that chat", () => {
    const muted = rig({ prefs: { mutedUntil: 5_000 } });
    muted.c.onEvent({ type: "notification", notification: chat(1, 7, "x"), replay: false });
    muted.tick();
    expect(muted.shown).toHaveLength(0);
    expect(muted.c.view().unread).toBe(1);
    const viewing = rig({ viewing: [7] });
    viewing.c.onEvent({ type: "notification", notification: chat(1, 7, "x"), replay: false });
    viewing.c.onEvent({ type: "notification", notification: chat(2, 8, "y"), replay: false });
    viewing.tick();
    expect(viewing.shown.map((s) => s.spec.body)).toEqual(["y"]);
    const loud = rig({ viewing: [7], prefs: { quietWhenViewing: false, sound: "subtle", preview: false } });
    loud.c.onEvent({ type: "notification", notification: chat(1, 7, "secret"), replay: false });
    loud.tick();
    expect(loud.shown[0].spec).toEqual({ title: "cos", body: "New message", silent: false });
  });

  it("a click opens the thread over its parent (or the source) and reads every one in the banner", () => {
    const { c, d, shown, tick } = rig();
    c.onEvent({ type: "notification", notification: chat(1, 9, "a", 7), replay: false });
    c.onEvent({ type: "notification", notification: chat(2, 9, "b", 7), replay: false });
    c.onEvent({ type: "notification", notification: task(3, 12), replay: false });
    tick();
    shown[0].click();
    expect(d.open).toHaveBeenLastCalledWith({ kind: "chat", chatId: 7, threadId: 9 });
    expect(d.read.mock.calls).toEqual([[1], [2]]);
    c.open(3);
    expect(d.open).toHaveBeenLastCalledWith({ kind: "ref", ref: "task:12" });
  });

  it("a read on any surface closes its banner, drops pending ones and the count", () => {
    const { c, shown, tick } = rig();
    c.onEvent({ type: "notifications_sync", cursor: { last: 0, read_seq: 0, unread: 0 } });
    c.onEvent({ type: "notification", notification: chat(1, 7, "a"), replay: false });
    c.onEvent({ type: "notification", notification: task(2, 12), replay: false });
    tick();
    c.onEvent({ type: "notification", notification: chat(3, 8, "c"), replay: false });
    c.onEvent({ type: "notification_read", ids: [1, 3], read_seq: 4 });
    tick();
    expect(shown.map((s) => [s.spec.body, s.closed])).toEqual([
      ["a", true],
      ["Pick a plan", false],
    ]);
    expect(c.view().unread).toBe(1);
    // Already read, or seen twice: no count, no banner.
    c.onEvent({ type: "notification", notification: { ...chat(4, 7, "d"), read_at: "2026-12-17T00:00:01Z" }, replay: true });
    c.onEvent({ type: "notification", notification: task(2, 12), replay: true });
    tick();
    expect(shown).toHaveLength(2);
    expect(c.view().unread).toBe(1);
  });

  it("the hello's cursor sets the count; its unread page fills the rows and drops ones read meanwhile", async () => {
    const r = rig({ unread: [task(5, 12)] });
    r.c.onEvent({ type: "notification", notification: chat(4, 7, "old"), replay: false });
    r.c.onEvent({ type: "notifications_sync", cursor: { last: 5, read_seq: 9, unread: 1 } });
    await vi.waitFor(() => expect(r.c.view().rows).toEqual([{ id: 5, label: "Escalated · task #12" }]));
    expect(r.c.view().unread).toBe(1);
    r.c.reset();
    expect(r.c.view()).toMatchObject({ unread: 0, rows: [] });
  });

  it("banner text and click targets", () => {
    expect(bannerOf([{ ...chat(1, 7, ""), kind: "chat.mention" }], DEFAULT_NOTIFICATIONS).body).toBe("Mentioned you");
    expect(chatTarget(chat(1, 7, "x"))).toEqual({ chatId: 7, threadId: null });
    expect(chatTarget(task(1, 2))).toBeNull();
  });
});

describe("the opt-in", () => {
  const owner = { status: "connected" as const, principal: "owner" };
  it("offers only to a connected owner with no subscriptions, until dismissed", async () => {
    const list = vi.fn(async () => ({ ok: true as const, value: [] }));
    const base = { state: () => owner, dismissed: () => false, started: async () => true, listSubscriptions: list, setSubscription: vi.fn() };
    expect(await notificationOffer(base)).toEqual({ ok: true, value: { offer: true } });
    expect(await notificationOffer({ ...base, dismissed: () => true })).toEqual({ ok: true, value: { offer: false } });
    expect(await notificationOffer({ ...base, started: async () => false })).toEqual({ ok: true, value: { offer: false, later: true } });
    expect(await notificationOffer({ ...base, state: () => ({ ...owner, principal: "bot:cos" }) })).toEqual({ ok: true, value: { offer: false } });
    const some = async () => ({ ok: true as const, value: [{ target_kind: "all", target_id: "*", wake: ["escalated"] }] });
    expect(await notificationOffer({ ...base, listSubscriptions: some })).toEqual({ ok: true, value: { offer: false } });
  });

  it("Enable writes the quiet defaults and stops at a refusal", async () => {
    const set = vi.fn(async (b: Record<string, unknown>) => ({ ok: true as const, value: b }));
    expect(await enableDefaults({ setSubscription: set })).toEqual({ ok: true, value: null });
    expect(set.mock.calls.map((c) => c[0])).toEqual(DEFAULT_RULES);
    const refused = vi.fn(async () => ({ ok: false as const, status: 403, error: "no" }));
    expect(await enableDefaults({ setSubscription: refused })).toEqual({ ok: false, status: 403, error: "no" });
    expect(refused).toHaveBeenCalledTimes(1);
  });

  it("mutes for an hour or until 08:00 tomorrow", () => {
    const now = new Date(2026, 11, 17, 23, 30).getTime();
    expect(muteUntil("hour", now)).toBe(now + 3600_000);
    expect(muteUntil("tomorrow", now)).toBe(new Date(2026, 11, 18, 8, 0).getTime());
  });

  it("marks the whole Inbox group read when clicking a banner on an inbox-capable server", () => {
    const readGroup = vi.fn(async () => ({ ok: true }));
    const { c, d, shown, tick } = rig();
    Object.assign(d, { readGroup });
    c.onEvent({
      type: "notification",
      notification: { ...task(12, 42), kind: "service.failed", source_ref: "service:payments", title: "payments failed" },
      replay: false,
    });
    tick();
    shown[0].click();
    expect(d.open).toHaveBeenCalledWith({ kind: "ref", ref: "service:payments" });
    expect(readGroup).toHaveBeenCalledWith("service:payments", 12);
    expect(d.read).not.toHaveBeenCalled();
  });
});
