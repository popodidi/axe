/**
 * A clicked notification reaching the window: `NotificationCenter` and
 * `OpenTargets` wired as in `main/index.ts`, with a window that can be
 * closed, loading or not connected. A task, service, routine or chat opens
 * in the window once, from a banner and from a menu bar jump row; nothing
 * here can open a browser (neither has such a dependency).
 */
import { describe, expect, it, vi } from "vitest";
import type { AxeNotification } from "../../shared/api-types";
import type { OpenTarget } from "../../shared/ipc";
import { DEFAULT_NOTIFICATIONS } from "../../shared/profiles";
import { NotificationCenter } from "./notification-center";
import { OpenTargets } from "./open-target";

const notif = (id: number, kind: string, source_ref: string, data: Record<string, unknown> = {}): AxeNotification => ({
  id,
  kind,
  origin_channel: "axe",
  source_ref,
  title: `n${id}`,
  body: "body",
  severity: "normal",
  data,
  created_at: "2026-12-17T00:00:00Z",
  read_at: null,
});

const KINDS: [string, AxeNotification, OpenTarget][] = [
  ["task", notif(1, "task.escalated", "task:12"), { kind: "ref", ref: "task:12" }],
  ["service", notif(1, "service.failed", "service:web"), { kind: "ref", ref: "service:web" }],
  ["routine", notif(1, "routine.fired", "routine:9"), { kind: "ref", ref: "routine:9" }],
  [
    "server notice",
    notif(1, "server.notice", "server"),
    {
      kind: "notice",
      notice: {
        id: 1,
        kind: "server.notice",
        source_ref: "server",
        title: "n1",
        body: "body",
        severity: "normal",
        data: {},
        created_at: "2026-12-17T00:00:00Z",
      },
    },
  ],
  ["chat", notif(1, "chat.message", "chat:7:10", { chat_id: 7 }), { kind: "chat", chatId: 7, threadId: null }],
  ["thread", notif(1, "chat.message", "chat:9:10", { chat_id: 9, parent_chat_id: 7 }), { kind: "chat", chatId: 7, threadId: 9 }],
];

/** The window: `load` mounts the profile it shows and takes, as the renderer does. */
function rig() {
  const s = { profile: "p1" as string | null, connected: true, windowProfile: "p1" as string | null, connectedThere: true, shown: 0 };
  const opened: OpenTarget[] = [];
  const clicks: (() => void)[] = [];
  const take = () => {
    if (!s.windowProfile) return;
    const t = targets.take(s.windowProfile, s.connectedThere);
    if (t) opened.push(t);
  };
  const targets = new OpenTargets({
    profileId: () => s.profile,
    connected: () => s.connected,
    showWindow: () => void s.shown++,
    nudge: take,
  });
  const read = vi.fn(async () => ({}));
  const center = new NotificationCenter({
    prefs: () => DEFAULT_NOTIFICATIONS,
    now: () => 0,
    show: (_b, onClick) => {
      clicks.push(onClick);
      return { close: () => {} };
    },
    viewing: () => [],
    unread: async () => ({ ok: true, value: [] }),
    read,
    open: (t) => targets.open(t),
    changed: () => {},
    setTimeout: (fn) => void fn(),
    clearTimeout: () => {},
  });
  const notify = (n: AxeNotification) => center.onEvent({ type: "notification", notification: n, replay: false });
  const click = { banner: () => clicks.at(-1)!(), "jump row": () => center.open(center.view().rows[0].id) };
  return { s, opened, targets, center, read, notify, click, take };
}

describe.each(["banner", "jump row"] as const)("a click on a %s", (from) => {
  it.each(KINDS)("%s: shows the window, opens it there once and reads it", (_name, n, target) => {
    const r = rig();
    r.notify(n);
    r.click[from]();
    expect(r.s.shown).toBe(1);
    expect(r.opened).toEqual([target]);
    expect(r.read.mock.calls).toEqual([[1]]);
    // A later nudge, mount or reconnect finds nothing more to open.
    r.take();
    expect(r.opened).toHaveLength(1);
  });

  it.each(KINDS)("%s: a closed or loading window takes it once it has mounted", (_name, n, target) => {
    const r = rig();
    r.s.windowProfile = null;
    r.notify(n);
    r.click[from]();
    expect(r.s.shown).toBe(1);
    expect(r.opened).toEqual([]);
    r.s.windowProfile = "p1";
    r.take();
    r.take();
    expect(r.opened).toEqual([target]);
  });

  it.each(KINDS)("%s: before the connection is ready", (_name, n, target) => {
    const r = rig();
    r.s.connected = r.s.connectedThere = false;
    r.notify(n);
    r.click[from]();
    // A chat or inline server notice shows at once; refs need the server.
    expect(r.opened).toEqual(target.kind === "chat" || target.kind === "notice" ? [target] : []);
    // Both sides must agree: Main connected, the window not told yet.
    r.s.connected = true;
    r.take();
    expect(r.opened).toHaveLength(target.kind === "chat" || target.kind === "notice" ? 1 : 0);
    r.s.connectedThere = true;
    r.take();
    r.take();
    expect(r.opened).toEqual([target]);
  });

  it.each(["", "nonsense", "task:", "javascript:alert(1)", "https://example.com/x"])("an unknown source (%j) only shows the window", (ref) => {
    const r = rig();
    r.notify(notif(1, "custom.kind", ref));
    r.click[from]();
    expect(r.s.shown).toBe(1);
    r.take();
    expect(r.opened).toEqual([]);
    expect(r.read.mock.calls).toEqual([[1]]);
  });
});

describe("OpenTargets", () => {
  it("drops a waiting target when the profile changes, even if it comes back", () => {
    const r = rig();
    r.s.connected = r.s.connectedThere = false;
    r.targets.open({ kind: "ref", ref: "task:1" });
    r.s.profile = r.s.windowProfile = "p2";
    r.s.connected = r.s.connectedThere = true;
    r.take();
    r.s.profile = r.s.windowProfile = "p1";
    r.take();
    expect(r.opened).toEqual([]);
  });

  it("waits while the window still shows the profile it is leaving", () => {
    const r = rig();
    r.s.windowProfile = "p0";
    r.targets.open({ kind: "ref", ref: "task:1" });
    expect(r.opened).toEqual([]);
    r.s.windowProfile = "p1";
    r.take();
    expect(r.opened).toEqual([{ kind: "ref", ref: "task:1" }]);
  });

  it("opens the newest click only; one that names nothing clears an older one", () => {
    const r = rig();
    r.s.windowProfile = null;
    r.targets.open({ kind: "ref", ref: "task:1" });
    r.targets.open({ kind: "ref", ref: "task:2" });
    r.s.windowProfile = "p1";
    r.take();
    expect(r.opened).toEqual([{ kind: "ref", ref: "task:2" }]);
    r.s.windowProfile = null;
    r.targets.open({ kind: "ref", ref: "task:3" });
    r.targets.open(null);
    r.s.windowProfile = "p1";
    r.take();
    expect(r.opened).toHaveLength(1);
  });

  it("a banner left from another profile's connection only shows the window", () => {
    const r = rig();
    r.notify(notif(1, "task.done", "task:5"));
    r.center.reset();
    r.click.banner();
    expect(r.s.shown).toBe(1);
    expect(r.opened).toEqual([]);
    expect(r.read).not.toHaveBeenCalled();
  });
});
