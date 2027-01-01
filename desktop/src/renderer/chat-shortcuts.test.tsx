// @vitest-environment jsdom
/**
 * Comprehensive renderer interaction tests for task 4095 (Replace HUD mode with
 * hideable side chat and shortcuts) + Amendment #1608 (Empty canvas shortcut hints).
 */
import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "./app";
import { createHud } from "./hud-store";
import { createWorkspaceStore } from "./workspace-store";
import { FakeMic, MockApi } from "../test/mock-api";
import { eventually } from "../test/render";
import type { ChatShortcutEvent } from "../shared/ipc";

function mountFull(api: MockApi, init?: Parameters<typeof createHud>[0]) {
  const hud = createHud(init);
  const workspace = createWorkspaceStore();
  const shortcutListeners = new Set<(ev: ChatShortcutEvent) => void>();
  const focusHost = vi.fn();
  const extendedApi = Object.assign(api, {
    onChatShortcut: (cb: (ev: ChatShortcutEvent) => void) => {
      shortcutListeners.add(cb);
      return () => shortcutListeners.delete(cb);
    },
    focusHost,
  });
  const user = userEvent.setup({ delay: null });
  const view = render(<App api={extendedApi} hud={hud} workspace={workspace} recorder={new FakeMic()} />);
  return {
    ...view,
    user,
    hud,
    workspace,
    focusHost,
    emitMainShortcut: (ev: ChatShortcutEvent) => {
      act(() => {
        for (const cb of shortcutListeners) cb(ev);
      });
    },
  };
}

const primaryComposer = () =>
  document.querySelector<HTMLElement>('[data-testid="hud-card"] [data-pane="primary"] [data-composer-input]');

afterEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
});

