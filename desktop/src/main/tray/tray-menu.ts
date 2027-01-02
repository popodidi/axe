/**
 * The macOS menu bar item's menu (axe-desktop-app.md §4.4), as a pure
 * function of what Main knows: the active profile and its activation, the
 * client's connection, the `axe` in PATH and the update channel. The
 * Electron glue (`app-tray.ts`) builds it with `Menu.buildFromTemplate` on
 * every change.
 *
 * - Header: `Axe OS — <profile> · <status>`, then the three parts: Server,
 *   Local Node, CLI, and a Core update that waits for active runs.
 * - Open Axe, Open Portal in Browser, Switch Profile… (one radio
 *   item per saved profile; picking one runs the safe one-active switch).
 * - With local daemons Desktop runs: Restart / Stop Local Daemons, View
 *   Logs, and Quit Axe & Stop Local Daemons.
 * - With notifications on the active profile: the unread count and the
 *   newest jump rows, and Mute This Mac (1 hour, until tomorrow).
 * - Check for Updates (<channel>)… and, with an update, its action: Update
 *   Available (vX) — Download DMG ↗ (unsigned), Update Ready (vX) —
 *   Restart to Install or Update Download Failed (vX) — Retry (signed); the icon then carries a badge
 *   (`app-tray.ts`). Axe, for someone who chose Edge: Edge Builds Now Ship
 *   as Axe Edge — Download ↗ (no badge). Quit Axe (⌘Q: daemons keep running).
 */
import type { MenuItemConstructorOptions } from "electron";
import type { CliStatus } from "../../shared/cli";
import type { ConnState } from "../../shared/ipc";
import type { Activation, ProfileView } from "../../shared/profiles";
import type { UpdateState } from "../../shared/updates";
import type { NotifyView } from "../notify/notification-center";

export type InboxTrayRow = { group: string; label: string };
export type InboxTrayView = { count: number; rows: InboxTrayRow[] };

export type TrayModel = {
  profiles: ProfileView[];
  activation: Activation;
  conn: Pick<ConnState, "status" | "host" | "serverVersion">;
  cli: CliStatus | null;
  update: Pick<UpdateState, "channel" | "phase" | "release" | "mode"> & Partial<Pick<UpdateState, "nodeSkew" | "failure">>;
  home: string;
  /** The active profile's unread notifications (none when not connected). */
  notifications?: NotifyView;
  /** The active profile's Inbox summary (present only when the server supports `inbox`). */
  inbox?: InboxTrayView;
  /** Unread chat count read directly from Main's AxeDataHub (live while window is hidden). */
  chatUnread?: number;
  /** Whether to display unread counts in the tray title when `notifications` is absent. */
  unreadBadge?: boolean;
};

/** Computes the unread count shown in the menu bar / Dock badge from Main state. */
export function trayUnreadCount(m: Pick<TrayModel, "notifications" | "inbox" | "chatUnread" | "unreadBadge">): number {
  const n = m.notifications;
  const showBadge = n ? n.badge : (m.unreadBadge ?? true);
  if (!showBadge) return 0;
  if (m.inbox !== undefined) return m.inbox.count;
  return Math.max(n?.unread ?? 0, m.chatUnread ?? 0);
}

export type MuteFor = "hour" | "tomorrow" | "off";

export type TrayActions = {
  open(): void;
  openPortal(): void;
  switchTo(id: string): void;
  restart(): void;
  stop(): void;
  logs(part: "server" | "node"): void;
  checkUpdates(): void;
  downloadUpdate(): void;
  retryUpdate(): void;
  installUpdate(): void;
  quit(): void;
  quitAndStop(): void;
  openNotification(id: number): void;
  openInbox?(): void;
  openInboxGroup?(group: string): void;
  mute(how: MuteFor): void;
};

const clock = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

/** How the icon looks: connected, not connected, or something failed. */
export type TrayLook = "ok" | "offline" | "failed";

const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;
const tilde = (p: string, home: string) => (home && p.startsWith(home + "/") ? "~" + p.slice(home.length) : p);
const version = (v: string) => (v ? ` · ${/^\d/.test(v) ? "v" : ""}${v}` : "");

