/**
 * Unit tests for `WidgetViewManager` (Phase 3 — Tier-2 generated widget
 * sandbox, immutable-entry SHA-256 verification, forged-bundled rejection,
 * host-authorized `MessagePort` Shared Data Hub bridge, hidden-pane pause,
 * crash recovery, and cleanup).
 */
import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { AxeDataHub, type AxeTransport } from "@axe-os/data-hub";
import { CANVAS_WIDGET_SCHEMA_VERSION, type WidgetManifest } from "../shared/canvas/contract";
import { CANVAS_NATIVE_VIEW_RADIUS } from "../shared/browser";
import { WIDGET_SANDBOX_CSP, type WidgetEvent, type HostToSandboxMessage, type SandboxToHostMessage } from "../shared/widget-sandbox";
import {
  LINK_PRESS_MS,
  WidgetViewManager,
  sandboxAsset,
  type WidgetContentHostLike,
  type WidgetViewLike,
  type MessagePortLike,
} from "./widget-views";

function sha256Hex(text: string): string {
  return createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
}

class FakePort implements MessagePortLike {
  sent: HostToSandboxMessage[] = [];
  closed = false;
  started = false;
  private listeners: ((ev: { data: unknown }) => void)[] = [];

  postMessage(message: unknown): void {
    this.sent.push(message as HostToSandboxMessage);
  }
  start(): void {
    this.started = true;
  }
  close(): void {
    this.closed = true;
  }
  on(_event: "message", listener: (ev: { data: unknown }) => void): void {
    this.listeners.push(listener);
  }
  removeAllListeners(): void {
    this.listeners = [];
  }
  emitFromSandbox(msg: SandboxToHostMessage): void {
    for (const l of [...this.listeners]) l({ data: msg });
  }
}

class FakeView implements WidgetViewLike {
  bounds = { x: 0, y: 0, width: 0, height: 0 };
  visible = false;
  borderRadius: number | null = null;
  destroyed = false;
  loadedUrls: string[] = [];
  private listeners = new Map<string, ((...args: unknown[]) => void)[]>();
  windowOpenHandler: ((details: { url: string; disposition?: string }) => { action: "deny" }) | null = null;

  webContents = {
    loadURL: async (url: string) => {
      this.loadedUrls.push(url);
    },
    postMessage: vi.fn(),
    getOSProcessId: () => 4242,
    isDestroyed: () => this.destroyed,
    close: () => {
      this.destroyed = true;
    },
    destroy: () => {
      this.destroyed = true;
    },
    setWindowOpenHandler: (h: (details: { url: string; disposition?: string }) => { action: "deny" }) => {
      this.windowOpenHandler = h;
    },
    on: (event: string, listener: (...args: unknown[]) => void) => {
      const list = this.listeners.get(event) ?? [];
      list.push(listener);
      this.listeners.set(event, list);
    },
    removeAllListeners: () => {
      this.listeners.clear();
    },
  };

  emit(event: string, ...args: unknown[]): void {
    for (const l of this.listeners.get(event) ?? []) l(...args);
  }

  setBounds(bounds: { x: number; y: number; width: number; height: number }): void {
    this.bounds = bounds;
  }
  setVisible(visible: boolean): void {
    this.visible = visible;
  }
  setBorderRadius(radius: number): void {
    this.borderRadius = radius;
  }
  emitEvent(event: string, ...args: unknown[]): void {
    for (const l of this.listeners.get(event) ?? []) l(...args);
  }
}

function makeHub() {
  const transport: AxeTransport = {
    listChats: async () => ({ ok: true, value: [] }),
    pageChats: async () => ({ ok: true, value: { chats: [], next: null } }),
    listMessages: async () => ({ ok: true, value: [] }),
    resolveRefs: async () => ({ ok: true, value: [] }),
    sendMessage: async () => ({ ok: false, status: 500, error: "unused" }),
    editMessage: async () => ({ ok: false, status: 500, error: "unused" }),
    pressButton: async () => ({ ok: false, status: 500, error: "unused" }),
    openThread: async () => ({ ok: false, status: 500, error: "unused" }),
    pairChat: async () => ({ ok: false, status: 500, error: "unused" }),
    markRead: async () => ({ ok: true, value: null }),
    getStats: async () => ({ ok: true, value: { total_usd: 12.34, by_model: [{ model: "neon", usd: 12.34 }] } }),
    getDoc: async (path) => ({
      ok: true,
      value: {
        path,
        kind: "doc",
        version: "v1",
        content: JSON.stringify({ source: "ext", status: "ok", data: { value: 99 } }),
        updated_at: "2026-12-18T00:00:00Z",
        author: "bot:cos",
      },
    }),
  };
  return new AxeDataHub({ transport, connected: true });
}

