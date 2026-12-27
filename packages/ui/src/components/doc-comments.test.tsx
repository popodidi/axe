// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { anchorFromRange, DocComments, type CommentClient } from "./doc-comments";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("anchors the second Chinese phrase across inline elements", () => {
  const root = document.createElement("div");
  root.innerHTML = '<p>重新開始</p><h2 id="next">下一步</h2><p>請<strong>重新</strong><em>開始</em>。</p>';
  const range = document.createRange();
  range.setStart(root.querySelector("strong")!.firstChild!, 0);
  range.setEnd(root.querySelector("em")!.firstChild!, 2);
  expect(anchorFromRange(root, range)).toEqual({
    quote: "重新開始", prefix: "重新開始 下一步 請", suffix: "。",
    section: { id: "next", text: "下一步" },
  });
});

it("keeps the draft on failure and ignores composition Enter", async () => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  const add = vi.fn().mockRejectedValue(new Error("Offline"));
  const client = { add, errorText: (e: Error) => e.message } as unknown as CommentClient;
  const slot = document.createElement("div");
  document.body.append(slot);
  const view = (version: string, tab: "info" | "comments" = "comments") => (
    <DocComments client={client} path="guide.md" version={version} snapshot={{ comments: { comments: [] }, error: null }}
      markdown={false} pageUrl="" rail={{ slot, tab, onTab: vi.fn() }}>Guide</DocComments>
  );
  const { rerender } = render(view("a"));
  const box = screen.getByLabelText("Comment on this doc");
  fireEvent.change(box, { target: { value: "保留" } });
  fireEvent.keyDown(box, { key: "Enter", ctrlKey: true, isComposing: true });
  expect(add).not.toHaveBeenCalled();
  fireEvent.submit(box.closest("form")!);
  await screen.findByText("Offline");
  rerender(view("a", "info"));
  rerender(view("b"));
  expect((screen.getByLabelText("Comment on this doc") as HTMLTextAreaElement).value).toBe("保留");
});