function status(m: TrayModel): string {
  const a = m.activation;
  if (a.phase === "switching") return "Switching…";
  if (a.phase === "failed") return "Failed";
  if (m.conn.status === "connected") return "Connected";
  if (m.conn.status === "connecting" || m.conn.status === "reconnecting") return "Connecting…";
  return "Offline";
}

export function trayLook(m: TrayModel): TrayLook {
  const a = m.activation;
  if (a.phase === "failed" || a.server === "failed" || a.node === "failed") return "failed";
  return a.activeId && m.conn.status === "connected" ? "ok" : "offline";
}

export function serverText(m: TrayModel, p: ProfileView | undefined): string {
  if (!p) return "None";
  const a = m.activation;
  const v = m.conn.status === "connected" ? version(m.conn.serverVersion) : "";
  if (p.server.mode === "remote") return `Remote ${m.conn.host || new URL(p.server.url).host}${v}`;
  const at = p.server.listen;
  switch (a.server) {
    case "running":
      return `Local ${at}${v}`;
    case "external":
      return `External ${at}${v}`;
    case "failed":
      return `Local ${at} · Failed`;
    case "off":
      return `Local ${at}`;
    default:
      return `Local ${at} · Stopped`;
  }
}

export function nodeText(m: TrayModel, p: ProfileView | undefined): string {
  if (!p?.node.enabled) return "Off";
  const a = m.activation;
  switch (a.node) {
    case "running":
      return a.runs ? `Running · ${plural(a.runs, "active run")}` : "Running";
    case "failed":
      return "Failed";
    case "stopped":
      return "Stopped";
    case "unmanaged":
      return "Not run by Axe";
    default:
      return "Off";
  }
}

export function cliText(m: TrayModel): string {
  const e = m.cli?.active;
  if (!e) return "Not in PATH";
  return e.kind === "bundled" ? tilde(e.path, m.home) : e.kind === "app" ? `Axe's ${tilde(e.path, m.home)}` : `Manual ${tilde(e.path, m.home)}`;
}

/** Whether Desktop runs a local daemon for the active profile (or would:
 * stopped ones it can start again). */
export function managesDaemons(a: Activation, p: ProfileView | undefined): boolean {
  if (!p) return false;
  const local = (s: Activation["server"]) => s === "running" || s === "failed" || s === "stopped";
  return (p.server.mode === "local" && local(a.server)) || (p.node.enabled && local(a.node));
}

