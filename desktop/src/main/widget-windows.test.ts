import { EventEmitter } from "node:events";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { bundledManifest } from "../shared/canvas/presets";
import { WidgetWindows } from "./widget-windows";

const bounds = { x: 80, y: 30, width: 900, height: 680 };
vi.mock("electron", () => ({
  screen: {
    getDisplayMatching: () => ({ id: 1 }),
    getPrimaryDisplay: () => ({ id: 1, workArea: bounds }),
    getAllDisplays: () => [],
  },
  BrowserWindow: class extends EventEmitter {
    webContents = Object.assign(new EventEmitter(), { id: 7, setWindowOpenHandler: vi.fn(), send: vi.fn() });
    full = false;
    getNormalBounds = () => bounds;
    isFullScreen = () => this.full;
    setFullScreen = (full: boolean) => { this.full = full; };
    isDestroyed = () => false;
    loadFile = async () => { this.emit("ready-to-show"); };
    show = vi.fn();
    destroy = () => this.emit("closed");
    close = () => { this.emit("close"); this.destroy(); };
  },
}));

const pane = { paneId: "pane_1", widgetId: "axe.runs", version: "1.0.0", configRev: 1, bindings: {}, config: {} };
const widget = { pane, manifest: bundledManifest("axe.runs"), theme: "dark" as const };

it("preserves native full screen across profile switch and relaunch, forgets a user close", () => {
  const userData = mkdtempSync(join(tmpdir(), "widget-windows-"));
  let profile = "a";
  const launch = () => new WidgetWindows({
    userData, profile: () => profile, app: { rendererFile: "index.html" },
    hub: { attachWindow: () => () => {} } as never, views: {} as never, showMain: vi.fn(), dispatch: vi.fn(),
  });
  const first = launch();
  first.sync(profile, pane.paneId, widget, true);
  first.entries.get(7)!.win.setFullScreen(true);
  profile = "b";
  first.switchProfile(profile);
  expect(first.entries.size).toBe(0);
  first.sync("a", pane.paneId, widget, true);
  expect(first.entries.size).toBe(0);
  expect(first.ids(profile)).toEqual([]);

  profile = "a";
  const second = launch();
  second.sync(profile, pane.paneId, widget, false);
  expect(second.entries.get(7)!.win.isFullScreen()).toBe(true);
  second.switchProfile(null);
  expect(second.entries.size).toBe(0);
  second.sync(profile, pane.paneId, widget, false);
  second.entries.get(7)!.win.close();
  expect(second.ids(profile)).toEqual([]);
  second.switchProfile(null);
});

it("holds the last link until the reopened canvas listens, and drops it for another profile", () => {
  let profile = "a";
  const dispatch = vi.fn();
  const showMain = vi.fn();
  const windows = new WidgetWindows({
    userData: mkdtempSync(join(tmpdir(), "widget-windows-")), profile: () => profile, app: { rendererFile: "index.html" },
    hub: { attachWindow: () => () => {} } as never, views: {} as never, showMain, dispatch,
  });
  const click = (target: string) => windows.request(7, { type: "link", target });
  const target = (call: number) => dispatch.mock.calls[call][2].target;
  windows.ids("a");
  windows.sync("a", pane.paneId, widget, true);
  click("task:1");
  expect(target(0)).toBe("task:1");

  windows.mainClosed();
  click("task:2");
  click("task:3");
  expect(showMain).toHaveBeenCalledTimes(3);
  expect(dispatch).toHaveBeenCalledTimes(1);
  windows.ids("a");
  windows.ids("a");
  expect(dispatch).toHaveBeenCalledTimes(2);
  expect(target(1)).toBe("task:3");

  windows.mainClosed();
  click("task:4");
  profile = "b";
  windows.switchProfile(profile);
  windows.ids("b");
  expect(dispatch).toHaveBeenCalledTimes(2);
});
