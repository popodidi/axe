/**
 * Native macOS application menu (`app-menu.ts`): placement of `Check for
 * Updates…` and `Settings…` (`⌘,`) directly below `About`, preservation of native macOS roles and
 * standard Edit/File/View/Window menus, click dispatch into the shared
 * `UpdateService` (including concurrent check deduplication), and fallback
 * dialog feedback across all update phases.
 */
import type { MenuItemConstructorOptions } from "electron";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { UPDATE_IDLE, type UpdateRelease, type UpdateState } from "../shared/updates";
import type { Candidate } from "./updater/release-feed";
import { UpdateService, type Clock, type SignedUpdater } from "./updater/update-service";

const menuState = vi.hoisted(() => ({
  built: [] as MenuItemConstructorOptions[][],
  applied: [] as unknown[],
}));

vi.mock("electron", () => {
  const buildItem = (o: MenuItemConstructorOptions): Record<string, unknown> => ({
    id: o.id ?? "",
    label: o.label ?? "",
    role: o.role,
    accelerator: o.accelerator,
    enabled: o.enabled ?? true,
    click: o.click,
    submenu: Array.isArray(o.submenu) ? { items: o.submenu.map(buildItem) } : undefined,
  });
  const walk = (items: Record<string, unknown>[]): Record<string, unknown>[] =>
    items.flatMap((i) => [i, ...(i.submenu ? walk((i.submenu as { items: Record<string, unknown>[] }).items) : [])]);
  return {
    Menu: {
      buildFromTemplate: vi.fn((template: MenuItemConstructorOptions[]) => {
        menuState.built.push(template);
        const items = template.map(buildItem);
        return {
          items,
          getMenuItemById: (id: string) => walk(items).find((i) => i.id === id) ?? null,
        };
      }),
      setApplicationMenu: vi.fn((menu: unknown) => {
        menuState.applied.push(menu);
      }),
    },
  };
});

import { AppMenu, appMenuTemplate, checkUpdatesMenuItem, updateDialogSpec } from "./app-menu";

const RELEASE: UpdateRelease = {
  version: "0.20.0",
  channel: "beta",
  page: "https://github.com/popodidi/axe/releases/tag/v0.20.0",
  schema: 55,
};

const CANDIDATE: Candidate = {
  ...RELEASE,
  tag: "v0.20.0",
  dmg: "https://github.com/popodidi/axe/releases/download/v0.20.0/Axe-Desktop-0.20.0-arm64.dmg",
  yml: "https://github.com/popodidi/axe/releases/download/v0.20.0/beta-mac.yml",
};

const fakeClock = (): Clock => ({
  now: () => Date.parse("2026-12-18T02:00:00Z"),
  setTimeout: () => 1,
  clearTimeout: () => {},
});

const state = (patch: Partial<UpdateState> = {}): UpdateState => ({
  ...UPDATE_IDLE("unsigned", "beta", "0.19.0"),
  ...patch,
});

beforeEach(() => {
  menuState.built.length = 0;
  menuState.applied.length = 0;
});

