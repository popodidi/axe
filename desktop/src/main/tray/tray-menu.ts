/**
 * The macOS menu bar item's menu (axe-desktop-app.md §4.4), as a pure
 * function of what Main knows: the active profile and its activation, the
 * client's connection, the `axe` in PATH and the update channel. The
 * Electron glue (`app-tray.ts`) builds it with `Menu.buildFromTemplate` on
 * every change.
 *
 * - Header: `Axe OS — <profile> · <status>`, then the three parts: Server,
 *   Local Node, CLI.
 * - Open Axe Desktop, Open Portal in Browser, Switch Profile… (one radio
 *   item per saved profile; picking one runs the safe one-active switch).
 * - With local daemons Desktop runs: Restart / Stop Local Daemons, View
 *   Logs, and Quit Desktop & Stop Local Daemons.
 * - Check for Updates (<channel>)…, Quit Desktop (⌘Q: daemons keep
 *   running).
 */
import type { MenuItemConstructorOptions } from "electron";
import type { CliStatus } from "../../shared/cli";
import type { ConnState } from "../../shared/ipc";
import type { Activation, ProfileView, UpdateChannel } from "../../shared/profiles";

export type TrayModel = {
  profiles: ProfileView[];
  activation: Activation;
  conn: Pick<ConnState, "status" | "host" | "serverVersion">;
  cli: CliStatus | null;
  channel: UpdateChannel;
  home: string;
};

export type TrayActions = {
  open(): void;
  openPortal(): void;
  switchTo(id: string): void;
  restart(): void;
  stop(): void;
  logs(part: "server" | "node"): void;
  checkUpdates(): void;
  quit(): void;
  quitAndStop(): void;
};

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
      return "Not run by Desktop";
    default:
      return "Off";
  }
}

export function cliText(m: TrayModel): string {
  const e = m.cli?.active;
  if (!e) return "Not in PATH";
  return e.kind === "bundled" ? tilde(e.path, m.home) : `Manual ${tilde(e.path, m.home)}`;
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
    { id: "open", label: "Open Axe Desktop", click: () => act.open() },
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
  items.push(
    { type: "separator" },
    { id: "updates", label: `Check for Updates (${m.channel === "edge" ? "Edge" : "Beta"})…`, click: () => act.checkUpdates() },
    { type: "separator" },
    { id: "quit", label: "Quit Desktop", accelerator: "CommandOrControl+Q", click: () => act.quit() },
  );
  if (managed) items.push({ id: "quit-stop", label: "Quit Desktop & Stop Local Daemons", click: () => act.quitAndStop() });
  return items;
}
