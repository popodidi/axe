// @vitest-environment jsdom
/**
 * Message markdown is parsed once per text and reused on remount (switching
 * back to a chat), while links and ref chips still act through the current
 * render's api and renderRef, never a cached closure.
 */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AxeApi } from "../../shared/ipc";
import { AxeContext } from "../api";
import { Markdown } from "./markdown";

afterEach(cleanup);

function mount(text: string, openExternal: (url: string) => unknown, extra: Partial<Parameters<typeof Markdown>[0]> = {}) {
  const api = { openExternal } as unknown as AxeApi;
  return render(
    <AxeContext.Provider value={api}>
      <Markdown text={text} {...extra} />
    </AxeContext.Provider>,
  );
}

describe("Markdown parse cache", () => {
  it("routes a remounted cached link through the current api", () => {
    const text = "See [docs](https://example.com/cache-test) **now**";
    const first = vi.fn(async () => ({ ok: true }));
    const a = mount(text, first);
    a.unmount();
    const second = vi.fn(async () => ({ ok: true }));
    mount(text, second);
    expect(screen.getByText("now").tagName).toBe("STRONG");
    fireEvent.click(screen.getByRole("link", { name: "docs" }));
    expect(second).toHaveBeenCalledWith("https://example.com/cache-test");
    expect(first).not.toHaveBeenCalled();
  });

  it("keys on the ref set: the same text renders a chip only when the ref is known", () => {
    const text = "Blocked on task:4147 today";
    const renderRef = (ref: string) => <b data-testid="chip">{ref}</b>;
    const a = mount(text, vi.fn(), { refs: new Set(["task:4147"]), renderRef });
    expect(screen.getByTestId("chip").textContent).toBe("task:4147");
    a.unmount();
    mount(text, vi.fn());
    expect(screen.queryByTestId("chip")).toBeNull();
    expect(screen.getByText(/Blocked on task:4147 today/)).toBeTruthy();
  });
});
