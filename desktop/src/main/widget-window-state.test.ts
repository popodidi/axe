import { expect, it, vi } from "vitest";
import { CH } from "../shared/ipc";
import { readPlacements, visibleBounds, allowsWidgetIpc, closeFocusedWidget } from "./widget-window-state";

const bounds = { x: 2300, y: 10, width: 1800, height: 900 };
const record = { paneId: "pane_1", widgetId: "axe.runs", bounds, display: 2, fullScreen: true };
it("clamps normal bounds to a surviving display", () => {
  const primary = { id: 1, workArea: { x: 0, y: 25, width: 1200, height: 800 } };
  expect(visibleBounds(record, [primary], primary)).toEqual(primary.workArea);
  expect(visibleBounds(record, [primary, { id: 2, workArea: bounds }], primary)).toEqual(bounds);
});
it("ignores old, corrupt and duplicate placements", () => {
  expect(readPlacements({ version: 0, windows: [record] })).toEqual([]);
  expect(readPlacements({ version: 1, windows: [null, {}, { ...record, bounds: {} }, record, record] })).toEqual([record]);
});
it("limits widget senders to reads and their own native view", () => {
  expect(allowsWidgetIpc(undefined, CH.hubSubscribe, [])).toBe(false);
  const owner = { id: "window_1", store: true };
  expect(allowsWidgetIpc(owner, CH.widgetDestroy, ["pane_1"])).toBe(false);
  expect(allowsWidgetIpc(owner, CH.widgetDestroy, [owner.id])).toBe(true);
  expect(allowsWidgetIpc(owner, CH.setWorkspace, [])).toBe(false);
  expect(allowsWidgetIpc(owner, CH.hubAction, [])).toBe(false);
});
it("routes Close Pane to the focused widget only", () => {
  const win = { close: vi.fn(), destroy: vi.fn() };
  const windows = [{ win, profile: "a" }];
  expect(closeFocusedWidget(windows, null)).toBe(false);
  expect(closeFocusedWidget(windows, win)).toBe(true);
  expect(win.close).toHaveBeenCalledOnce();
});