export function trayMenu(m: TrayModel, act: TrayActions): MenuItemConstructorOptions[] {
  const a = m.activation;
  const p = m.profiles.find((x) => x.id === a.activeId);
  const managed = managesDaemons(a, p);
  const info = (id: string, label: string): MenuItemConstructorOptions => ({ id, label, enabled: false });
  const items: MenuItemConstructorOptions[] = [
    info("header", p ? `Axe OS — ${p.name} · ${status(m)}` : "Axe OS — No active profile"),
    info("server", `Server: ${serverText(m, p)}`),
    info("node", `Local Node: ${nodeText(m, p)}`),
    info("cli", `CLI: ${cliText(m)}`),
  ];
  if (a.core) items.push(info("core", `Core update waits for ${plural(a.core.runs, "active run")}`));
  items.push(
    { type: "separator" },
    { id: "open", label: "Open Axe", click: () => act.open() },
    { id: "portal", label: "Open Portal in Browser ↗", enabled: !!p && m.conn.status === "connected", click: () => act.openPortal() },
    {
      id: "switch",
      label: "Switch Profile…",
      enabled: m.profiles.length > 0 && a.phase !== "switching",
      submenu: m.profiles.map((x) => ({
        id: `switch:${x.id}`,
        label: x.name,
        type: "radio" as const,
        checked: x.id === a.activeId,
        // Picking the active one again retries a failed switch.
        click: () => {
          if (x.id !== a.activeId || a.phase === "failed") act.switchTo(x.id);
        },
      })),
    },
  );
  const n = m.notifications;
  const inbox = m.inbox;
  if (inbox) {
    items.push({ type: "separator" }, info("unread", inbox.count ? `Inbox · ${inbox.count} new` : "Inbox · No new items"));
    for (const r of inbox.rows) {
      items.push({ id: `inbox:${r.group}`, label: r.label, click: () => act.openInboxGroup?.(r.group) });
    }
    items.push({ type: "separator" }, { id: "open-inbox", label: "Open Inbox", click: () => act.openInbox?.() });
    if (n) {
      items.push({
        id: "mute",
        label: n.mutedUntil ? `Muted Until ${clock(n.mutedUntil)}` : "Mute This Mac",
        submenu: [
          { id: "mute:hour", label: "For 1 Hour", click: () => act.mute("hour") },
          { id: "mute:tomorrow", label: "Until Tomorrow", click: () => act.mute("tomorrow") },
          ...(n.mutedUntil ? [{ id: "mute:off", label: "Unmute", click: () => act.mute("off") }] : []),
        ],
      });
    }
  } else if (n) {
    items.push({ type: "separator" }, info("unread", n.unread ? plural(n.unread, "unread notification") : "No unread notifications"));
    for (const r of n.rows) items.push({ id: `notif:${r.id}`, label: r.label, click: () => act.openNotification(r.id) });
    items.push({
      id: "mute",
      label: n.mutedUntil ? `Muted Until ${clock(n.mutedUntil)}` : "Mute This Mac",
      submenu: [
        { id: "mute:hour", label: "For 1 Hour", click: () => act.mute("hour") },
        { id: "mute:tomorrow", label: "Until Tomorrow", click: () => act.mute("tomorrow") },
        ...(n.mutedUntil ? [{ id: "mute:off", label: "Unmute", click: () => act.mute("off") }] : []),
      ],
    });
  }
  if (managed) {
    const busy = a.phase === "switching";
    items.push(
      { type: "separator" },
      { id: "restart", label: "Restart Local Daemons", enabled: !busy, click: () => act.restart() },
      { id: "stop", label: "Stop Local Daemons", enabled: !busy, click: () => act.stop() },
      {
        id: "logs",
        label: "View Logs",
        submenu: [
          ...(p?.server.mode === "local" ? [{ id: "logs:server", label: "Server Log", click: () => act.logs("server") }] : []),
          ...(p?.node.enabled ? [{ id: "logs:node", label: "Local Node Log", click: () => act.logs("node") }] : []),
        ],
      },
    );
  }
  const u = m.update;
  items.push(
    { type: "separator" },
    {
      id: "updates",
      label: `Check for Updates (${u.channel === "edge" ? "Edge" : "Beta"})…`,
      enabled: u.mode !== "off" && u.phase !== "checking",
      click: () => act.checkUpdates(),
    },
  );
  if (u.nodeSkew) items.push(info("node-skew", `Local node paused: ${u.nodeSkew.host} needs protocol ${u.nodeSkew.need} — update Axe`));
  if (u.phase === "available" && u.release)
    items.push({ id: "update-download", label: `Update Available (v${u.release.version}) — Download DMG ↗`, click: () => act.downloadUpdate() });
  if (u.phase === "failed" && u.release)
    items.push({ id: "update-retry", label: `Update Download Failed (v${u.release.version}) — Retry`, click: () => act.retryUpdate() });
  if (u.phase === "downloading" && u.failure && u.release) items.push(info("update-downloading", `Downloading Update (v${u.release.version})…`));
  if (u.phase === "moved" && u.release)
    items.push({ id: "update-axe-edge", label: "Edge Builds Now Ship as Axe Edge — Download ↗", click: () => act.downloadUpdate() });
  if (u.phase === "ready" && u.release)
    items.push({ id: "update-install", label: `Update Ready (v${u.release.version}) — Restart to Install`, click: () => act.installUpdate() });
  items.push(
    { type: "separator" },
    { id: "quit", label: "Quit Axe", accelerator: "CommandOrControl+Q", click: () => act.quit() },
  );
  if (managed) items.push({ id: "quit-stop", label: "Quit Axe & Stop Local Daemons", click: () => act.quitAndStop() });
  return items;
}