describe("appMenuTemplate", () => {
  it("places Check for Updates… and Settings… (Cmd/Ctrl-,) directly after About, replaces fileMenu with Close Pane on Cmd/Ctrl-W, and preserves native roles", () => {
    const checkUpdates = vi.fn();
    const openSettings = vi.fn();
    const closeActivePane = vi.fn();
    const closeWindow = vi.fn();
    const tpl = appMenuTemplate({ appName: "Axe", update: state() }, { checkUpdates, openSettings, closeActivePane, closeWindow });

    expect(tpl.map((m) => m.role ?? m.label)).toEqual(["Axe", "File", "editMenu", "viewMenu", "windowMenu", "help"]);

    const appSubmenu = tpl[0].submenu as MenuItemConstructorOptions[];
    expect(appSubmenu[0]).toEqual({ role: "about", label: "About Axe" });
    expect(appSubmenu[1]).toMatchObject({
      id: "check-for-updates",
      label: "Check for Updates…",
      enabled: true,
    });
    expect(appSubmenu[2]).toMatchObject({
      id: "settings",
      label: "Settings…",
      accelerator: "CommandOrControl+,",
    });
    expect(appSubmenu[3]).toEqual({ type: "separator" });
    expect(appSubmenu[6]).toEqual({ role: "hide", label: "Hide Axe" });
    expect(appSubmenu[10]).toEqual({ role: "quit", label: "Quit Axe" });
    expect(appSubmenu.map((i) => i.role ?? i.id ?? i.type)).toEqual([
      "about",
      "check-for-updates",
      "settings",
      "separator",
      "services",
      "separator",
      "hide",
      "hideOthers",
      "unhide",
      "separator",
      "quit",
    ]);

    const fileSubmenu = tpl[1].submenu as MenuItemConstructorOptions[];
    expect(fileSubmenu.map((i) => i.id ?? i.type)).toEqual(["new-tab", "close-active-pane", "separator", "close-window"]);
    expect(fileSubmenu[0]).toMatchObject({
      id: "new-tab",
      label: "New Tab",
      accelerator: "CommandOrControl+T",
    });
    expect(fileSubmenu[0].role).toBeUndefined();
    expect(fileSubmenu[1]).toMatchObject({
      id: "close-active-pane",
      label: "Close Pane",
      accelerator: "CommandOrControl+W",
    });
    expect(fileSubmenu[1].role).toBeUndefined();
    expect(fileSubmenu[3]).toMatchObject({
      id: "close-window",
      label: "Close Window",
      accelerator: "Shift+CommandOrControl+W",
    });
    expect(fileSubmenu[3].role).toBeUndefined();

    (appSubmenu[1].click as () => void)();
    expect(checkUpdates).toHaveBeenCalledTimes(1);
    (appSubmenu[2].click as () => void)();
    expect(openSettings).toHaveBeenCalledTimes(1);

    (fileSubmenu[1].click as (i: unknown, w: unknown, e: { triggeredByAccelerator?: boolean }) => void)(
      null,
      undefined,
      { triggeredByAccelerator: false },
    );
    expect(closeActivePane).toHaveBeenLastCalledWith("menu");

    (fileSubmenu[1].click as (i: unknown, w: unknown, e: { triggeredByAccelerator?: boolean }) => void)(
      null,
      undefined,
      { triggeredByAccelerator: true },
    );
    expect(closeActivePane).toHaveBeenLastCalledWith("shortcut");

    (fileSubmenu[3].click as () => void)();
    expect(closeWindow).toHaveBeenCalledTimes(1);
  });

  it("reflects checking, downloading, off, and ready/available/error states", () => {
    const noop = vi.fn();
    expect(checkUpdatesMenuItem(state({ phase: "checking" }), noop)).toMatchObject({
      label: "Checking for Updates…",
      enabled: false,
    });
    expect(checkUpdatesMenuItem(state({ mode: "signed", phase: "downloading", release: RELEASE }), noop)).toMatchObject({
      label: "Downloading Update…",
      enabled: false,
    });
    expect(checkUpdatesMenuItem(state({ mode: "off", phase: "idle" }), noop)).toMatchObject({
      label: "Check for Updates…",
      enabled: false,
    });
    for (const phase of ["idle", "up_to_date", "available", "ready", "held", "error"] as const) {
      expect(checkUpdatesMenuItem(state({ phase, release: RELEASE }), noop)).toMatchObject({
        label: "Check for Updates…",
        enabled: true,
      });
    }
  });
});

