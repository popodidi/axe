/**
 * Main-process close-pane shortcut detection (`isClosePaneShortcut`) and child
 * `WebContentsView` interception (`BrowserViewManager`, `ComponentViewManager`):
 * `before-input-event` suppresses page/menu handling, dispatches once per press
 * (ignoring auto-repeat), tracks focused child pane IDs, and restores host
 * focus when a focused child view is destroyed.
 */
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { AxeDataHub } from "@axe-os/data-hub";
import { CANVAS_COMPONENT_SCHEMA_VERSION } from "../shared/canvas/contract";
import { BrowserViewManager, type BrowserViewLike, type BrowserWebContentsLike } from "./browser-views";
import { ComponentViewManager, type ComponentViewLike, type ComponentWebContentsLike, type MessagePortLike } from "./component-views";
import { isClosePaneShortcut, isNewTabShortcut, type BeforeInputLike } from "./close-pane-shortcut";

function makeBrowserView(focused = false) {
  const emitter = new EventEmitter();
  let destroyed = false;
  let isFocused = focused;
  const wc: BrowserWebContentsLike = {
    loadURL: vi.fn(async () => {}),
    getURL: () => "https://example.com/",
    getTitle: () => "Example",
    isLoading: () => false,
    setZoomFactor: vi.fn(),
    getZoomFactor: () => 1,
    reload: vi.fn(),
    stop: vi.fn(),
    isDestroyed: () => destroyed,
    isFocused: () => isFocused,
    close: vi.fn(() => {
      destroyed = true;
    }),
    destroy: vi.fn(() => {
      destroyed = true;
    }),
    setWindowOpenHandler: vi.fn(),
    on: (ev, fn) => emitter.on(ev, fn),
    removeAllListeners: (ev) => emitter.removeAllListeners(ev),
  };
  const view: BrowserViewLike = {
    webContents: wc,
    setBounds: vi.fn(),
    setVisible: vi.fn(),
  };
  return {
    view,
    emitter,
    setFocused(v: boolean) {
      isFocused = v;
    },
  };
}

function makeComponentView(focused = false) {
  const emitter = new EventEmitter();
  let destroyed = false;
  let isFocused = focused;
  const wc: ComponentWebContentsLike = {
    loadURL: vi.fn(async () => {}),
    postMessage: vi.fn(),
    getOSProcessId: () => 4242,
    isDestroyed: () => destroyed,
    isFocused: () => isFocused,
    close: vi.fn(() => {
      destroyed = true;
    }),
    destroy: vi.fn(() => {
      destroyed = true;
    }),
    setWindowOpenHandler: vi.fn(),
    on: (ev, fn) => emitter.on(ev, fn),
    removeAllListeners: (ev) => emitter.removeAllListeners(ev),
  };
  const view: ComponentViewLike = {
    webContents: wc,
    setBounds: vi.fn(),
    setVisible: vi.fn(),
  };
  return {
    view,
    emitter,
    setFocused(v: boolean) {
      isFocused = v;
    },
  };
}

function makePort(): MessagePortLike {
  const emitter = new EventEmitter();
  return {
    postMessage: vi.fn(),
    start: vi.fn(),
    close: vi.fn(),
    on: (ev, fn) => emitter.on(ev, fn),
    removeAllListeners: (ev) => emitter.removeAllListeners(ev),
  };
}

describe("isClosePaneShortcut", () => {
  it("matches Cmd+W on darwin and rejects Ctrl+W, Shift+Cmd+W, Alt+Cmd+W, and keyUp", () => {
    expect(isClosePaneShortcut({ type: "keyDown", key: "w", meta: true, control: false, shift: false, alt: false }, "darwin")).toBe(true);
    expect(isClosePaneShortcut({ type: "keyDown", key: "W", meta: true, control: false, shift: false, alt: false }, "darwin")).toBe(true);
    expect(isClosePaneShortcut({ type: "keyDown", key: "w", meta: false, control: true, shift: false, alt: false }, "darwin")).toBe(false);
    expect(isClosePaneShortcut({ type: "keyDown", key: "w", meta: true, control: true, shift: false, alt: false }, "darwin")).toBe(false);
    expect(isClosePaneShortcut({ type: "keyDown", key: "w", meta: true, control: false, shift: true, alt: false }, "darwin")).toBe(false);
    expect(isClosePaneShortcut({ type: "keyDown", key: "w", meta: true, control: false, shift: false, alt: true }, "darwin")).toBe(false);
    expect(isClosePaneShortcut({ type: "keyUp", key: "w", meta: true, control: false, shift: false, alt: false }, "darwin")).toBe(false);
    expect(isClosePaneShortcut({ type: "keyDown", key: "q", meta: true, control: false, shift: false, alt: false }, "darwin")).toBe(false);
  });

  it("matches Ctrl+W on linux/win32 and rejects Cmd+W and modified chords", () => {
    for (const platform of ["linux", "win32"] as const) {
      expect(isClosePaneShortcut({ type: "keyDown", key: "w", meta: false, control: true, shift: false, alt: false }, platform)).toBe(true);
      expect(isClosePaneShortcut({ type: "keyDown", key: "w", meta: true, control: false, shift: false, alt: false }, platform)).toBe(false);
      expect(isClosePaneShortcut({ type: "keyDown", key: "w", meta: false, control: true, shift: true, alt: false }, platform)).toBe(false);
      expect(isClosePaneShortcut({ type: "keyDown", key: "w", meta: false, control: true, shift: false, alt: true }, platform)).toBe(false);
    }
  });
});

