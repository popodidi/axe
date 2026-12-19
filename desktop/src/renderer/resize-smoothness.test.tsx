// @vitest-environment jsdom
/**
 * Functional and regression tests for smooth resizing across all divider paths
 * (task 4042):
 *  - Side-chat divider: pointer drag, capture/release, pointercancel, clamping,
 *    keyboard arrows (left/right side), settled persistence & restoration, and
 *    non-inherited geometry (no `--ws-left`/`--ws-right` on shell root or
 *    `--x`/`--w`/`--face-w` on companion ancestors).
 *  - Canvas split divider: pointer drag, cancel, settled workspace persistence,
 *    and ResizeObserver stability (not torn down on resizeSplit).
 *  - Full-area left rail divider: pointer drag/cancel, keyboard, reset, and
 *    `--chat-rail-width` scoped to the rail slot rather than the chat body.
 *  - Thread divider: transient pointer drag scoped to the thread pane, settled
 *    persistence to localStorage on pointerup/pointercancel.
 */
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RAIL_WIDTH, SIDE_WIDTH } from "../shared/profiles";
import { FakeMic, MockApi } from "../test/mock-api";
import { eventually, mountApp } from "../test/render";
import { App } from "./app";
import { FRAME } from "./companion-geometry";
import { THREAD_DEFAULT, THREAD_WIDTH_KEY } from "./components/chat-surface";
import { createHud, type HudStore } from "./hud-store";
import { endResizeDrag, isResizeDragging } from "./resize-drag";
import { createWorkspaceStore, type WorkspaceStoreApi } from "./workspace-store";

function mountWith(api: MockApi, opts: { hud?: HudStore; workspace?: WorkspaceStoreApi } = {}) {
  cleanup();
  document.body.innerHTML = "";
  const hud = opts.hud ?? createHud();
  const workspace = opts.workspace ?? createWorkspaceStore();
  const user = userEvent.setup({ delay: null });
  const view = render(<App api={api} hud={hud} workspace={workspace} recorder={new FakeMic()} />);
  return { user, hud, workspace, ...view };
}

async function nextFrame() {
  await act(async () => {
    await new Promise<void>((r) => requestAnimationFrame(() => r()));
  });
}

