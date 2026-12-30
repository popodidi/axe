/**
 * Rendered-renderer plumbing for Vitest + jsdom: mount the real App on a
 * MockApi with a fresh HUD store, a user-event driver with no delays, and
 * a settle step for effects and frames.
 */
import { act, cleanup, render, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach } from "vitest";
import { App } from "../renderer/app";
import { createHud } from "../renderer/hud-store";
import { FakeMic, type MockApi } from "./mock-api";

// jsdom has no canvas: the dot grid draws nothing there.
HTMLCanvasElement.prototype.getContext = (() => null) as typeof HTMLCanvasElement.prototype.getContext;

// jsdom omits Range/Element client-rect geometry needed by ProseMirror's scrollToSelection and coordsAtPos.
const ZERO_RECT = { left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
const EMPTY_RECTS = Object.assign([ZERO_RECT], { item: (i: number) => (i === 0 ? ZERO_RECT : null) }) as unknown as DOMRectList;
if (typeof Range !== "undefined") {
  if (!Range.prototype.getClientRects) Range.prototype.getClientRects = () => EMPTY_RECTS;
  if (!Range.prototype.getBoundingClientRect) Range.prototype.getBoundingClientRect = () => ZERO_RECT;
}
if (typeof Element !== "undefined") {
  if (!Element.prototype.getClientRects) Element.prototype.getClientRects = () => EMPTY_RECTS;
  if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = () => {};
}
if (typeof Text !== "undefined" && !("getClientRects" in Text.prototype)) {
  (Text.prototype as unknown as { getClientRects: () => DOMRectList }).getClientRects = () => EMPTY_RECTS;
}
if (typeof document !== "undefined" && !document.elementFromPoint) {
  document.elementFromPoint = () => null;
}

export const SEED = 20261215;
export const COMMAND = "npm -w axe-desktop test";

afterEach(async () => {
  cleanup();
  delete document.documentElement.dataset.theme;
  await act(() => new Promise((r) => setTimeout(r, 0)));
});

export function mountApp(api: MockApi, mic: FakeMic = new FakeMic()) {
  cleanup();
  document.body.innerHTML = "";
  delete document.documentElement.dataset.theme;
  const hud = createHud();
  const user = userEvent.setup({ delay: null });
  const view = render(<App api={api} hud={hud} recorder={mic} />);
  return { user, hud, mic, ...view };
}

export async function settle() {
  await act(async () => {
    for (let i = 0; i < 3; i++) {
      await new Promise((r) => setTimeout(r, 0));
      await new Promise((r) => requestAnimationFrame(() => r(null)));
    }
  });
}

export const eventually = (check: () => void) => waitFor(check, { timeout: 1500, interval: 5 });

/** Reads the plain-text value of a MentionEditor (`[data-composer]`) element. */
export function composerValue(el: HTMLElement | null | undefined): string {
  if (!el) return "";
  const paras = [...el.querySelectorAll(":scope > p")];
  if (paras.length > 0) {
    return paras
      .map((p, paraIndex) => {
        let out = "";
        // Live dictation is shown in the field, not part of its text.
        const nodes = [...p.childNodes].filter((n) => !(n instanceof HTMLElement && n.hasAttribute("data-live-text")));
        const meaningful = nodes.filter(
          (n) =>
            !(
              n instanceof HTMLElement &&
              (n.tagName === "BR" || n.classList.contains("ProseMirror-separator"))
            ),
        );
        for (let i = 0; i < nodes.length; i++) {
          const child = nodes[i];
          if (child instanceof HTMLElement && child.hasAttribute("data-slash-command")) {
            const name = child.getAttribute("data-slash-command") ?? "";
            const isOnlyBeforeNext =
              paraIndex === 0 && meaningful.length === 1 && paras.length > 1;
            out += isOnlyBeforeNext ? `/${name}` : `/${name} `;
          } else {
            out += child.textContent ?? "";
          }
        }
        return out;
      })
      .join("\n");
  }
  return el.textContent ?? "";
}

/** The dictated words on screen that are not text yet. */
export const liveText = (el: HTMLElement | null | undefined) => el?.querySelector("[data-live-text]")?.textContent?.trim() ?? "";

/** Replaces the plain-text contents of a MentionEditor in jsdom tests via real clipboard/keyboard events. */
export async function setComposerValue(
  user: ReturnType<typeof userEvent.setup> | null,
  el: HTMLElement,
  value: string,
) {
  const u = user ?? userEvent.setup({ delay: null });
  el.focus();
  for (let i = 0; i < 4 && (el.textContent || el.querySelectorAll("p").length > 1); i++) {
    const range = document.createRange();
    range.selectNodeContents(el);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
    document.dispatchEvent(new Event("selectionchange"));
    await u.keyboard("{Backspace}");
  }
  if (value) {
    const dt = {
      files: [] as File[],
      getData: (type: string) => (type === "text/plain" ? value : ""),
    };
    const ev = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(ev, "clipboardData", { value: dt });
    el.dispatchEvent(ev);
  }
}