describe("child WebContentsView close-pane interception", () => {
  const primaryChord =
    process.platform === "darwin"
      ? { type: "keyDown", key: "w", meta: true, control: false, shift: false, alt: false }
      : { type: "keyDown", key: "w", meta: false, control: true, shift: false, alt: false };

  it("intercepts Cmd/Ctrl-W in BrowserViewManager, ignores auto-repeat, tracks focused pane, and restores host focus on destroy", async () => {
    const fake = makeBrowserView(true);
    const onCloseActivePane = vi.fn();
    const onFocusedViewDestroyed = vi.fn();
    const mgr = new BrowserViewManager({
      getActiveProfileId: () => "p1",
      getServerUrl: () => "http://127.0.0.1:8790",
      requestTunnelAuthHandoff: async () => ({ ok: false, status: 404, error: "none" }),
      emit: vi.fn(),
      createView: () => fake.view,
      configurePartition: vi.fn(),
      onCloseActivePane,
      onFocusedViewDestroyed,
    });
    mgr.attachWindow({ addChildView: vi.fn(), removeChildView: vi.fn() });
    await mgr.mount("pane-browser", { url: "https://example.com/", bounds: { x: 0, y: 0, width: 600, height: 400 }, visible: true });

    expect(mgr.getFocusedPaneId()).toBe("pane-browser");

    // Unrelated key passes through untouched.
    const other = { preventDefault: vi.fn() };
    fake.emitter.emit("before-input-event", other, { ...primaryChord, key: "k" });
    expect(other.preventDefault).not.toHaveBeenCalled();
    expect(onCloseActivePane).not.toHaveBeenCalled();

    // Primary Cmd/Ctrl-W is prevented and dispatched once.
    const ev = { preventDefault: vi.fn() };
    fake.emitter.emit("before-input-event", ev, { ...primaryChord, isAutoRepeat: false });
    expect(ev.preventDefault).toHaveBeenCalledTimes(1);
    expect(onCloseActivePane).toHaveBeenCalledTimes(1);
    expect(onCloseActivePane).toHaveBeenCalledWith("pane-browser");

    // Auto-repeat is prevented (never leaks to window close) without double-dispatching.
    const repeat = { preventDefault: vi.fn() };
    fake.emitter.emit("before-input-event", repeat, { ...primaryChord, isAutoRepeat: true });
    expect(repeat.preventDefault).toHaveBeenCalledTimes(1);
    expect(onCloseActivePane).toHaveBeenCalledTimes(1);

    // Destroying the focused view invokes host focus restoration.
    mgr.destroy("pane-browser");
    expect(onFocusedViewDestroyed).toHaveBeenCalledTimes(1);
    expect(mgr.getFocusedPaneId()).toBeNull();
  });

  it("intercepts Cmd/Ctrl-W in ComponentViewManager, tracks focused pane, and restores host focus on destroy", async () => {
    const fake = makeComponentView(true);
    const onCloseActivePane = vi.fn();
    const onFocusedViewDestroyed = vi.fn();
    const bundle = new TextEncoder().encode("export default function mount() {}");
    const sha = createHash("sha256").update(bundle).digest("hex");
    const hub = new AxeDataHub({
      connected: true,
      transport: {
        listChats: async () => ({ ok: true, value: [] }),
        pageChats: async () => ({ ok: true, value: { chats: [], next: null } }),
        listMessages: async () => ({ ok: true, value: [] }),
        resolveRefs: async () => ({ ok: true, value: [] }),
        sendMessage: async () => ({ ok: false, status: 404, error: "none" }),
        editMessage: async () => ({ ok: false, status: 404, error: "none" }),
        pressButton: async () => ({ ok: false, status: 404, error: "none" }),
        markRead: async () => ({ ok: true, value: null }),
        openThread: async () => ({ ok: false, status: 404, error: "none" }),
        pairChat: async () => ({ ok: false, status: 404, error: "none" }),
      },
    });
    const mgr = new ComponentViewManager({
      hub,
      fetchDoc: async () => ({ ok: false, status: 404, error: "none" }),
      fetchBlobBytes: async () => ({ ok: true, value: bundle }),
      preloadPath: "/tmp/preload.cjs",
      emit: vi.fn(),
      createView: () => fake.view,
      configurePartition: vi.fn(),
      createChannel: () => ({ port1: makePort(), port2: {} }),
      onCloseActivePane,
      onFocusedViewDestroyed,
    });
    mgr.attachWindow({ addChildView: vi.fn(), removeChildView: vi.fn() });
    const res = await mgr.mount("pane-gen", {
      manifest: {
        schemaVersion: CANVAS_COMPONENT_SCHEMA_VERSION,
        id: "gen.widget",
        version: "1.0.0",
        title: "Widget",
        source: "store",
        entry: { kind: "blob", ref: `blob:${sha}` },
        sizing: { minWidth: 240, minHeight: 180, preferredRatio: 0.5 },
        requestedCapabilities: [],
        bindingsSchema: { type: "object", properties: {} },
        configSchema: { type: "object", properties: {} },
        defaults: {},
      },
      configRev: 1,
      config: {},
      bindings: {},
      theme: "dark",
      reducedMotion: false,
      focused: true,
      visible: true,
      bounds: { x: 0, y: 0, width: 600, height: 400 },
    });
    expect(res.ok).toBe(true);
    expect(mgr.getFocusedPaneId()).toBe("pane-gen");

    const ev = { preventDefault: vi.fn() };
    fake.emitter.emit("before-input-event", ev, { ...primaryChord, isAutoRepeat: false });
    expect(ev.preventDefault).toHaveBeenCalledTimes(1);
    expect(onCloseActivePane).toHaveBeenCalledTimes(1);
    expect(onCloseActivePane).toHaveBeenCalledWith("pane-gen");

    mgr.destroy("pane-gen");
    expect(onFocusedViewDestroyed).toHaveBeenCalledTimes(1);
    expect(mgr.getFocusedPaneId()).toBeNull();
    hub.dispose();
  });

  it("matches Cmd+T on darwin and Ctrl+T on linux/win32 while rejecting modified chords", () => {
    expect(isNewTabShortcut({ type: "keyDown", key: "t", meta: true, control: false, shift: false, alt: false }, "darwin")).toBe(true);
    expect(isNewTabShortcut({ type: "keyDown", key: "T", meta: true, control: false, shift: false, alt: false }, "darwin")).toBe(true);
    expect(isNewTabShortcut({ type: "keyDown", key: "t", meta: false, control: true, shift: false, alt: false }, "darwin")).toBe(false);
    expect(isNewTabShortcut({ type: "keyDown", key: "t", meta: false, control: true, shift: false, alt: false }, "linux")).toBe(true);
    expect(isNewTabShortcut({ type: "keyDown", key: "t", meta: true, control: false, shift: false, alt: false }, "linux")).toBe(false);
    expect(isNewTabShortcut({ type: "keyDown", key: "t", meta: true, control: false, shift: true, alt: false }, "darwin")).toBe(false);
    expect(isNewTabShortcut({ type: "keyDown", key: "t", meta: true, control: false, shift: false, alt: true }, "darwin")).toBe(false);
    expect(isNewTabShortcut({ type: "keyUp", key: "t", meta: true, control: false, shift: false, alt: false }, "darwin")).toBe(false);
  });

  it("intercepts Cmd/Ctrl-T in focused BrowserViewManager child views without double-handling", async () => {
    const fake = makeBrowserView(true);
    const onNewTab = vi.fn();
    const mgr = new BrowserViewManager({
      getActiveProfileId: () => "prof-1",
      getServerUrl: () => "http://127.0.0.1:8790",
      requestTunnelAuthHandoff: vi.fn(),
      emit: vi.fn(),
      onNewTab,
      createView: () => fake.view,
      configurePartition: vi.fn(),
    });
    mgr.attachWindow({ addChildView: vi.fn(), removeChildView: vi.fn() });
    await mgr.mount("pane-browser", {
      url: "https://example.com",
      bounds: { x: 0, y: 0, width: 600, height: 400 },
      visible: true,
    });

    const tChord: BeforeInputLike =
      process.platform === "darwin"
        ? { type: "keyDown", key: "t", meta: true, control: false, shift: false, alt: false }
        : { type: "keyDown", key: "t", meta: false, control: true, shift: false, alt: false };
    const ev = { preventDefault: vi.fn() };
    fake.emitter.emit("before-input-event", ev, { ...tChord, isAutoRepeat: false });
    expect(ev.preventDefault).toHaveBeenCalledTimes(1);
    expect(onNewTab).toHaveBeenCalledTimes(1);

    // Auto-repeat is prevented but does not dispatch duplicate new tabs.
    fake.emitter.emit("before-input-event", ev, { ...tChord, isAutoRepeat: true });
    expect(onNewTab).toHaveBeenCalledTimes(1);
  });
});
