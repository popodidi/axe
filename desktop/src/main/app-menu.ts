/**
 * The native macOS application menu (`Menu.setApplicationMenu`), as a pure
 * template builder plus a small Electron wrapper (`AppMenu`) that mirrors
 * `AppTray`.
 *
 * Places `Check for Updates…` and `Settings…` (`⌘,`) directly below
 * `About <App>` in the macOS application menu while preserving Electron's standard macOS roles
 * (`about`, `services`, `hide`, `hideOthers`, `unhide`, `quit`) and
 * platform menus (`editMenu`, `viewMenu`, `windowMenu`), including all
 * standard Edit shortcuts (Undo/Redo/Cut/Copy/Paste/Select All).
 *
 * Replaces the default `fileMenu` (`role: "close"` on `CommandOrControl+W`)
 * with an explicit `File` menu where `Close Pane` owns `CommandOrControl+W`
 * and `Close Window` uses `Shift+CommandOrControl+W`, so `⌘W` closes the
 * active canvas pane rather than the Axe window.
 */
import { Menu, type MenuItemConstructorOptions } from "electron";
import type { UpdateState } from "../shared/updates";

export type AppMenuModel = {
  appName: string;
  update: Pick<UpdateState, "mode" | "phase" | "release">;
};

export type AppMenuActions = {
  checkUpdates(): void;
  openSettings?(): void;
  newTab?(source?: "menu" | "shortcut"): void;
  closeActivePane?(source?: "menu" | "shortcut"): void;
  closeWindow?(): void;
  reportProblem?(): void;
};

export type UpdateDialogSpec = {
  type: "info" | "warning" | "error";
  message: string;
  detail?: string;
  buttons: string[];
  defaultId: number;
  cancelId: number;
  action?: "download" | "retry" | "install";
};

export function checkUpdatesMenuItem(update: AppMenuModel["update"], checkUpdates: () => void): MenuItemConstructorOptions {
  const checking = update.phase === "checking";
  const downloading = update.phase === "downloading";
  const label = checking ? "Checking for Updates…" : downloading ? "Downloading Update…" : "Check for Updates…";
  return {
    id: "check-for-updates",
    label,
    enabled: update.mode !== "off" && !checking && !downloading,
    click: () => checkUpdates(),
  };
}

/** Pure template for the macOS application menu. */
export function appMenuTemplate(m: AppMenuModel, act: AppMenuActions): MenuItemConstructorOptions[] {
  return [
    {
      id: "app",
      label: m.appName,
      submenu: [
        { role: "about", label: `About ${m.appName}` },
        checkUpdatesMenuItem(m.update, act.checkUpdates),
        {
          id: "settings",
          label: "Settings…",
          accelerator: "CommandOrControl+,",
          click: () => act.openSettings?.(),
        },
        { type: "separator" },
        { role: "services" },
        { type: "separator" },
        { role: "hide", label: `Hide ${m.appName}` },
        { role: "hideOthers" },
        { role: "unhide" },
        { type: "separator" },
        { role: "quit", label: `Quit ${m.appName}` },
      ],
    },
    {
      id: "file",
      label: "File",
      submenu: [
        {
          id: "new-tab",
          label: "New Tab",
          accelerator: "CommandOrControl+T",
          click: (_item, _win, event) => {
            act.newTab?.(event?.triggeredByAccelerator ? "shortcut" : "menu");
          },
        },
        {
          id: "close-active-pane",
          label: "Close Pane",
          accelerator: "CommandOrControl+W",
          click: (_item, _win, event) => {
            act.closeActivePane?.(event?.triggeredByAccelerator ? "shortcut" : "menu");
          },
        },
        { type: "separator" },
        {
          id: "close-window",
          label: "Close Window",
          accelerator: "Shift+CommandOrControl+W",
          click: () => act.closeWindow?.(),
        },
      ],
    },
    { role: "editMenu" },
    { role: "viewMenu" },
    { role: "windowMenu" },
    { id: "help", role: "help", submenu: [{ id: "report-problem", label: "Report a Problem…", click: () => act.reportProblem?.() }] },
  ];
}

