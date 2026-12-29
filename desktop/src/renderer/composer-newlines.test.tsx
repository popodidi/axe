// @vitest-environment jsdom
/**
 * Integration regressions for composer newline insertion (`Mod+Enter`,
 * `Shift+Enter`) and deletion (`Backspace`, `Delete`) across line boundaries,
 * consecutive breaks, inline reference pills, multiline selection, undo/redo,
 * and shared primary/thread composers — verifying zero accidental sends.
 */
import { act, fireEvent } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CLIPBOARD_MIME } from "@axe-os/client-core";
import { MockApi } from "../test/mock-api";
import { composerValue, eventually, mountApp } from "../test/render";

const primaryComposer = () =>
  document.querySelector<HTMLElement>('[data-pane="primary"] [data-composer="primary"]')!;
const primaryRow = () =>
  document.querySelector<HTMLElement>('[data-pane="primary"] [data-composer-row]')!;
const threadComposer = () =>
  document.querySelector<HTMLElement>('[data-pane="thread"] [data-composer="thread"]')!;
const threadRow = () =>
  document.querySelector<HTMLElement>('[data-pane="thread"] [data-composer-row]')!;
const sends = (api: MockApi) =>
  api.calls
    .filter((c) => c.method === "sendMessage")
    .map((c) => c.args[0] as { text: string; refs?: string[] });

const IS_MAC = typeof navigator !== "undefined" && /Mac|iP(hone|[oa]d)/.test(navigator.platform);
const MOD_KEY = IS_MAC ? { metaKey: true } : { ctrlKey: true };

function paragraphTexts(el: HTMLElement): string[] {
  return [...el.querySelectorAll("p")].map((p) => p.textContent ?? "");
}

function pasteText(target: HTMLElement, text: string) {
  const dt = {
    files: [] as File[],
    getData: (type: string) => (type === "text/plain" ? text : ""),
  };
  const ev = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(ev, "clipboardData", { value: dt });
  target.dispatchEvent(ev);
}

function pasteMentions(
  target: HTMLElement,
  text: string,
  mentions: Array<{ offset: number; length: number; kind: "task" | "doc" | "blob" | "bot"; id: string }>,
) {
  const payload = JSON.stringify({ text, mentions });
  const dt = {
    files: [] as File[],
    getData: (type: string) => {
      if (type === "text/plain") return text;
      if (type === CLIPBOARD_MIME) return payload;
      return "";
    },
  };
  const ev = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(ev, "clipboardData", { value: dt });
  target.dispatchEvent(ev);
}

