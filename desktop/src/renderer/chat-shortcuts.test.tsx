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
import { FakeMic, MockApi, chatOf } from "../test/mock-api";
import { composerValue, eventually, settle } from "../test/render";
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

  it("handles Cmd+B and Cmd+Shift+B from all states with shifted single dispatch and composer focus", async () => {
    const api = new MockApi();
    const app = mountFull(api);
    await eventually(() => expect(primaryComposer()).toBeTruthy());

    // Type draft text so we verify preservation across all transitions.
    await app.user.click(primaryComposer()!);
    await app.user.type(primaryComposer()!, "Draft survives hide and full");
    expect(composerValue(primaryComposer())).toBe("Draft survives hide and full");

    // 1. Cmd+B from side -> hidden (works even while composer is focused).
    fireEvent.keyDown(primaryComposer()!, { key: "b", code: "KeyB", metaKey: true });
    expect(app.hud.getState().form).toBe("hidden");

    // 2. Cmd+B from hidden -> side AND focuses composer.
    fireEvent.keyDown(document.body, { key: "b", code: "KeyB", metaKey: true });
    expect(app.hud.getState().form).toBe("side");
    await eventually(() => expect(document.activeElement).toBe(primaryComposer()));
    expect(composerValue(primaryComposer())).toBe("Draft survives hide and full");

    // 3. Cmd+Shift+B from side -> full (single dispatch, no double fire).
    fireEvent.keyDown(document.body, { key: "B", code: "KeyB", metaKey: true, shiftKey: true });
    expect(app.hud.getState().form).toBe("full");

    // 4. Cmd+B from full -> hidden (preserving lastExpanded: "full") -> full.
    fireEvent.keyDown(document.body, { key: "b", code: "KeyB", metaKey: true });
    expect(app.hud.getState().form).toBe("hidden");
    expect(app.hud.getState().lastExpanded).toBe("full");
    fireEvent.keyDown(document.body, { key: "b", code: "KeyB", metaKey: true });
    expect(app.hud.getState().form).toBe("full");

    // 5. Ctrl+Shift+B from full -> side, then Ctrl+B -> hidden, then Ctrl+Shift+B -> full -> side.
    fireEvent.keyDown(document.body, { key: "B", code: "KeyB", ctrlKey: true, shiftKey: true });
    expect(app.hud.getState().form).toBe("side");
    fireEvent.keyDown(document.body, { key: "b", code: "KeyB", ctrlKey: true });
    expect(app.hud.getState().form).toBe("hidden");
    fireEvent.keyDown(document.body, { key: "B", code: "KeyB", ctrlKey: true, shiftKey: true });
    expect(app.hud.getState().form).toBe("full");
    fireEvent.keyDown(document.body, { key: "B", code: "KeyB", ctrlKey: true, shiftKey: true });
    expect(app.hud.getState().form).toBe("side");
    expect(composerValue(primaryComposer())).toBe("Draft survives hide and full");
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

  it("migrates persisted legacy pill mode to hidden, reveals chat on normal Cmd-K chat pick, and keeps canvas chat panes independent", async () => {
    const api = new MockApi();
    api.profiles.profiles[0].client = { companionSide: "left", sideWidth: 430 };
    api.chats.push(chatOf(2, ["owner", "bot:ops"]));
    api.messages.set(2, []);
    const app = mountFull(api, { form: "pill", width: 430, side: "left" });
    await eventually(() => expect(screen.getByTestId("hud")).toBeTruthy());

    // Legacy pill migrates to hidden with no HUD pill; side/width preserved
    // (they come from the profile, which loads after the HUD mounts).
    await eventually(() => expect(app.hud.getState()).toMatchObject({ form: "hidden", side: "left", width: 430 }));
    expect(screen.queryByTestId("hud-pill")).toBeNull();

    // Open an independent canvas axe.chat pane while main chat is hidden -> main chat stays hidden!
    act(() => {
      app.workspace.getState().openAutoSplitPane({ componentId: "axe.chat", bindings: { chatId: 2 } });
    });
    await settle();
    expect(app.hud.getState().form).toBe("hidden");
    expect(Object.values(app.workspace.getState().panes)).toHaveLength(1);

    // Normal Cmd-K chat selection reveals main chat (never stays hidden) without disturbing canvas chat pane.
    fireEvent.keyDown(document.body, { key: "k", ctrlKey: true });
    await eventually(() => expect(screen.getByTestId("cmdk")).toBeTruthy());
    const opsOpt = screen.getAllByRole("option").find((o) => o.querySelector("span")?.textContent === "ops")!;
    await app.user.click(opsOpt);
    await eventually(() => expect(app.hud.getState().form).toBe("side"));
    expect(app.hud.getState().chatId).toBe(2);
    expect(Object.values(app.workspace.getState().panes)).toHaveLength(1);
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