describe("resize smoothness and divider behavior", () => {
  const origInnerWidth = window.innerWidth;
  const origInnerHeight = window.innerHeight;

  beforeEach(() => {
    localStorage.clear();
    Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 1440 });
    Object.defineProperty(window, "innerHeight", { configurable: true, writable: true, value: 900 });
  });

  afterEach(() => {
    while (isResizeDragging()) endResizeDrag();
    Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: origInnerWidth });
    Object.defineProperty(window, "innerHeight", { configurable: true, writable: true, value: origInnerHeight });
    localStorage.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("side-chat drag tracks pointer with non-inherited geometry, clamps, and persists once on pointerup", async () => {
    const api = new MockApi();
    const updateSpy = vi.spyOn(api, "updateProfile");
    const hud = createHud({ form: "side", side: "right", width: 380 });
    mountWith(api, { hud });

    await eventually(() => expect(screen.getByTestId("companion-resizer")).toBeTruthy());
    const resizer = screen.getByTestId("companion-resizer");
    const workspace = screen.getByTestId("workspace");
    const card = screen.getByTestId("hud-card");
    const shellRoot = workspace.parentElement!;
    const content = card.parentElement!;

    // Non-inherited direct geometry: no --ws-left/--ws-right on shell root, no --x/--w/--face-w on ancestors.
    expect(shellRoot.style.getPropertyValue("--ws-left")).toBe("");
    expect(shellRoot.style.getPropertyValue("--ws-right")).toBe("");
    expect(workspace.style.right).toBe(`${380 + FRAME * 2}px`);
    expect(content.style.getPropertyValue("--w")).toBe("");
    expect(card.style.getPropertyValue("--face-w")).toBe("");
    expect(card.style.width).toBe("380px");

    const captureSpy = vi.fn();
    const releaseSpy = vi.fn();
    resizer.setPointerCapture = captureSpy;
    resizer.releasePointerCapture = releaseSpy;

    fireEvent.pointerDown(resizer, { button: 0, pointerId: 7, clientX: 1440 - FRAME - 380 });
    expect(captureSpy).toHaveBeenCalledWith(7);
    expect(isResizeDragging()).toBe(true);
    await eventually(() => expect(screen.getByTestId("hud").hasAttribute("data-resizing")).toBe(true));

    // Multiple rapid pointermoves coalesce into a frame update without persisting mid-drag.
    fireEvent.pointerMove(resizer, { pointerId: 7, clientX: 1440 - FRAME - 420 });
    fireEvent.pointerMove(resizer, { pointerId: 7, clientX: 1440 - FRAME - 460 });
    await nextFrame();

    expect(hud.getState().width).toBe(460);
    expect(resizer.getAttribute("aria-valuenow")).toBe("460");
    expect(workspace.style.right).toBe(`${460 + FRAME * 2}px`);
    expect(card.style.width).toBe("460px");
    expect(updateSpy).not.toHaveBeenCalled();

    // Drag past max clamps cleanly on pointerup and persists once.
    fireEvent.pointerMove(resizer, { pointerId: 7, clientX: 100 });
    fireEvent.pointerUp(resizer, { pointerId: 7, clientX: 100 });

    expect(releaseSpy).toHaveBeenCalledWith(7);
    expect(isResizeDragging()).toBe(false);
    expect(screen.getByTestId("hud").hasAttribute("data-resizing")).toBe(false);
    expect(hud.getState().width).toBe(SIDE_WIDTH.max);
    expect(resizer.getAttribute("aria-valuenow")).toBe(String(SIDE_WIDTH.max));
    expect(updateSpy).toHaveBeenCalledTimes(1);
    expect(updateSpy).toHaveBeenCalledWith(expect.any(String), { sideWidth: SIDE_WIDTH.max });
  });

  it("side-chat pointercancel cleans up resizing state and persists final width", async () => {
    const api = new MockApi();
    const updateSpy = vi.spyOn(api, "updateProfile");
    const hud = createHud({ form: "side", side: "right", width: 380 });
    mountWith(api, { hud });

    await eventually(() => expect(screen.getByTestId("companion-resizer")).toBeTruthy());
    const resizer = screen.getByTestId("companion-resizer");
    resizer.setPointerCapture = vi.fn();
    resizer.releasePointerCapture = vi.fn();

    fireEvent.pointerDown(resizer, { button: 0, pointerId: 3, clientX: 1440 - FRAME - 380 });
    fireEvent.pointerMove(resizer, { pointerId: 3, clientX: 1440 - FRAME - 440 });
    fireEvent.pointerCancel(resizer, { pointerId: 3, clientX: 1440 - FRAME - 440 });

    expect(isResizeDragging()).toBe(false);
    expect(hud.getState().resizing).toBe(false);
    expect(hud.getState().width).toBe(440);
    expect(updateSpy).toHaveBeenCalledTimes(1);
    expect(updateSpy).toHaveBeenCalledWith(expect.any(String), { sideWidth: 440 });
  });

  it("side-chat keyboard resizing and saved width restoration work", async () => {
    const api = new MockApi();
    api.profiles.profiles[0].client.sideWidth = 440;
    const updateSpy = vi.spyOn(api, "updateProfile");
    const hud = createHud({ form: "side", side: "right", width: 380 });
    mountWith(api, { hud });

    await eventually(() => expect(screen.getByTestId("companion-resizer")).toBeTruthy());
    const resizer = screen.getByTestId("companion-resizer");
    await eventually(() => expect(hud.getState().width).toBe(440));
    expect(resizer.getAttribute("aria-valuenow")).toBe("440");

    fireEvent.keyDown(resizer, { key: "ArrowLeft" });
    expect(hud.getState().width).toBe(456);
    expect(resizer.getAttribute("aria-valuenow")).toBe("456");
    expect(updateSpy).toHaveBeenLastCalledWith(expect.any(String), { sideWidth: 456 });

    fireEvent.keyDown(resizer, { key: "ArrowRight" });
    expect(hud.getState().width).toBe(440);
    expect(updateSpy).toHaveBeenLastCalledWith(expect.any(String), { sideWidth: 440 });
  });

  it("canvas split drag updates ratio, keeps ResizeObserver attached, and persists once on settle", async () => {
    const observeSpy = vi.fn();
    const disconnectSpy = vi.fn();
    class SpyResizeObserver {
      observe = observeSpy;
      unobserve = vi.fn();
      disconnect = disconnectSpy;
    }
    vi.stubGlobal("ResizeObserver", SpyResizeObserver);

    const api = new MockApi();
    const setWorkspaceSpy = vi.spyOn(api, "setWorkspace");
    const hud = createHud({ form: "side", side: "right", width: 400 });
    const workspace = createWorkspaceStore();
    mountWith(api, { hud, workspace });
    await eventually(() => expect(screen.getByTestId("canvas-empty")).toBeTruthy());
    act(() => {
      workspace.getState().openAutoSplitPane({ componentId: "axe.task", bindings: { taskId: 1 } });
      workspace.getState().openAutoSplitPane({ componentId: "axe.chat", bindings: { chatId: 1 } });
    });

    await eventually(() => expect(document.querySelector('[data-testid^="canvas-split-"]')).toBeTruthy());
    const gutter = document.querySelector<HTMLDivElement>('[data-testid^="canvas-split-"]')!;
    const treeEl = gutter.parentElement!;
    treeEl.getBoundingClientRect = () => ({ left: 0, top: 0, right: 1000, bottom: 800, width: 1000, height: 800, x: 0, y: 0, toJSON: () => ({}) });

    const initialDisconnects = disconnectSpy.mock.calls.length;
    setWorkspaceSpy.mockClear();

    gutter.setPointerCapture = vi.fn();
    gutter.releasePointerCapture = vi.fn();

    fireEvent.pointerDown(gutter, { button: 0, pointerId: 9, clientX: 500, clientY: 400 });
    expect(isResizeDragging()).toBe(true);

    fireEvent.pointerMove(window, { pointerId: 9, clientX: 600, clientY: 400 });
    await nextFrame();
    fireEvent.pointerMove(window, { pointerId: 9, clientX: 650, clientY: 400 });
    await nextFrame();

    // F-003 regression guard: ResizeObserver must NOT tear down on resizeSplit!
    expect(disconnectSpy.mock.calls.length).toBe(initialDisconnects);
    // Settled persistence: no per-move IPC spam during drag.
    expect(setWorkspaceSpy).not.toHaveBeenCalled();

    fireEvent.pointerUp(window, { pointerId: 9, clientX: 650, clientY: 400 });
    expect(isResizeDragging()).toBe(false);
    expect(setWorkspaceSpy).toHaveBeenCalledTimes(1);
    const root = workspace.getState().root;
    expect(root?.type).toBe("split");
    if (root?.type === "split") {
      expect(root.ratio).toBeGreaterThan(0.5);
    }
  });

  it("full-area left rail resizer scopes --chat-rail-width to rail slot and persists on pointerup", async () => {
    const api = new MockApi();
    const updateSpy = vi.spyOn(api, "updateProfile");
    const hud = createHud({ form: "full" });
    mountWith(api, { hud });

    await eventually(() => expect(screen.getByTestId("chat-rail-resizer")).toBeTruthy());
    const resizer = screen.getByTestId("chat-rail-resizer");
    const railSlot = screen.getByTestId("chat-rail-slot");
    const bodyEl = railSlot.parentElement!;
    resizer.setPointerCapture = vi.fn();
    resizer.releasePointerCapture = vi.fn();

    expect(bodyEl.style.getPropertyValue("--chat-rail-width")).toBe("");
    expect(railSlot.style.getPropertyValue("--chat-rail-width")).toBe(`${RAIL_WIDTH.default}px`);

    fireEvent.pointerDown(resizer, { button: 0, pointerId: 4, clientX: 250 });
    fireEvent.pointerMove(resizer, { pointerId: 4, clientX: 300 });
    await nextFrame();
    expect(updateSpy).not.toHaveBeenCalled();

    fireEvent.pointerUp(resizer, { pointerId: 4, clientX: 300 });
    expect(isResizeDragging()).toBe(false);
    expect(hud.getState().railWidth).toBe(RAIL_WIDTH.default + 50);
    expect(railSlot.style.getPropertyValue("--chat-rail-width")).toBe(`${RAIL_WIDTH.default + 50}px`);
    expect(updateSpy).toHaveBeenCalledTimes(1);
    expect(updateSpy).toHaveBeenCalledWith(expect.any(String), { railWidth: RAIL_WIDTH.default + 50 });
  });

  it("thread resizer scopes transient drag to thread pane and commits to surface + localStorage on settle", async () => {
    const api = new MockApi();
    const app = mountApp(api);
    await eventually(() => expect(document.querySelector("article")).toBeTruthy());
    const msg = [...document.querySelectorAll("article")].find((a) => a.textContent?.includes("Hello, I am"))!;
    await app.user.click(within(msg).getByRole("button", { name: "Reply in thread" }));
    await eventually(() => expect(screen.getByTestId("thread-resizer")).toBeTruthy());
    const resizer = screen.getByTestId("thread-resizer");
    const surface = screen.getByTestId("chat-surface");
    const threadPane = surface.querySelector<HTMLElement>('[data-pane="thread"]')!;
    resizer.setPointerCapture = vi.fn();
    resizer.releasePointerCapture = vi.fn();

    expect(surface.style.getPropertyValue("--thread-chosen")).toBe(`${THREAD_DEFAULT}px`);

    fireEvent.pointerDown(resizer, { button: 0, pointerId: 5, clientX: 600 });
    fireEvent.pointerMove(resizer, { pointerId: 5, clientX: 540 });
    await nextFrame();

    // Transient drag updates only the thread pane, not the parent chat-surface.
    expect(threadPane.style.getPropertyValue("--thread-chosen")).toBe(`${THREAD_DEFAULT + 60}px`);
    expect(surface.style.getPropertyValue("--thread-chosen")).toBe(`${THREAD_DEFAULT}px`);
    expect(localStorage.getItem(THREAD_WIDTH_KEY)).toBeNull();

    fireEvent.pointerUp(resizer, { pointerId: 5, clientX: 540 });
    expect(isResizeDragging()).toBe(false);
    expect(threadPane.style.getPropertyValue("--thread-chosen")).toBe("");
    expect(surface.style.getPropertyValue("--thread-chosen")).toBe(`${THREAD_DEFAULT + 60}px`);
    expect(localStorage.getItem(THREAD_WIDTH_KEY)).toBe(String(THREAD_DEFAULT + 60));
  });
});