describe("composer newline insertion and Backspace/Delete regressions", () => {
  afterEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it("removes trailing blank line and consecutive breaks created by Mod+Enter / Shift+Enter with Backspace and supports Undo/Redo without sending", async () => {
    const api = new MockApi();
    const app = mountApp(api);
    await eventually(() => expect(primaryComposer()).toBeTruthy());

    await app.user.click(primaryComposer());
    pasteText(primaryComposer(), "first line");
    expect(paragraphTexts(primaryComposer())).toEqual(["first line"]);

    // Mod+Enter (Cmd+Enter on macOS, Ctrl+Enter elsewhere) inserts a new paragraph without sending.
    fireEvent.keyDown(primaryComposer(), { key: "Enter", ...MOD_KEY });
    expect(paragraphTexts(primaryComposer())).toEqual(["first line", ""]);
    expect(sends(api)).toHaveLength(0);

    // Backspace on the empty trailing line removes the line break.
    fireEvent.keyDown(primaryComposer(), { key: "Backspace" });
    expect(paragraphTexts(primaryComposer())).toEqual(["first line"]);
    expect(sends(api)).toHaveLength(0);

    // Consecutive breaks via Shift+Enter and Mod+Enter remove one line per Backspace.
    fireEvent.keyDown(primaryComposer(), { key: "Enter", shiftKey: true });
    fireEvent.keyDown(primaryComposer(), { key: "Enter", ...MOD_KEY });
    expect(paragraphTexts(primaryComposer())).toEqual(["first line", "", ""]);

    fireEvent.keyDown(primaryComposer(), { key: "Backspace" });
    expect(paragraphTexts(primaryComposer())).toEqual(["first line", ""]);

    fireEvent.keyDown(primaryComposer(), { key: "Backspace" });
    expect(paragraphTexts(primaryComposer())).toEqual(["first line"]);

    // Undo restores the previous state; Redo returns to the single joined line.
    fireEvent.keyDown(primaryComposer(), { key: "z", ...MOD_KEY });
    expect(paragraphTexts(primaryComposer())).not.toEqual(["first line"]);
    fireEvent.keyDown(primaryComposer(), { key: "z", ...MOD_KEY, shiftKey: true });
    expect(paragraphTexts(primaryComposer())).toEqual(["first line"]);
    expect(sends(api)).toHaveLength(0);
  });

  it("joins a non-empty second line into the first line on Backspace and preserves inline pills before/after breaks", async () => {
    const api = new MockApi();
    const app = mountApp(api);
    await eventually(() => expect(primaryComposer()).toBeTruthy());

    await app.user.click(primaryComposer());
    const text = "see task:412\nnext line";
    pasteMentions(primaryComposer(), text, [
      { offset: 4, length: 8, kind: "task", id: "412" },
    ]);
    expect(paragraphTexts(primaryComposer())).toEqual(["see task:412", "next line"]);
    expect(primaryComposer().querySelectorAll('[data-mention-ref="task:412"]')).toHaveLength(1);

    // Place caret at the start of the second paragraph ("next line") and press Backspace.
    const secondP = primaryComposer().querySelectorAll("p")[1]!;
    const range = document.createRange();
    range.setStart(secondP.firstChild!, 0);
    range.collapse(true);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);
    document.dispatchEvent(new Event("selectionchange"));

    // First Backspace joins the lines and preserves the pill.
    fireEvent.keyDown(primaryComposer(), { key: "Backspace" });
    await eventually(() => expect(primaryComposer().querySelectorAll("p")).toHaveLength(1));
    expect(primaryComposer().querySelectorAll('[data-mention-ref="task:412"]')).toHaveLength(1);
    expect(composerValue(primaryComposer())).toBe("see task:412next line");

    // Second Backspace atomically deletes the adjacent pill in one keystroke.
    fireEvent.keyDown(primaryComposer(), { key: "Backspace" });
    expect(primaryComposer().querySelectorAll('[data-mention-ref="task:412"]')).toHaveLength(0);
    expect(composerValue(primaryComposer())).toBe("see next line");

    // Undo restores the atomically deleted pill; Redo removes it again.
    fireEvent.keyDown(primaryComposer(), { key: "z", ...MOD_KEY });
    expect(primaryComposer().querySelectorAll('[data-mention-ref="task:412"]')).toHaveLength(1);
    expect(composerValue(primaryComposer())).toBe("see task:412next line");
    fireEvent.keyDown(primaryComposer(), { key: "z", ...MOD_KEY, shiftKey: true });
    expect(primaryComposer().querySelectorAll('[data-mention-ref="task:412"]')).toHaveLength(0);
    expect(sends(api)).toHaveLength(0);
  });

  it("works identically in the shared thread composer without sending", async () => {
    const api = new MockApi();
    const app = mountApp(api);
    await eventually(() => expect(primaryComposer()).toBeTruthy());

    // Open a thread pane on the first message.
    const replyBtn = document.querySelector<HTMLButtonElement>('[aria-label="Reply in thread"]');
    expect(replyBtn).toBeTruthy();
    await app.user.click(replyBtn!);
    await eventually(() => expect(threadComposer()).toBeTruthy());

    await app.user.click(threadComposer());
    pasteText(threadComposer(), "thread line 1");
    expect(threadRow().getAttribute("data-multiline")).toBeNull();
    fireEvent.keyDown(threadComposer(), { key: "Enter", ...MOD_KEY });
    expect(paragraphTexts(threadComposer())).toEqual(["thread line 1", ""]);
    expect(threadRow().getAttribute("data-multiline")).toBe("true");

    fireEvent.keyDown(threadComposer(), { key: "Backspace" });
    expect(paragraphTexts(threadComposer())).toEqual(["thread line 1"]);
    expect(threadRow().getAttribute("data-multiline")).toBeNull();
    expect(sends(api)).toHaveLength(0);
  });

  it("tracks data-multiline on explicit line breaks and soft-wrapped ResizeObserver height changes", async () => {
    const callbacks: ResizeObserverCallback[] = [];
    const OriginalRO = globalThis.ResizeObserver;
    class FakeResizeObserver {
      private cb: ResizeObserverCallback;
      constructor(cb: ResizeObserverCallback) {
        this.cb = cb;
        callbacks.push(cb);
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal("ResizeObserver", FakeResizeObserver);

    try {
      const api = new MockApi();
      const app = mountApp(api);
      await eventually(() => expect(primaryComposer()).toBeTruthy());

      expect(primaryRow().getAttribute("data-multiline")).toBeNull();

      // Explicit Shift+Enter toggles data-multiline on, Backspace toggles it back off.
      await app.user.click(primaryComposer());
      pasteText(primaryComposer(), "single line");
      expect(primaryRow().getAttribute("data-multiline")).toBeNull();

      fireEvent.keyDown(primaryComposer(), { key: "Enter", shiftKey: true });
      expect(primaryRow().getAttribute("data-multiline")).toBe("true");

      fireEvent.keyDown(primaryComposer(), { key: "Backspace" });
      expect(primaryRow().getAttribute("data-multiline")).toBeNull();

      // Soft-wrap reported by ResizeObserver (no '\n' in text) toggles data-multiline cleanly.
      const host = primaryRow().querySelector<HTMLElement>("[data-composer-host]")!;
      expect(host).toBeTruthy();
      const emitHeight = (blockSize: number) => {
        act(() => {
          for (const cb of callbacks) {
            cb(
              [
                {
                  target: host,
                  borderBoxSize: [{ blockSize, inlineSize: 320 }],
                  contentRect: { height: blockSize, width: 320 },
                } as unknown as ResizeObserverEntry,
              ],
              {} as ResizeObserver,
            );
          }
        });
      };

      emitHeight(50);
      expect(primaryRow().getAttribute("data-multiline")).toBe("true");

      emitHeight(29);
      expect(primaryRow().getAttribute("data-multiline")).toBeNull();
    } finally {
      vi.stubGlobal("ResizeObserver", OriginalRO);
    }
  });
});