describe("Hideable side chat, top-bar controls, and app-scoped shortcuts (task 4095)", () => {
  it("renders simplified top-bar controls across side, full, and hidden states (no Portal button, Hide available in full mode)", async () => {
    const api = new MockApi();
    const app = mountFull(api);
    await eventually(() => expect(screen.getByTestId("hud")).toBeTruthy());

    // First-run defaults to visible side chat; no HUD pill or top-bar Portal button exists.
    expect(app.hud.getState().form).toBe("side");
    expect(screen.queryByTestId("hud-pill")).toBeNull();
    expect(screen.queryByTestId("chrome-portal")).toBeNull();
    expect(screen.getByTestId("chrome-chat-layout")).toBeTruthy();
    expect(screen.getByTestId("chrome-chat-hide")).toBeTruthy();
    expect(screen.queryByTestId("chrome-chat-show")).toBeNull();
    expect(screen.getByTestId("chrome-chat-layout").getAttribute("aria-label")).toContain("Full-area chat");
    expect(screen.getByTestId("chrome-chat-hide").getAttribute("aria-label")).toMatch(/Hide chat \((⌘B|Ctrl\+B)\)/);

    // Click side/full toggle -> full mode: Hide button stays available, toggle flips to Side chat.
    await app.user.click(screen.getByTestId("chrome-chat-layout"));
    expect(app.hud.getState().form).toBe("full");
    expect(screen.getByTestId("chrome-chat-layout")).toBeTruthy();
    expect(screen.getByTestId("chrome-chat-layout").getAttribute("aria-label")).toMatch(/Side chat \((⌘⇧B|Ctrl\+Shift\+B)\)/);
    expect(screen.getByTestId("chrome-chat-hide")).toBeTruthy();
    expect(screen.queryByTestId("chrome-chat-show")).toBeNull();

    // Click Hide in full mode -> hidden mode (preserving lastExpanded: "full").
    await app.user.click(screen.getByTestId("chrome-chat-hide"));
    expect(app.hud.getState().form).toBe("hidden");
    expect(app.hud.getState().lastExpanded).toBe("full");
    expect(screen.queryByTestId("hud-pill")).toBeNull();
    expect(screen.getByTestId("chrome-chat-layout")).toBeTruthy();
    expect(screen.queryByTestId("chrome-chat-hide")).toBeNull();
    expect(screen.getByTestId("chrome-chat-show")).toBeTruthy();
    expect(screen.getByTestId("hud-card").getAttribute("aria-hidden")).toBe("true");
    expect(screen.getByTestId("hud-card").hasAttribute("inert")).toBe(true);

    // Click Show chat -> restores lastExpanded ("full").
    await app.user.click(screen.getByTestId("chrome-chat-show"));
    expect(app.hud.getState().form).toBe("full");
    expect(screen.getByTestId("hud-card").getAttribute("aria-hidden")).toBe("false");

    // Click side/full toggle -> side mode -> Hide -> Show restores side.
    await app.user.click(screen.getByTestId("chrome-chat-layout"));
    expect(app.hud.getState().form).toBe("side");
    await app.user.click(screen.getByTestId("chrome-chat-hide"));
    expect(app.hud.getState().form).toBe("hidden");
    await app.user.click(screen.getByTestId("chrome-chat-show"));
    expect(app.hud.getState().form).toBe("side");
  });

  it("handles Main-dispatched child-view shortcuts: focuses host only when showing/expanding, preserving browser focus on hide", async () => {
    const api = new MockApi();
    const app = mountFull(api, { form: "side" });
    await eventually(() => expect(primaryComposer()).toBeTruthy());

    // side -> hidden from focused browser WebContentsView: must NOT steal focus back to host.
    app.emitMainShortcut({ command: "toggle_chat_visibility", source: "child-view" });
    expect(app.hud.getState().form).toBe("hidden");
    expect(app.focusHost).not.toHaveBeenCalled();

    // hidden -> side from focused browser WebContentsView: focuses host + composer.
    app.emitMainShortcut({ command: "toggle_chat_visibility", source: "child-view" });
    expect(app.hud.getState().form).toBe("side");
    expect(app.focusHost).toHaveBeenCalledTimes(1);
    await eventually(() => expect(document.activeElement).toBe(primaryComposer()));

    // side -> full from child view: focuses host (browser becomes occluded).
    app.emitMainShortcut({ command: "toggle_chat_layout", source: "child-view" });
    expect(app.hud.getState().form).toBe("full");
    expect(app.focusHost).toHaveBeenCalledTimes(2);
  });

  it("handles rapid interrupted transitions cleanly and teaches both chat shortcuts on empty canvas", async () => {
    const api = new MockApi();
    const app = mountFull(api, { form: "side" });
    await eventually(() => expect(screen.getByTestId("canvas-empty-hints")).toBeTruthy());

    // Both chat shortcuts + search hint are visible and interactive on empty canvas.
    const visBtn = screen.getByTestId("canvas-empty-hint-toggle-chat");
    const layBtn = screen.getByTestId("canvas-empty-hint-toggle-layout");
    const searchBtn = screen.getByTestId("canvas-empty-hint");
    expect(visBtn.textContent).toContain("Show / hide chat");
    expect(layBtn.textContent).toContain("Side / full chat");
    expect(searchBtn.textContent).toContain("Search");

    // Rapid interrupted sequence: side -> hidden -> full -> side -> hidden -> side.
    fireEvent.click(visBtn);
    expect(app.hud.getState().form).toBe("hidden");
    // Hints remain visible when chat is hidden and canvas is empty.
    expect(screen.getByTestId("canvas-empty-hints")).toBeTruthy();

    fireEvent.click(screen.getByTestId("canvas-empty-hint-toggle-layout"));
    expect(app.hud.getState().form).toBe("full");
    // Hints hide in full-area chat.
    expect(screen.queryByTestId("canvas-empty-hints")).toBeNull();

    fireEvent.keyDown(document.body, { key: "b", code: "KeyB", metaKey: true });
    expect(app.hud.getState().form).toBe("hidden");
    expect(screen.getByTestId("canvas-empty-hints")).toBeTruthy();

    fireEvent.keyDown(document.body, { key: "b", code: "KeyB", metaKey: true });
    expect(app.hud.getState().form).toBe("full");
    expect(screen.queryByTestId("canvas-empty-hints")).toBeNull();
  });
});