/** Fallback native dialog content when no profile exists yet (Settings is unavailable). */
export function updateDialogSpec(s: UpdateState): UpdateDialogSpec {
  switch (s.phase) {
    case "up_to_date":
      return {
        type: "info",
        message: "Axe is up to date",
        detail: `You are running v${s.current}.`,
        buttons: ["OK"],
        defaultId: 0,
        cancelId: 0,
      };
    case "available":
      return {
        type: "info",
        message: s.release ? `Update available (v${s.release.version})` : "Update available",
        detail: "Download the DMG and drag Axe into Applications.",
        buttons: ["Download DMG", "Later"],
        defaultId: 0,
        cancelId: 1,
        action: "download",
      };
    case "failed":
      return {
        type: "warning",
        message: s.release ? `Update download failed (v${s.release.version})` : "Update download failed",
        detail: s.failure?.reason,
        buttons: ["Retry", "Later"],
        defaultId: 0,
        cancelId: 1,
        action: "retry",
      };
    case "ready":
      return {
        type: "info",
        message: s.release ? `Update ready (v${s.release.version})` : "Update ready",
        detail: "Restart Axe to install the update.",
        buttons: ["Restart to Install", "Later"],
        defaultId: 0,
        cancelId: 1,
        action: "install",
      };
    case "held":
      return {
        type: "warning",
        message: s.release ? `Update held (v${s.release.version})` : "Update held",
        detail: s.held
          ? `Its database schema (${s.held.remote}) is older than this Mac's (${s.held.local}), and axe databases only migrate forward. This build stays until a newer one ships.`
          : "This build stays until a newer compatible release ships.",
        buttons: ["OK"],
        defaultId: 0,
        cancelId: 0,
      };
    case "moved":
      return {
        type: "info",
        message: "Edge builds now ship as Axe Edge",
        detail: `Axe Edge${s.release ? ` v${s.release.version}` : ""} installs beside Axe and offers to bring your profiles over. Axe stays on releases (v${s.current}).`,
        buttons: ["Download Axe Edge", "Later"],
        defaultId: 0,
        cancelId: 1,
        action: "download",
      };
    case "error":
      return {
        type: "error",
        message: "Update check failed",
        detail: s.error ?? "Unable to check for updates.",
        buttons: ["OK"],
        defaultId: 0,
        cancelId: 0,
      };
    case "checking":
      return {
        type: "info",
        message: "Checking for updates…",
        buttons: ["OK"],
        defaultId: 0,
        cancelId: 0,
      };
    case "downloading":
      return {
        type: "info",
        message: s.release ? `Downloading update (v${s.release.version})…` : "Downloading update…",
        buttons: ["OK"],
        defaultId: 0,
        cancelId: 0,
      };
    default:
      return {
        type: "info",
        message: s.mode === "off" ? "Updates are checked in the installed app" : "Not checked yet",
        buttons: ["OK"],
        defaultId: 0,
        cancelId: 0,
      };
  }
}

export class AppMenu {
  private menu: Menu | null = null;
  private key = "";

  constructor(private readonly actions: AppMenuActions) {}

  update(m: AppMenuModel) {
    const item = checkUpdatesMenuItem(m.update, this.actions.checkUpdates);
    const nextKey = `${m.appName}\0${item.label}\0${item.enabled}`;
    if (nextKey === this.key && this.menu) return;
    this.key = nextKey;
    this.menu = Menu.buildFromTemplate(appMenuTemplate(m, this.actions));
    Menu.setApplicationMenu(this.menu);
  }

  /** Flattened menu items for end-to-end tests. */
  items() {
    const walk = (items: Electron.MenuItem[]): { id: string; label: string; role?: string; accelerator?: string; enabled: boolean }[] =>
      items.flatMap((i) => [
        {
          id: i.id,
          label: i.label,
          ...(i.role ? { role: i.role } : {}),
          ...(i.accelerator ? { accelerator: i.accelerator } : {}),
          enabled: i.enabled,
        },
        ...(i.submenu ? walk(i.submenu.items) : []),
      ]);
    return this.menu ? walk(this.menu.items) : [];
  }

  click(id: string) {
    const item = this.menu?.getMenuItemById(id);
    if (!item?.enabled) return false;
    item.click();
    return true;
  }
}
