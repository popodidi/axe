/**
 * The menu bar item's menu and icon (axe-desktop-app.md §4.4): the header
 * and the three-part summary for each kind of profile, the daemon items
 * only when Desktop runs a local daemon, Switch Profile, both quits, and
 * the Template icon (the Axe mark, black with alpha, one look per state).
 */
import { updateBadge } from "../../shared/updates";
import type { MenuItemConstructorOptions } from "electron";
import { inflateSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import type { CliStatus } from "../../shared/cli";
import type { Activation, ProfileView } from "../../shared/profiles";
import { trayPngs } from "./tray-icon";
import { trayLook, trayMenu, trayUnreadCount, type TrayActions, type TrayModel } from "./tray-menu";

const LOCAL: ProfileView = { id: "this-mac", name: "Local Mac", server: { mode: "local", dir: "/d/server", listen: "127.0.0.1:8790", auth: false, hasKey: false }, node: { enabled: true, dir: "/d/node", hasKey: false }, client: {} };
const REMOTE: ProfileView = { id: "hlab", name: "Home Lab", server: { mode: "remote", url: "https://axe.hlab", hasKey: true }, node: { enabled: false }, client: {} };
const REMOTE_NODE: ProfileView = { ...REMOTE, id: "hlab-node", name: "Home Lab + Mac", node: { enabled: true, dir: "/d2/node", hasKey: true } };

const cli = (path: string | null, kind: "bundled" | "manual" = "bundled") =>
  ({ bundled: null, entries: [], active: path ? { path, kind, onPath: true } : null, installed: null, manual: kind === "manual", shadowed: false }) as unknown as CliStatus;

function model(active: ProfileView | null, a: Partial<Activation> = {}, over: Partial<TrayModel> = {}): TrayModel {
  return {
    profiles: [LOCAL, REMOTE, REMOTE_NODE],
    activation: { activeId: active?.id ?? null, phase: active ? "ready" : "idle", server: "off", node: "off", ...a },
    conn: { status: active ? "connected" : "offline", host: active?.server.mode === "remote" ? "axe.hlab" : "127.0.0.1:8790", serverVersion: "0.11.0" },
    cli: cli("/usr/local/bin/axe"),
    update: { channel: "beta", phase: "up_to_date", release: null, mode: "unsigned" },
    home: "/Users/me",
    ...over,
  };
}

type Mocked = { [K in keyof TrayActions]: ReturnType<typeof vi.fn> };
const actions = (): Mocked & TrayActions =>
  ({ open: vi.fn(), openPortal: vi.fn(), switchTo: vi.fn(), restart: vi.fn(), stop: vi.fn(), logs: vi.fn(), checkUpdates: vi.fn(), downloadUpdate: vi.fn(), retryUpdate: vi.fn(), installUpdate: vi.fn(), quit: vi.fn(), quitAndStop: vi.fn(), openNotification: vi.fn(), mute: vi.fn() }) as never;

const flat = (items: MenuItemConstructorOptions[]): MenuItemConstructorOptions[] =>
  items.flatMap((i) => [i, ...(Array.isArray(i.submenu) ? flat(i.submenu) : [])]);
const byId = (items: MenuItemConstructorOptions[], id: string) => flat(items).find((i) => i.id === id);
const labels = (items: MenuItemConstructorOptions[]) => items.filter((i) => i.type !== "separator").map((i) => i.label);
const click = (i: MenuItemConstructorOptions | undefined) => (i!.click as () => void)();

describe("menu bar menu", () => {
  it("notifications: the unread count, jump rows and Mute This Mac", () => {
    const act = actions();
    const n = { unread: 3, rows: [{ id: 9, label: "Escalated · task #12" }, { id: 8, label: "Unread · cos (2)" }], mutedUntil: null, badge: true };
    const m = trayMenu(model(REMOTE, { server: "remote" }, { notifications: n }), act);
    const l = labels(m);
    expect(l.slice(l.indexOf("Switch Profile…") + 1, l.indexOf("Switch Profile…") + 5)).toEqual(["3 unread notifications", "Escalated · task #12", "Unread · cos (2)", "Mute This Mac"]);
    click(byId(m, "notif:8"));
    expect(act.openNotification).toHaveBeenCalledWith(8);
    click(byId(m, "mute:tomorrow"));
    expect(act.mute).toHaveBeenCalledWith("tomorrow");
    expect(byId(m, "mute:off")).toBeUndefined();
    const muted = trayMenu(model(REMOTE, { server: "remote" }, { notifications: { ...n, unread: 0, rows: [], mutedUntil: 1_800_000_000_000 } }), act);
    expect(byId(muted, "unread")!.label).toBe("No unread notifications");
    expect(byId(muted, "mute")!.label).toMatch(/^Muted Until /);
    click(byId(muted, "mute:off"));
    expect(act.mute).toHaveBeenCalledWith("off");
    // Not connected: no notification items.
    expect(byId(trayMenu(model(REMOTE, { server: "remote" }), act), "mute")).toBeUndefined();
  });

  it("trayUnreadCount reads Main hub chatUnread and respects badge preference", () => {
    expect(trayUnreadCount({ chatUnread: 3, unreadBadge: true })).toBe(3);
    expect(trayUnreadCount({ chatUnread: 3, unreadBadge: false })).toBe(0);
    expect(trayUnreadCount({ notifications: { unread: 1, rows: [], mutedUntil: null, badge: true }, chatUnread: 4 })).toBe(4);
    expect(trayUnreadCount({ notifications: { unread: 5, rows: [], mutedUntil: null, badge: true }, chatUnread: 2 })).toBe(5);
    expect(trayUnreadCount({ notifications: { unread: 5, rows: [], mutedUntil: null, badge: false }, chatUnread: 2 })).toBe(0);
    expect(trayUnreadCount({ chatUnread: 0, unreadBadge: true })).toBe(0);
  });

  it("uses Inbox count (things, not messages) and Inbox jump rows when server supports inbox", () => {
    // 10 messages from 1 bot -> Inbox count is 1, even though notification/chat unread is 10
    expect(
      trayUnreadCount({
        notifications: { unread: 10, rows: [], mutedUntil: null, badge: true },
        inbox: { count: 1, rows: [{ group: "chat:4", label: "atlas (10)" }] },
        chatUnread: 10,
      }),
    ).toBe(1);
    expect(
      trayUnreadCount({
        notifications: { unread: 10, rows: [], mutedUntil: null, badge: false },
        inbox: { count: 1, rows: [{ group: "chat:4", label: "atlas (10)" }] },
        chatUnread: 10,
      }),
    ).toBe(0);

    const openInbox = vi.fn();
    const openInboxGroup = vi.fn();
    const act = { ...actions(), openInbox, openInboxGroup };
    const m = trayMenu(
      model(REMOTE, { server: "remote" }, {
        notifications: { unread: 10, rows: [], mutedUntil: null, badge: true },
        inbox: {
          count: 2,
          rows: [
            { group: "task:42", label: "January price list · Escalated" },
            { group: "service:payments", label: "payments · Failed 3 times" },
          ],
        },
      }),
      act,
    );
    expect(byId(m, "unread")!.label).toBe("Inbox · 2 new");
    expect(byId(m, "inbox:task:42")!.label).toBe("January price list · Escalated");
    expect(byId(m, "open-inbox")!.label).toBe("Open Inbox");
    click(byId(m, "inbox:task:42"));
    expect(openInboxGroup).toHaveBeenCalledWith("task:42");
    click(byId(m, "open-inbox"));
    expect(openInbox).toHaveBeenCalledTimes(1);
  });

  it("Local Server + Local Node: the summary, the daemon items and both quits", () => {
    const act = actions();
    const m = trayMenu(model(LOCAL, { server: "running", node: "running", runs: 1 }), act);
    expect(labels(m)).toEqual([
      "Axe OS — Local Mac · Connected",
      "Server: Local 127.0.0.1:8790 · v0.11.0",
      "Local Node: Running · 1 active run",
      "CLI: /usr/local/bin/axe",
      "Open Axe",
      "Open Portal in Browser ↗",
      "Switch Profile…",
      "Restart Local Daemons",
      "Stop Local Daemons",
      "View Logs",
      "Check for Updates (Beta)…",
      "Quit Axe",
      "Quit Axe & Stop Local Daemons",
    ]);
    for (const id of ["header", "server", "node", "cli"]) expect(byId(m, id)!.enabled).toBe(false);
    expect(byId(m, "quit")!.accelerator).toBe("CommandOrControl+Q");
    expect((byId(m, "logs")!.submenu as MenuItemConstructorOptions[]).map((i) => i.label)).toEqual(["Server Log", "Local Node Log"]);
    click(byId(m, "logs:node"));
    expect(act.logs).toHaveBeenCalledWith("node");
    click(byId(m, "restart"));
    click(byId(m, "stop"));
    click(byId(m, "quit"));
    click(byId(m, "quit-stop"));
    expect([act.restart, act.stop, act.quit, act.quitAndStop].map((f) => f.mock.calls.length)).toEqual([1, 1, 1, 1]);
  });

  it("Remote Server + Local Node: the node's daemon items, its log only", () => {
    const m = trayMenu(model(REMOTE_NODE, { server: "remote", node: "running", runs: 2 }), actions());
    expect(byId(m, "server")!.label).toBe("Server: Remote axe.hlab · v0.11.0");
    expect(byId(m, "node")!.label).toBe("Local Node: Running · 2 active runs");
    expect((byId(m, "logs")!.submenu as MenuItemConstructorOptions[]).map((i) => i.id)).toEqual(["logs:node"]);
    expect(byId(m, "quit-stop")).toBeTruthy();
  });

  it("Remote Server only, or an external local server: no daemon items", () => {
    for (const [p, a, server] of [
      [REMOTE, { server: "remote" }, "Server: Remote axe.hlab · v0.11.0"],
      [{ ...LOCAL, node: { enabled: false } }, { server: "external" }, "Server: External 127.0.0.1:8790 · v0.11.0"],
    ] as const) {
      const m = trayMenu(model(p as ProfileView, a as Partial<Activation>), actions());
      expect(byId(m, "server")!.label).toBe(server);
      expect(byId(m, "node")!.label).toBe("Local Node: Off");
      for (const id of ["restart", "stop", "logs", "quit-stop"]) expect(byId(m, id), id).toBeUndefined();
      expect(byId(m, "quit")).toBeTruthy();
    }
  });

  it("stopped and failed daemons keep Restart; the header and icon say how things stand", () => {
    const stopped = model(LOCAL, { server: "stopped", node: "stopped" }, { conn: { status: "offline", host: "", serverVersion: "" } });
    let m = trayMenu(stopped, actions());
    expect(byId(m, "header")!.label).toBe("Axe OS — Local Mac · Offline");
    expect(byId(m, "server")!.label).toBe("Server: Local 127.0.0.1:8790 · Stopped");
    expect(byId(m, "node")!.label).toBe("Local Node: Stopped");
    expect(byId(m, "restart")!.enabled).toBe(true);
    expect(byId(m, "portal")!.enabled).toBe(false);
    expect(trayLook(stopped)).toBe("offline");
    const failed = model(LOCAL, { phase: "failed", server: "failed", error: "Server: x" });
    m = trayMenu(failed, actions());
    expect(byId(m, "header")!.label).toBe("Axe OS — Local Mac · Failed");
    expect(trayLook(failed)).toBe("failed");
    expect(trayLook(model(LOCAL, { server: "running", node: "running" }))).toBe("ok");
    const switching = trayMenu(model(LOCAL, { phase: "switching", server: "running" }), actions());
    expect(byId(switching, "header")!.label).toBe("Axe OS — Local Mac · Switching…");
    expect(byId(switching, "restart")!.enabled).toBe(false);
    expect(byId(switching, "switch")!.enabled).toBe(false);
  });

  it("a core update waiting for runs shows in the menu", () => {
    const m = trayMenu(model(LOCAL, { server: "running", node: "running", runs: 1, core: { runs: 1 } }), actions());
    expect(byId(m, "core")!.label).toBe("Core update waits for 1 active run");
  });

  it("the CLI line: Desktop's link, a manual axe, or none", () => {
    expect(byId(trayMenu(model(LOCAL, {}, { cli: cli("/Users/me/.local/bin/axe", "manual") }), actions()), "cli")!.label).toBe("CLI: Manual ~/.local/bin/axe");
    expect(byId(trayMenu(model(LOCAL, {}, { cli: cli(null) }), actions()), "cli")!.label).toBe("CLI: Not in PATH");
    expect(byId(trayMenu(model(LOCAL, {}, { cli: null }), actions()), "cli")!.label).toBe("CLI: Not in PATH");
  });

  it("Switch Profile… lists every profile, marks the active one and switches", () => {
    const act = actions();
    const m = trayMenu(model(LOCAL, { server: "running", node: "running" }), act);
    const sub = byId(m, "switch")!.submenu as MenuItemConstructorOptions[];
    expect(sub.map((i) => [i.label, i.type, i.checked])).toEqual([
      ["Local Mac", "radio", true],
      ["Home Lab", "radio", false],
      ["Home Lab + Mac", "radio", false],
    ]);
    click(sub[0]);
    click(sub[1]);
    expect(act.switchTo.mock.calls).toEqual([["hlab"]]);
    // A failed switch retries on its own profile.
    const failed = trayMenu(model(LOCAL, { phase: "failed", server: "failed" }), act);
    click((byId(failed, "switch")!.submenu as MenuItemConstructorOptions[])[0]);
    expect(act.switchTo.mock.calls.at(-1)).toEqual(["this-mac"]);
  });

  it("no active profile: the header says so, nothing to stop", () => {
    const m = trayMenu(model(null), actions());
    expect(byId(m, "header")!.label).toBe("Axe OS — No active profile");
    expect(byId(m, "portal")!.enabled).toBe(false);
    expect(byId(m, "quit-stop")).toBeUndefined();
    expect(byId(trayMenu(model(null, {}, { update: { channel: "edge", phase: "idle", release: null, mode: "unsigned" } }), actions()), "updates")!.label).toBe("Check for Updates (Edge)…");
  });

  it("an update: Download DMG (unsigned) or Restart to Install (signed), nothing otherwise", () => {
    const act = actions();
    const release = { version: "0.12.0", channel: "beta" as const, page: "https://github.com/popodidi/axe/releases/tag/v0.12.0", schema: 52 };
    const avail = trayMenu(model(REMOTE, {}, { update: { channel: "beta", phase: "available", release, mode: "unsigned" } }), act);
    expect(byId(avail, "update-download")!.label).toBe("Update Available (v0.12.0) — Download DMG ↗");
    expect(byId(avail, "update-install")).toBeUndefined();
    click(byId(avail, "update-download"));
    expect(act.downloadUpdate).toHaveBeenCalledTimes(1);
    const ready = trayMenu(model(REMOTE, {}, { update: { channel: "beta", phase: "ready", release, mode: "signed" } }), act);
    expect(byId(ready, "update-install")!.label).toBe("Update Ready (v0.12.0) — Restart to Install");
    click(byId(ready, "update-install"));
    expect(act.installUpdate).toHaveBeenCalledTimes(1);
    for (const phase of ["held", "up_to_date", "error", "downloading"] as const) {
      const m = trayMenu(model(REMOTE, {}, { update: { channel: "beta", phase, release, mode: "signed" } }), act);
      expect(byId(m, "update-download")).toBeUndefined();
      expect(byId(m, "update-install")).toBeUndefined();
    }
    const failure = { count: 3, reason: "The connection was interrupted." };
    const failed = trayMenu(model(REMOTE, {}, { update: { channel: "beta", phase: "failed", release, mode: "signed", failure } }), act);
    expect(byId(failed, "update-retry")!.label).toBe("Update Download Failed (v0.12.0) — Retry");
    expect(byId(failed, "update-download")).toBeUndefined();
    click(byId(failed, "update-retry"));
    expect(act.retryUpdate).toHaveBeenCalledTimes(1);
    const again = trayMenu(model(REMOTE, {}, { update: { channel: "beta", phase: "downloading", release, mode: "signed", failure } }), act);
    expect(byId(again, "update-downloading")).toMatchObject({ label: "Downloading Update (v0.12.0)…", enabled: false });
    expect(byId(again, "update-retry")).toBeUndefined();
    expect([updateBadge({ phase: "failed" }), updateBadge({ phase: "downloading", failure }), updateBadge({ phase: "downloading", failure: null })]).toEqual([true, true, false]);
    const moved = trayMenu(model(REMOTE, {}, { update: { channel: "beta", phase: "moved", release: { ...release, channel: "edge", version: "0.13.0-edge.9.ab12cd3" }, mode: "unsigned" } }), act);
    expect(byId(moved, "update-axe-edge")!.label).toBe("Edge Builds Now Ship as Axe Edge — Download ↗");
    expect(byId(moved, "update-download")).toBeUndefined();
    click(byId(moved, "update-axe-edge"));
    expect(act.downloadUpdate).toHaveBeenCalledTimes(2);
    // Checking, or a development build: Check for Updates waits.
    expect(byId(trayMenu(model(REMOTE, {}, { update: { channel: "beta", phase: "checking", release: null, mode: "unsigned" } }), act), "updates")!.enabled).toBe(false);
    expect(byId(trayMenu(model(REMOTE, {}, { update: { channel: "beta", phase: "idle", release: null, mode: "off" } }), act), "updates")!.enabled).toBe(false);
  });
});

describe("menu bar icon", () => {
  /** The RGBA pixels of a PNG from make_icons.mjs (filter 0 rows). */
  const pixels = (buf: Buffer, size: number) => {
    expect([...buf.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    expect(buf.readUInt32BE(16)).toBe(size);
    expect(buf.readUInt32BE(20)).toBe(size);
    const start = buf.indexOf("IDAT") + 4;
    const raw = inflateSync(buf.subarray(start, start + buf.readUInt32BE(start - 8)));
    return (x: number, y: number) => [...raw.subarray(y * (size * 4 + 1) + 1 + x * 4, y * (size * 4 + 1) + 5 + x * 4)];
  };
  const looks = ["ok", "offline", "failed"] as const;

  it("is a Template image of the mark: black with alpha, 16 px and 32 px, one look per state", () => {
    for (const look of looks) {
      const { x1, x2 } = trayPngs(look);
      for (const [buf, size] of [[x1, 16], [x2, 32]] as const) {
        const at = pixels(buf, size);
        for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) expect(at(x, y).slice(0, 3), `${look} ${size} ${x},${y}`).toEqual([0, 0, 0]);
        // The square's corners stay clear (the mark spans 1/16..15/16) and
        // the mark's own empty middle shows.
        expect(at(0, size - 1)[3]).toBe(0);
        expect(at(size / 2, size / 2)[3]).toBe(0);
      }
    }
    // The upper blade: solid when connected, dimmed otherwise.
    const blade = (look: (typeof looks)[number]) => pixels(trayPngs(look).x2, 32)(8, 9)[3];
    expect(blade("ok")).toBe(255);
    expect(blade("offline")).toBe(102);
    expect(blade("failed")).toBe(102);
    // Only a failure adds the solid dot, top right.
    const dot = (look: (typeof looks)[number]) => pixels(trayPngs(look).x1, 16)(13, 3)[3];
    expect([dot("ok"), dot("offline"), dot("failed")]).toEqual([0, 0, 255]);
  });
});