describe("AppMenu + UpdateService integration", () => {
  it("dispatches clicks into the shared UpdateService and deduplicates concurrent checks", async () => {
    let resolveFeed!: (c: Candidate | null) => void;
    const newest = vi.fn(
      () =>
        new Promise<Candidate | null>((resolve) => {
          resolveFeed = resolve;
        }),
    );
    const updates = new UpdateService({
      mode: "unsigned",
      current: "0.19.0",
      channel: "beta",
      feed: { newest },
      localSchema: () => 55,
      clock: fakeClock(),
      openExternal: vi.fn(),
    });

    const menu = new AppMenu({ checkUpdates: () => void updates.check() });
    const sync = () => menu.update({ appName: "Axe", update: updates.state });
    updates.onChange(sync);
    sync();

    expect(menuState.applied).toHaveLength(1);
    expect(menu.click("check-for-updates")).toBe(true);
    expect(newest).toHaveBeenCalledTimes(1);

    // While checking, menu disables the item and concurrent calls join the same operation.
    expect(menu.items().find((i) => i.id === "check-for-updates")).toMatchObject({
      label: "Checking for Updates…",
      enabled: false,
    });
    expect(menu.click("check-for-updates")).toBe(false);
    const joined = updates.check();
    expect(newest).toHaveBeenCalledTimes(1);

    resolveFeed(CANDIDATE);
    const res = await joined;
    expect(res.phase).toBe("available");
    expect(res.release?.version).toBe("0.20.0");
    expect(menu.items().find((i) => i.id === "check-for-updates")).toMatchObject({
      label: "Check for Updates…",
      enabled: true,
    });
  });

  it("handles signed download-ready and error states cleanly without redundant menu rebuilds", async () => {
    let resolveDownload!: () => void;
    const updater: SignedUpdater = {
      download: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            resolveDownload = resolve;
          }),
      ),
      quitAndInstall: vi.fn(),
    };
    const newest = vi
      .fn<() => Promise<Candidate | null>>()
      .mockResolvedValueOnce(CANDIDATE)
      .mockRejectedValueOnce(new Error("offline"));

    const updates = new UpdateService({
      mode: "signed",
      current: "0.19.0",
      channel: "beta",
      feed: { newest },
      localSchema: () => 55,
      updater,
      clock: fakeClock(),
      openExternal: vi.fn(),
    });

    const menu = new AppMenu({ checkUpdates: () => void updates.check() });
    const sync = () => menu.update({ appName: "Axe", update: updates.state });
    updates.onChange(sync);
    sync();

    const appliedBefore = menuState.applied.length;
    // Redundant sync with unchanged label/enabled does not rebuild the native menu.
    sync();
    expect(menuState.applied).toHaveLength(appliedBefore);

    const first = updates.check();
    await vi.waitFor(() => {
      expect(menu.items().find((i) => i.id === "check-for-updates")).toMatchObject({
        label: "Downloading Update…",
        enabled: false,
      });
    });

    resolveDownload();
    expect((await first).phase).toBe("ready");
    expect(menu.items().find((i) => i.id === "check-for-updates")).toMatchObject({
      label: "Check for Updates…",
      enabled: true,
    });

    // Subsequent check failure preserves the ready state and records the error.
    const second = await updates.check();
    expect(second.phase).toBe("ready");
    expect(second.error).toBe("offline");
  });
});

describe("updateDialogSpec", () => {
  it("formats clear fallback dialogs for up-to-date, available, ready, held, and error states", () => {
    expect(updateDialogSpec(state({ phase: "up_to_date" }))).toMatchObject({
      type: "info",
      message: "Axe is up to date",
      detail: "You are running v0.19.0.",
    });
    expect(updateDialogSpec(state({ phase: "available", release: RELEASE }))).toMatchObject({
      type: "info",
      message: "Update available (v0.20.0)",
      action: "download",
      buttons: ["Download DMG", "Later"],
    });
    expect(updateDialogSpec(state({ mode: "signed", phase: "failed", release: RELEASE, failure: { count: 2, reason: "The connection was interrupted." } }))).toMatchObject({
      type: "warning",
      message: "Update download failed (v0.20.0)",
      detail: "The connection was interrupted.",
      action: "retry",
      buttons: ["Retry", "Later"],
    });
    expect(updateDialogSpec(state({ mode: "signed", phase: "ready", release: RELEASE }))).toMatchObject({
      type: "info",
      message: "Update ready (v0.20.0)",
      action: "install",
      buttons: ["Restart to Install", "Later"],
    });
    expect(updateDialogSpec(state({ phase: "held", release: RELEASE, held: { local: 56, remote: 55 } }))).toMatchObject({
      type: "warning",
      message: "Update held (v0.20.0)",
    });
    expect(updateDialogSpec(state({ phase: "moved", release: { ...RELEASE, version: "0.21.0-edge.9.ab12cd3", channel: "edge" } }))).toMatchObject({
      type: "info",
      message: "Edge builds now ship as Axe Edge",
      detail: "Axe Edge v0.21.0-edge.9.ab12cd3 installs beside Axe and offers to bring your profiles over. Axe stays on releases (v0.19.0).",
      action: "download",
      buttons: ["Download Axe Edge", "Later"],
    });
    expect(updateDialogSpec(state({ phase: "error", error: "network down" }))).toMatchObject({
      type: "error",
      message: "Update check failed",
      detail: "network down",
    });
  });
});
