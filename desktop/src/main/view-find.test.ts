import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { ViewFind } from "./view-find";

function setup() {
  const page = new EventEmitter();
  let id = 0;
  const wc = {
    findInPage: vi.fn(() => ++id),
    stopFindInPage: vi.fn(),
    focus: vi.fn(),
    isDestroyed: () => false,
    on: (ev: string, fn: (...args: unknown[]) => void) => page.on(ev, fn),
  };
  const report = vi.fn();
  const find = new ViewFind(wc, report);
  const answer = (requestId: number, activeMatchOrdinal: number, matches: number, finalUpdate = true) => page.emit("found-in-page", {}, { requestId, activeMatchOrdinal, matches, finalUpdate });
  return { page, wc, find, report, answer };
}

describe("find in a native view", () => {
  it("starts a search for new words and steps through the same ones", () => {
    const { wc, find } = setup();
    find.search({ text: "cat", step: 0 });
    find.search({ text: "cat", step: 1 });
    find.search({ text: "cat", step: -1 });
    find.search({ text: "cats", step: 0 });
    expect(wc.findInPage.mock.calls).toEqual([
      ["cat", { forward: true, findNext: true }],
      ["cat", { forward: true, findNext: false }],
      ["cat", { forward: false, findNext: false }],
      ["cats", { forward: true, findNext: true }],
    ]);
  });

  it("reports the last count of the last request only", () => {
    const { find, report, answer } = setup();
    find.search({ text: "c", step: 0 });
    find.search({ text: "ca", step: 0 });
    answer(1, 1, 90);
    answer(2, 1, 4, false);
    expect(report).not.toHaveBeenCalled();
    answer(2, 1, 7);
    expect(report.mock.calls).toEqual([[{ current: 1, total: 7 }]]);
  });

  it("clears the marks for no words and when find closes, and gives the page the keyboard back", () => {
    const { page, wc, find, report, answer } = setup();
    find.search({ text: "cat", step: 0 });
    find.search({ text: "", step: 0 });
    expect(wc.stopFindInPage).toHaveBeenLastCalledWith("clearSelection");
    expect(find.open).toBe(true);
    find.search({ text: "cat", step: 0 });
    find.close(true);
    expect(find.open).toBe(false);
    expect(wc.stopFindInPage).toHaveBeenCalledTimes(2);
    expect(wc.focus).toHaveBeenCalledTimes(1);
    answer(2, 1, 3);
    page.emit("did-stop-loading");
    expect(report).not.toHaveBeenCalled();
    expect(wc.findInPage).toHaveBeenCalledTimes(2);
  });

  it("clears once more after the page's next frame, unless a new search has begun", async () => {
    const { wc, find } = setup();
    let drawn = () => {};
    const frame = vi.fn(() => new Promise<void>((r) => (drawn = r)));
    Object.assign(wc, { executeJavaScriptInIsolatedWorld: frame });
    find.search({ text: "cat", step: 0 });
    find.close(false);
    expect(wc.stopFindInPage).toHaveBeenCalledTimes(1);
    drawn();
    await Promise.resolve();
    expect(wc.stopFindInPage).toHaveBeenCalledTimes(2);
    find.search({ text: "cat", step: 0 });
    find.search({ text: "", step: 0 });
    find.search({ text: "dog", step: 0 });
    drawn();
    await Promise.resolve();
    expect(wc.stopFindInPage).toHaveBeenCalledTimes(3);
    // Nothing was searched, so there is no mark to wait for.
    find.close(false);
    find.close(false);
    expect(frame).toHaveBeenCalledTimes(3);
  });

  it("searches the next page the view loads", () => {
    const { page, wc, find } = setup();
    find.search({ text: "cat", step: 0 });
    page.emit("did-stop-loading");
    expect(wc.findInPage).toHaveBeenLastCalledWith("cat", { forward: true, findNext: true });
    expect(wc.findInPage).toHaveBeenCalledTimes(2);
  });
});