function makeManifest(bundleCode: string, overrides: Partial<WidgetManifest> = {}): WidgetManifest {
  return {
    schemaVersion: CANVAS_WIDGET_SCHEMA_VERSION,
    id: "ops-pulse",
    version: "2.0.0",
    source: "store",
    title: "Ops Pulse",
    entry: { kind: "blob", ref: `blob:${sha256Hex(bundleCode)}` },
    sizing: { minWidth: 320, minHeight: 220, preferredRatio: 0.5 },
    requestedCapabilities: [
      { view: "stats.cost", access: "read" },
      { view: "doc.detail", access: "read" },
      // Maliciously requested private view — must NEVER be authorized by host.
      { view: "form.detail", access: "read" },
      { view: "chat.messages", access: "read" },
    ],
    bindingsSchema: { type: "object", additionalProperties: false, properties: {} },
    configSchema: { type: "object", additionalProperties: false, properties: { since: { type: "string", enum: ["24h", "7d", "30d"] } } },
    defaults: { since: "7d" },
    ...overrides,
  };
}

describe("WidgetViewManager", () => {
  it("rejects forged bundled identities and tampered blob hashes", async () => {
    const hub = makeHub();
    const docs = new Map<string, string>();
    const blobs = new Map<string, Uint8Array>();

    const mgr = new WidgetViewManager({
      hub,
      fetchDoc: async (p) => (docs.has(p) ? { ok: true, value: { content: docs.get(p)! } } : { ok: false, status: 404, error: "not found" }),
      fetchBlobBytes: async (sha) => (blobs.has(sha) ? { ok: true, value: blobs.get(sha)! } : { ok: false, status: 404, error: "missing" }),
      preloadPath: "/fake/widget-sandbox.cjs",
      emit: () => {},
    });

    // Forged bundled id in store doc -> 403
    docs.set(
      "canvas/widgets/forged.json",
      JSON.stringify(makeManifest("export default () => {}", { id: "axe.doc" })),
    );
    const forgedId = await mgr.loadStoreManifest("doc:canvas/widgets/forged.json");
    expect(forgedId.ok).toBe(false);
    if (!forgedId.ok) expect(forgedId.status).toBe(403);

    // Forged bundled source in store doc -> 403
    docs.set(
      "canvas/widgets/forged-src.json",
      JSON.stringify({
        ...makeManifest("export default () => {}"),
        id: "axe.doc",
        source: "bundled",
        entry: { kind: "bundled", preset: "axe.doc" },
      }),
    );
    const forgedSrc = await mgr.loadStoreManifest("doc:canvas/widgets/forged-src.json");
    expect(forgedSrc.ok).toBe(false);
    if (!forgedSrc.ok) expect(forgedSrc.status).toBe(403);

    // Tampered blob bytes -> 409 integrity mismatch
    const goodCode = "export default () => {}";
    const expectedSha = sha256Hex(goodCode);
    blobs.set(expectedSha, Buffer.from("export default () => { evil(); }", "utf8"));
    const tampered = await mgr.loadImmutableBundle(`blob:${expectedSha}`);
    expect(tampered.ok).toBe(false);
    if (!tampered.ok) {
      expect(tampered.status).toBe(409);
      expect(tampered.error).toMatch(/integrity mismatch/i);
    }
    hub.dispose();
  });

  it("forwards Cmd/Ctrl+1..9 from a focused generated widget view", async () => {
    const hub = makeHub();
    const code = "export default function mount(root, host) { host.setReadiness('ready'); }";
    const sha = sha256Hex(code);
    let view!: FakeView;
    const received: number[] = [];
    const mgr = new WidgetViewManager({
      hub,
      fetchDoc: async () => ({ ok: false, status: 404, error: "unused" }),
      fetchBlobBytes: async (s) => (s === sha ? { ok: true, value: Buffer.from(code, "utf8") } : { ok: false, status: 404, error: "missing" }),
      preloadPath: "/fake/widget-sandbox.cjs",
      emit: () => {},
      onSelectTab: (tab) => received.push(tab),
      createView: () => {
        view = new FakeView();
        return view;
      },
      configurePartition: () => {},
      createChannel: () => ({ port1: new FakePort(), port2: {} }),
    });
    mgr.attachWindow({ addChildView: () => {}, removeChildView: () => {} });
    const mounted = await mgr.mount("pane_1", {
      manifest: makeManifest(code),
      configRev: 1,
      config: { since: "7d" },
      bindings: {},
      theme: "dark",
      reducedMotion: false,
      focused: true,
      visible: true,
      bounds: { x: 0, y: 0, width: 400, height: 300 },
    });
    expect(mounted.ok).toBe(true);
    const mod = process.platform === "darwin" ? { meta: true, control: false } : { meta: false, control: true };
    const p = vi.fn();
    view.emit("before-input-event", { preventDefault: p }, { type: "keyDown", key: "3", code: "Digit3", ...mod, shift: false, alt: false });
    view.emit("before-input-event", { preventDefault: p }, { type: "keyDown", key: "9", code: "Digit9", ...mod, shift: false, alt: false });
    expect(p).toHaveBeenCalledTimes(2);
    const plain = vi.fn();
    view.emit("before-input-event", { preventDefault: plain }, { type: "keyDown", key: "3", code: "Digit3", meta: false, control: false, shift: false, alt: false });
    expect(plain).not.toHaveBeenCalled();
    expect(received).toEqual([3, 9]);
    hub.dispose();
  });

  it("passes the modifiers held with openResource on, and nothing else the sandbox sends", async () => {
    const hub = makeHub();
    const code = "export default function mount(root, host) { host.setReadiness('ready'); }";
    const sha = sha256Hex(code);
    const port = new FakePort();
    const view = new FakeView();
    const events: WidgetEvent[] = [];
    const mgr = new WidgetViewManager({
      hub,
      fetchDoc: async () => ({ ok: false, status: 404, error: "unused" }),
      fetchBlobBytes: async (s) => (s === sha ? { ok: true, value: Buffer.from(code, "utf8") } : { ok: false, status: 404, error: "missing" }),
      preloadPath: "/fake/widget-sandbox.cjs",
      emit: (e) => events.push(e),
      createView: () => view,
      configurePartition: () => {},
      createChannel: () => ({ port1: port, port2: {} }),
    });
    mgr.attachWindow({ addChildView: () => {}, removeChildView: () => {} });
    await mgr.mount("pane_1", {
      manifest: makeManifest(code),
      configRev: 1,
      config: { since: "7d" },
      bindings: {},
      theme: "dark",
      reducedMotion: false,
      focused: true,
      visible: true,
      bounds: { x: 0, y: 0, width: 400, height: 300 },
    });
    const ref = { kind: "task" as const, resource: { taskId: 412 } };
    for (const modifiers of [undefined, { metaKey: true, shiftKey: false }, { metaKey: "yes", pane: true } as never]) {
      view.emit("input-event", {}, { type: "mouseDown", button: "left" });
      port.emitFromSandbox({ type: "open_resource", ref, ...(modifiers ? { modifiers } : {}) });
    }
    expect(events.filter((e) => e.type === "open_resource")).toEqual([
      { type: "open_resource", paneId: "pane_1", ref },
      { type: "open_resource", paneId: "pane_1", ref, modifiers: { metaKey: true } },
      { type: "open_resource", paneId: "pane_1", ref, modifiers: {} },
    ]);
    hub.dispose();
  });

  it("opens a link only right after a click or key press Main saw in that view, one per press", async () => {
    const hub = makeHub();
    const code = "export default function mount(root, host) { host.setReadiness('ready'); }";
    const views: FakeView[] = [];
    const ports: FakePort[] = [];
    const events: WidgetEvent[] = [];
    let now = 1_000_000;
    const mgr = new WidgetViewManager({
      hub,
      fetchDoc: async () => ({ ok: false, status: 404, error: "unused" }),
      fetchBlobBytes: async () => ({ ok: true, value: Buffer.from(code, "utf8") }),
      preloadPath: "/fake/widget-sandbox.cjs",
      emit: (e) => events.push(e),
      createView: () => (views.push(new FakeView()), views.at(-1)!),
      configurePartition: () => {},
      createChannel: () => (ports.push(new FakePort()), { port1: ports.at(-1)!, port2: {} }),
      now: () => now,
    });
    mgr.attachWindow({ addChildView: () => {}, removeChildView: () => {} });
    for (const paneId of ["pane_1", "pane_2"]) {
      await mgr.mount(paneId, {
        manifest: makeManifest(code),
        configRev: 1,
        config: { since: "7d" },
        bindings: {},
        theme: "dark",
        reducedMotion: false,
        focused: true,
        visible: true,
        bounds: { x: 0, y: 0, width: 400, height: 300 },
      });
    }
    const [view, other] = views;
    const ref = { kind: "browser" as const, resource: { url: "https://example.com/" } };
    /** How many of `n` tries opened. */
    const opens = (n = 1) => {
      const before = events.filter((e) => e.type === "open_resource").length;
      for (let i = 0; i < n; i++) ports[0]!.emitFromSandbox({ type: "open_resource", ref, modifiers: { metaKey: true } });
      return events.filter((e) => e.type === "open_resource").length - before;
    };
    const mouse = (v: FakeView, type: string, button = "left") => v.emit("input-event", {}, { type, button });
    const key = (type: string, k: string, more = {}) =>
      view!.emit("before-input-event", { preventDefault: () => {} }, { type, key: k, meta: false, control: false, shift: false, alt: false, ...more });

    // Nothing pressed, whatever the sandbox says.
    expect(opens()).toBe(0);
    expect(mgr.inspect().views[0]!.blockedEvents.map((e) => e.kind)).toEqual(["link"]);
    // Not a press: moving, scrolling, the other button, another widget, a lone modifier, a held key, an app shortcut.
    mouse(view!, "mouseMove");
    mouse(view!, "mouseWheel");
    mouse(view!, "mouseUp");
    mouse(view!, "mouseDown", "right");
    mouse(other!, "mouseDown");
    key("keyDown", "Meta", { meta: true });
    key("keyDown", "Escape");
    key("keyUp", "Enter");
    key("keyDown", "Enter", { isAutoRepeat: true });
    key("keyDown", "k", { code: "KeyK", ...(process.platform === "darwin" ? { meta: true } : { control: true }) });
    expect(opens()).toBe(0);
    // A click opens one link; its release does not give a second.
    mouse(view!, "mouseDown");
    expect(opens(3)).toBe(1);
    mouse(view!, "mouseUp");
    expect(opens()).toBe(0);
    // A long click counts from its release.
    mouse(view!, "mouseDown");
    now += LINK_PRESS_MS * 3;
    mouse(view!, "mouseUp");
    now += LINK_PRESS_MS;
    expect(opens()).toBe(1);
    // A key press too, and only for a moment.
    key("keyDown", "Enter");
    expect(opens()).toBe(1);
    key("keyDown", "Enter");
    key("keyUp", "Enter");
    now += LINK_PRESS_MS + 1;
    expect(opens()).toBe(0);
    hub.dispose();
  });

  it("isolates each window’s reconciliation, suspension and teardown", async () => {
    const hub = makeHub();
    const code = "export default function mount(root, host) { host.setReadiness('ready'); }";
    async function mount(paneId: string) {
      const attached = new Set<unknown>();
      const manager = new WidgetViewManager({
        hub,
        fetchDoc: async () => ({ ok: false, status: 404, error: "unused" }),
        fetchBlobBytes: async () => ({ ok: true, value: Buffer.from(code) }),
        preloadPath: "/fake/widget-sandbox.cjs",
        emit: () => {},
        createView: () => new FakeView(),
        configurePartition: () => {},
        createChannel: () => ({ port1: new FakePort(), port2: {} }),
      });
      manager.attachWindow({ addChildView: (v) => void attached.add(v), removeChildView: (v) => void attached.delete(v) });
      const result = await manager.mount(paneId, {
        manifest: makeManifest(code), configRev: 1, config: {}, bindings: {},
        theme: "dark", reducedMotion: false, focused: true, visible: true,
        bounds: { x: 0, y: 0, width: 400, height: 300 },
      });
      expect(result.ok).toBe(true);
      expect(attached.size).toBe(1);
      return { manager, attached };
    }

    const main = await mount("pane_1");
    const other = await mount("window_1");
    main.manager.hideInactivePanes(new Set());
    main.manager.setWindowHidden(true);
    main.manager.reconcilePanes(new Set());
    main.manager.destroyAll();
    expect(other.attached.size).toBe(1);
    other.manager.destroyAll();
    expect(other.attached.size).toBe(0);
    hub.dispose();
  });

  it("shows a Preview Modal (overlay) view over modal occlusion, hides canvas views under it, and maps Esc to escape", async () => {
    const hub = makeHub();
    const code = "export default function mount(root, host) { host.setReadiness('ready'); }";
    const sha = sha256Hex(code);
    const views = new Map<string, FakeView>();
    let creating = "";
    const events: WidgetEvent[] = [];
    const mgr = new WidgetViewManager({
      hub,
      fetchDoc: async () => ({ ok: false, status: 404, error: "unused" }),
      fetchBlobBytes: async (s) => (s === sha ? { ok: true, value: Buffer.from(code, "utf8") } : { ok: false, status: 404, error: "missing" }),
      preloadPath: "/fake/widget-sandbox.cjs",
      emit: (e) => events.push(e),
      onCloseActivePane: () => events.push({ type: "focus", paneId: "closed-pane" }),
      createView: () => {
        const v = new FakeView();
        views.set(creating, v);
        return v;
      },
      configurePartition: () => {},
      createChannel: () => ({ port1: new FakePort(), port2: {} }),
    });
    const attached = new Set<unknown>();
    mgr.attachWindow({ addChildView: (v: unknown) => void attached.add(v), removeChildView: (v: unknown) => void attached.delete(v) });
    const mount = (paneId: string, overlay: boolean) => {
      creating = paneId;
      return mgr.mount(paneId, {
        manifest: makeManifest(code),
        configRev: 1,
        config: { since: "7d" },
        bindings: {},
        theme: "dark",
        reducedMotion: false,
        focused: true,
        visible: true,
        bounds: { x: 0, y: 0, width: 400, height: 300 },
        ...(overlay ? { overlay: true } : {}),
      });
    };
    expect((await mount("pane_1", false)).ok).toBe(true);
    expect(attached.has(views.get("pane_1"))).toBe(true);

    // The modal opens: the canvas view is occluded, the preview's view shows above.
    mgr.setOccluded(true);
    expect((await mount("preview_widget_1", true)).ok).toBe(true);
    expect(attached.has(views.get("pane_1"))).toBe(false);
    expect(attached.has(views.get("preview_widget_1"))).toBe(true);
    // Workspace reconcile and inactive-tab hiding never touch it.
    mgr.reconcilePanes(new Set(["pane_1"]));
    mgr.hideInactivePanes(new Set(["pane_1"]));
    expect(attached.has(views.get("preview_widget_1"))).toBe(true);

    // Esc and ⌘W inside it close the modal, not a canvas pane.
    const mod = process.platform === "darwin" ? { meta: true, control: false } : { meta: false, control: true };
    const p = vi.fn();
    const overlayView = views.get("preview_widget_1")!;
    overlayView.emit("before-input-event", { preventDefault: p }, { type: "keyDown", key: "Escape", meta: false, control: false, shift: false, alt: false });
    overlayView.emit("before-input-event", { preventDefault: p }, { type: "keyDown", key: "w", code: "KeyW", ...mod, shift: false, alt: false });
    expect(p).toHaveBeenCalledTimes(2);
    expect(events.filter((e) => e.type === "escape")).toEqual([
      { type: "escape", paneId: "preview_widget_1" },
      { type: "escape", paneId: "preview_widget_1" },
    ]);
    expect(events.some((e) => e.type === "focus" && e.paneId === "closed-pane")).toBe(false);

    // The modal closes: its view goes, the canvas view comes back.
    mgr.destroy("preview_widget_1");
    mgr.setOccluded(false);
    expect(attached.has(views.get("pane_1"))).toBe(true);
    hub.dispose();
  });

  it("forwards app chords (Cmd/Ctrl+K, pane focus) from a focused generated widget view and leaves Cmd/Ctrl+L to it (task 4282)", async () => {
    const hub = makeHub();
    const code = "export default function mount(root, host) { host.setReadiness('ready'); }";
    const sha = sha256Hex(code);
    let view!: FakeView;
    const received: string[] = [];
    const mgr = new WidgetViewManager({
      hub,
      fetchDoc: async () => ({ ok: false, status: 404, error: "unused" }),
      fetchBlobBytes: async (s) => (s === sha ? { ok: true, value: Buffer.from(code, "utf8") } : { ok: false, status: 404, error: "missing" }),
      preloadPath: "/fake/widget-sandbox.cjs",
      emit: () => {},
      onAppKey: (input) => received.push(`${input.alt ? "alt+" : ""}${input.key}`),
      createView: () => {
        view = new FakeView();
        return view;
      },
      configurePartition: () => {},
      createChannel: () => ({ port1: new FakePort(), port2: {} }),
    });
    mgr.attachWindow({ addChildView: () => {}, removeChildView: () => {} });
    const mounted = await mgr.mount("pane_1", {
      manifest: makeManifest(code),
      configRev: 1,
      config: { since: "7d" },
      bindings: {},
      theme: "dark",
      reducedMotion: false,
      focused: true,
      visible: true,
      bounds: { x: 0, y: 0, width: 400, height: 300 },
    });
    expect(mounted.ok).toBe(true);
    const mod = process.platform === "darwin" ? { meta: true, control: false } : { meta: false, control: true };
    const claimed = vi.fn();
    view.emit("before-input-event", { preventDefault: claimed }, { type: "keyDown", key: "k", code: "KeyK", ...mod, shift: false, alt: false });
    view.emit("before-input-event", { preventDefault: claimed }, { type: "keyDown", key: "ArrowLeft", code: "ArrowLeft", ...mod, shift: false, alt: true });
    expect(claimed).toHaveBeenCalledTimes(2);
    const page = vi.fn();
    view.emit("before-input-event", { preventDefault: page }, { type: "keyDown", key: "l", code: "KeyL", ...mod, shift: false, alt: false });
    view.emit("before-input-event", { preventDefault: page }, { type: "keyDown", key: "k", code: "KeyK", meta: false, control: false, shift: false, alt: false });
    expect(page).not.toHaveBeenCalled();
    expect(received).toEqual(["k", "alt+ArrowLeft"]);
    hub.dispose();
  });

  it("enforces host-owned capabilities, hidden-pane pause, network/navigation blocking, live config, and crash/destroy cleanup", async () => {
    const hub = makeHub();
    const getStats = vi.spyOn(hub["transport"] as Required<AxeTransport>, "getStats");
    const code = "export default function mount(root, host) { host.setReadiness('ready'); }";
    const sha = sha256Hex(code);
    const events: WidgetEvent[] = [];
    let port!: FakePort;
    let view!: FakeView;
    const networkBlockedRef: { fn: ((url: string) => void) | null } = { fn: null };
    const attachedViews = new Set<WidgetViewLike>();
    const hostWin: WidgetContentHostLike = {
      addChildView: (v) => void attachedViews.add(v),
      removeChildView: (v) => void attachedViews.delete(v),
    };

    const mgr = new WidgetViewManager({
      hub,
      fetchDoc: async () => ({ ok: false, status: 404, error: "unused" }),
      fetchBlobBytes: async (s) => (s === sha ? { ok: true, value: Buffer.from(code, "utf8") } : { ok: false, status: 404, error: "missing" }),
      preloadPath: "/fake/widget-sandbox.cjs",
      emit: (e) => events.push(e),
      createView: () => {
        view = new FakeView();
        return view;
      },
      configurePartition: (_partition, onNetworkBlocked) => {
        networkBlockedRef.fn = onNetworkBlocked;
      },
      createChannel: () => {
        port = new FakePort();
        return { port1: port, port2: {} };
      },
    });
    mgr.attachWindow(hostWin);

    const manifest = makeManifest(code);
    const mounted = await mgr.mount("pane_1", {
      manifest,
      configRev: 1,
      config: { since: "7d" },
      bindings: {},
      theme: "dark",
      reducedMotion: false,
      focused: true,
      visible: true,
      bounds: { x: 10, y: 50, width: 400, height: 300 },
    });
    expect(mounted.ok).toBe(true);
    expect(attachedViews.has(view)).toBe(true);
    // Native views draw over the DOM: the view is rounded to sit inside the pane rim (task 4200).
    expect(view.borderRadius).toBe(CANVAS_NATIVE_VIEW_RADIUS);
    expect(view.loadedUrls).toEqual(["axe-widget://sandbox/index.html"]);
    // Private views (`form.detail`, `chat.messages`) must be stripped by host authority.
    expect(mgr.inspect().views[0].authorizedViews).toEqual(["stats.cost", "doc.detail"]);

    // Handshake -> host sends init with bundleCode
    port.emitFromSandbox({ type: "ready_port" });
    expect(port.sent[0]).toMatchObject({ type: "init", paneId: "pane_1", configRev: 1, bundleCode: code });

    // Authorized subscription succeeds
    port.emitFromSandbox({ type: "hub_subscribe", subId: "s_1", spec: { kind: "stats.cost", since: "7d" } });
    expect(port.sent.some((m) => m.type === "hub_snapshot" && m.subId === "s_1")).toBe(true);

    // Unauthorized private subscription is denied by Main
    port.emitFromSandbox({ type: "hub_subscribe", subId: "s_evil", spec: { kind: "form.detail", formId: "f1" } });
    expect(port.sent.some((m) => m.type === "hub_denied" && m.subId === "s_evil" && m.code === "rc_denied")).toBe(true);

    // Unrequested view (`tasks.list`) is also denied
    port.emitFromSandbox({ type: "hub_subscribe", subId: "s_unreq", spec: { kind: "tasks.list" } });
    expect(port.sent.some((m) => m.type === "hub_denied" && m.subId === "s_unreq")).toBe(true);

    // Hidden-pane pause -> pauses hub subscription
    mgr.setBounds("pane_1", { x: 10, y: 50, width: 400, height: 300 }, false);
    expect(mgr.inspect().views[0].pausedSubscriptions).toBe(1);
    expect(attachedViews.has(view)).toBe(false);

    // Resume visibility -> unpauses hub subscription
    mgr.setBounds("pane_1", { x: 10, y: 50, width: 400, height: 300 }, true);
    expect(mgr.inspect().views[0].pausedSubscriptions).toBe(0);
    expect(attachedViews.has(view)).toBe(true);

    // So does hiding the window, and the widget is told nothing until it shows again.
    const before = port.sent.length;
    mgr.setWindowHidden(true);
    expect(mgr.inspect().views[0].pausedSubscriptions).toBe(1);
    getStats.mockClear();
    hub.applyEvent({ type: "topics_changed", seq: 1, topics: ["tasks"] });
    await new Promise((r) => setTimeout(r, 300));
    expect(getStats).not.toHaveBeenCalled();
    expect(port.sent).toHaveLength(before);
    mgr.setWindowHidden(false);
    expect(mgr.inspect().views[0].pausedSubscriptions).toBe(0);
    expect(getStats).toHaveBeenCalledTimes(1);

    // Live config update delivered without remounting
    expect(mgr.updateConfig("pane_1", { configRev: 2, config: { since: "30d" }, bindings: {} })).toBe(true);
    expect(port.sent.some((m) => m.type === "config" && m.configRev === 2)).toBe(true);

    // Network, navigation, and popup blocking recorded
    networkBlockedRef.fn?.("https://evil.example/exfil");
    const prevent = vi.fn();
    view.emitEvent("will-navigate", { preventDefault: prevent }, "https://evil.example");
    expect(prevent).toHaveBeenCalled();
    expect(view.windowOpenHandler?.({ url: "https://evil.example/popup" })).toEqual({ action: "deny" });
    const blockedKinds = mgr.inspect().views[0].blockedEvents.map((b) => b.kind);
    expect(blockedKinds).toContain("network");
    expect(blockedKinds).toContain("navigation");
    expect(blockedKinds).toContain("popup");
    expect(blockedKinds).toContain("capability");

    // Per-pane diagnostics for workspace.pane.inspect: the running bundle and the newest 10 blocked events.
    for (let i = 0; i < 12; i++) networkBlockedRef.fn?.(`https://evil.example/${i}`);
    const diag = mgr.paneDiagnostics("pane_1");
    expect(diag).toMatchObject({ status: "loading", error: null, entryRef: `blob:${sha}`, activeSubscriptions: 1 });
    expect(diag?.blockedEvents).toHaveLength(10);
    expect(diag?.blockedEvents.at(-1)?.detail).toBe("https://evil.example/11");
    expect(mgr.paneDiagnostics("pane_missing")).toBeNull();

    // Crash recovery (`render-process-gone`) tears down port & subscriptions cleanly
    view.emitEvent("render-process-gone", {}, { reason: "crashed" });
    expect(port.closed).toBe(true);
    expect(mgr.inspect().views[0].status).toBe("crashed");
    expect(mgr.inspect().views[0].activeSubscriptions).toBe(0);

    // Destroy cleans up view
    mgr.destroy("pane_1");
    expect(mgr.inspect().views).toHaveLength(0);
    expect(events.some((e) => e.type === "destroyed" && e.paneId === "pane_1")).toBe(true);
    hub.dispose();
  });
});

describe("a widget mounted out of sight", () => {
  it("stays loading without its first data, says why, and gets ready when shown, without a reload", async () => {
    const hub = makeHub();
    const code = "export default function mount() {}";
    const port = new FakePort();
    const views: FakeView[] = [];
    const mgr = new WidgetViewManager({
      hub,
      fetchDoc: async () => ({ ok: false, status: 404, error: "unused" }),
      fetchBlobBytes: async () => ({ ok: true, value: Buffer.from(code, "utf8") }),
      preloadPath: "/fake/widget-sandbox.cjs",
      emit: () => {},
      createView: () => {
        const v = new FakeView();
        views.push(v);
        return v;
      },
      configurePartition: () => {},
      createChannel: () => ({ port1: port, port2: {} }),
    });
    mgr.attachWindow({ addChildView: () => {}, removeChildView: () => {} });
    mgr.setWindowHidden(true);
    const bounds = { x: 0, y: 0, width: 400, height: 300 };
    await mgr.mount("pane_1", {
      manifest: makeManifest(code),
      configRev: 1,
      config: { since: "7d" },
      bindings: {},
      theme: "dark",
      reducedMotion: false,
      focused: true,
      visible: true,
      bounds,
    });
    // The widget reports ready on its first data, as many do.
    const post = port.postMessage.bind(port);
    port.postMessage = (m) => {
      post(m);
      const msg = m as HostToSandboxMessage;
      if (msg.type === "hub_snapshot" && msg.snapshot.status === "ready") port.emitFromSandbox({ type: "set_readiness", state: "ready" });
    };
    port.emitFromSandbox({ type: "ready_port" });
    port.emitFromSandbox({ type: "hub_subscribe", subId: "s_1", spec: { kind: "stats.cost", since: "7d" } });
    await new Promise((r) => setTimeout(r, 50));
    expect(port.sent.some((m) => m.type === "hub_snapshot")).toBe(false);
    expect(mgr.paneDiagnostics("pane_1")).toMatchObject({ status: "loading", dataPaused: "window_hidden" });

    mgr.setBounds("pane_1", bounds, false);
    mgr.setWindowHidden(false);
    expect(mgr.paneDiagnostics("pane_1")).toMatchObject({ status: "loading", dataPaused: "pane_hidden" });

    mgr.setOccluded(true);
    mgr.setBounds("pane_1", bounds, true);
    expect(mgr.paneDiagnostics("pane_1")).toMatchObject({ status: "loading", dataPaused: "covered" });

    mgr.setOccluded(false);
    expect(mgr.paneDiagnostics("pane_1")).toMatchObject({ status: "ready", dataPaused: null });
    expect(views).toHaveLength(1);
    expect(views[0].loadedUrls).toHaveLength(1);

    // A dead widget waits for nothing.
    views[0].emitEvent("render-process-gone", {}, { reason: "crashed" });
    expect(mgr.paneDiagnostics("pane_1")).toMatchObject({ status: "crashed", dataPaused: null });
    hub.dispose();
  });
});

describe("axe-widget://sandbox/ assets", () => {
  it("serves the page, the Quiet tokens and the bootstrap, and nothing else", () => {
    const page = sandboxAsset("axe-widget://sandbox/index.html");
    expect(page?.contentType).toMatch(/^text\/html/);
    expect(page?.body).toContain('<link rel="stylesheet" href="axe-widget://sandbox/tokens.css">');

    const tokens = sandboxAsset("axe-widget://sandbox/tokens.css");
    expect(tokens?.contentType).toMatch(/^text\/css/);
    // Both themes' Quiet surfaces, text tones and accents, keyed on <html data-theme>.
    for (const name of ["--surface-overlay", "--surface-2", "--text-primary", "--text-secondary", "--border-color", "--accent-teal", "--radius-md", "--card-bg"]) {
      expect(tokens?.body).toContain(`${name}:`);
    }
    expect(tokens?.body).toContain(':root[data-theme="light"]');
    expect(tokens?.body).toContain("font-variant-numeric: tabular-nums");

    expect(sandboxAsset("axe-widget://sandbox/bootstrap.js")?.contentType).toMatch(/^text\/javascript/);
    expect(sandboxAsset("axe-widget://sandbox/other.css")).toBeNull();
    expect(sandboxAsset("axe-widget://elsewhere/tokens.css")).toBeNull();
    expect(sandboxAsset("not a url")).toBeNull();
  });

  it("lets the sandbox load only its own stylesheet, never remote ones", () => {
    expect(WIDGET_SANDBOX_CSP).toContain("style-src 'self' 'unsafe-inline'");
    expect(WIDGET_SANDBOX_CSP).toContain("default-src 'none'");
    expect(WIDGET_SANDBOX_CSP).toContain("connect-src 'none'");
  });
});
