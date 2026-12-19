import { describe, expect, it, vi } from "vitest";
import {
  browserPartitionForProfile,
  deriveTunnelUrl,
  extractTunnelIdFromUrl,
  formatQuietBrowserUrl,
  matchBrowserZoomShortcut,
  parseTunnelAuthRedirect,
  stepBrowserZoom,
  validateBrowserUrl,
  validateTunnelHandoffLocation,
  type BrowserBounds,
  type BrowserEvent,
} from "../shared/browser";
import { BrowserViewManager, type BrowserViewLike, type BrowserWebContentsLike, type ContentViewHostLike } from "./browser-views";

class FakeWebContents implements BrowserWebContentsLike {
  url = "";
  title = "";
  loading = false;
  zoom = 1;
  destroyed = false;
  closed = false;
  backStack: string[] = [];
  forwardStack: string[] = [];
  loadedUrls: string[] = [];
  private listeners = new Map<string, ((...args: unknown[]) => void)[]>();
  windowOpenHandler: ((details: { url: string; disposition?: string }) => { action: "deny" }) | null = null;

  async loadURL(url: string): Promise<void> {
    if (this.url) this.backStack.push(this.url);
    this.forwardStack = [];
    this.loadedUrls.push(url);
    this.url = url;
    this.loading = true;
    this.emit("did-start-loading");
    this.emit("did-navigate", {}, url);
    this.loading = false;
    this.emit("did-stop-loading");
  }

  getURL(): string {
    return this.url;
  }
  getTitle(): string {
    return this.title;
  }
  isLoading(): boolean {
    return this.loading;
  }
  setZoomFactor(factor: number): void {
    this.zoom = factor;
  }
  getZoomFactor(): number {
    return this.zoom;
  }
  reload(): void {
    this.emit("did-start-loading");
    this.emit("did-stop-loading");
  }
  stop(): void {
    this.loading = false;
  }
  isDestroyed(): boolean {
    return this.destroyed;
  }
  close(): void {
    this.closed = true;
    this.destroyed = true;
  }
  navigationHistory = {
    canGoBack: () => this.backStack.length > 0,
    canGoForward: () => this.forwardStack.length > 0,
    goBack: () => {
      const prev = this.backStack.pop();
      if (!prev) return;
      if (this.url) this.forwardStack.push(this.url);
      this.url = prev;
      this.emit("did-navigate", {}, prev);
    },
    goForward: () => {
      const next = this.forwardStack.pop();
      if (!next) return;
      if (this.url) this.backStack.push(this.url);
      this.url = next;
      this.emit("did-navigate", {}, next);
    },
  };
  setWindowOpenHandler(handler: (details: { url: string; disposition?: string }) => { action: "deny" }): void {
    this.windowOpenHandler = handler;
  }
  on(event: string, listener: (...args: unknown[]) => void): void {
    const list = this.listeners.get(event) ?? [];
    list.push(listener);
    this.listeners.set(event, list);
  }
  removeAllListeners(event?: string): void {
    if (event) this.listeners.delete(event);
    else this.listeners.clear();
  }
  emit(event: string, ...args: unknown[]): void {
    for (const fn of this.listeners.get(event) ?? []) {
      fn(...args);
    }
  }
}

class FakeView implements BrowserViewLike {
  readonly webContents = new FakeWebContents();
  bounds: BrowserBounds = { x: 0, y: 0, width: 0, height: 0 };
  visible = false;
  constructor(readonly partition: string) {}
  setBounds(bounds: BrowserBounds): void {
    this.bounds = bounds;
  }
  setVisible(visible: boolean): void {
    this.visible = visible;
  }
}

class FakeHost implements ContentViewHostLike {
  children = new Set<BrowserViewLike>();
  addChildView(view: BrowserViewLike): void {
    this.children.add(view);
  }
  removeChildView(view: BrowserViewLike): void {
    this.children.delete(view);
  }
}

describe("shared/browser URL & tunnel helpers", () => {
  it("enforces http/https-only allowlist without embedded credentials", () => {
    expect(validateBrowserUrl("https://example.com/path?a=1#top").ok).toBe(true);
    expect(validateBrowserUrl("http://127.0.0.1:4173/demo").ok).toBe(true);
    expect(validateBrowserUrl("javascript:alert(1)").ok).toBe(false);
    expect(validateBrowserUrl("file:///etc/passwd").ok).toBe(false);
    expect(validateBrowserUrl("data:text/html,hi").ok).toBe(false);
    expect(validateBrowserUrl("axe-blob://blob/" + "a".repeat(64)).ok).toBe(false);
    expect(validateBrowserUrl("https://user:pass@example.com/").ok).toBe(false);
  });

  it("derives profile-isolated partitions and parses tunnel URLs/handoffs", () => {
    expect(browserPartitionForProfile("prof-1")).toBe("persist:axe-browser-prof-1");
    expect(browserPartitionForProfile("prof 2/test")).toBe("persist:axe-browser-prof_2_test");
    expect(extractTunnelIdFromUrl("http://t-7a2.axe.lan/app", "axe.lan")).toBe("7a2");
    expect(extractTunnelIdFromUrl("https://t-9b1-u42.axe-os.app/app", "u42.axe-os.app")).toBe("9b1");
    expect(extractTunnelIdFromUrl("https://example.com/", "axe.lan")).toBeNull();
    expect(deriveTunnelUrl("7a2", "http://axe.lan")).toBe("http://t-7a2.axe.lan/");
    expect(deriveTunnelUrl("7a2", "https://u42.axe-os.app")).toBe("https://t-7a2-u42.axe-os.app/");
    expect(parseTunnelAuthRedirect("http://axe.lan/tunnel/auth?tunnel=7a2&next=%2Fdash", "http://axe.lan")).toEqual({
      tunnelId: "7a2",
      next: "/dash",
    });
    expect(parseTunnelAuthRedirect("http://evil.example/tunnel/auth?tunnel=7a2", "http://axe.lan")).toBeNull();
    expect(validateTunnelHandoffLocation("http://t-7a2.axe.lan/__axe_tunnel_auth?code=abc&next=/", "7a2").ok).toBe(true);
    expect(validateTunnelHandoffLocation("https://evil.example/steal", "7a2").ok).toBe(false);
  });
});

describe("BrowserViewManager", () => {
  it("isolates partitions per profile, destroys views on profile switch, and handles occlusion/bounds/zoom", async () => {
    let profileId: string | null = "prof-a";
    const events: BrowserEvent[] = [];
    const createdViews: FakeView[] = [];
    const configuredPartitions: string[] = [];
    const host = new FakeHost();

    const mgr = new BrowserViewManager({
      getActiveProfileId: () => profileId,
      getServerUrl: () => "http://axe.lan",
      requestTunnelAuthHandoff: vi.fn(async () => ({ ok: false as const, status: 404, error: "not found" })),
      emit: (e) => events.push(e),
      createView: (partition) => {
        const v = new FakeView(partition);
        createdViews.push(v);
        return v;
      },
      configurePartition: (p) => configuredPartitions.push(p),
    });
    mgr.attachWindow(host);

    const mounted = await mgr.mount("pane_1", {
      url: "https://example.com/start",
      bounds: { x: 10, y: 20, width: 500, height: 400 },
      visible: true,
      zoomFactor: 1.25,
    });
    expect(mounted.ok).toBe(true);
    expect(createdViews).toHaveLength(1);
    expect(createdViews[0].partition).toBe("persist:axe-browser-prof-a");
    expect(configuredPartitions).toEqual(["persist:axe-browser-prof-a"]);
    expect(host.children.has(createdViews[0])).toBe(true);
    expect(createdViews[0].webContents.zoom).toBe(1.25);

    // Second pane in same profile reuses partition without reconfiguring.
    await mgr.mount("pane_2", {
      url: "https://example.com/second",
      bounds: { x: 520, y: 20, width: 400, height: 400 },
      visible: true,
    });
    expect(createdViews).toHaveLength(2);
    expect(createdViews[1].partition).toBe("persist:axe-browser-prof-a");
    expect(configuredPartitions).toEqual(["persist:axe-browser-prof-a"]);

    // Global modal occlusion detaches both native views without destroying them.
    mgr.setOccluded(true);
    expect(host.children.size).toBe(0);
    expect(createdViews[0].webContents.destroyed).toBe(false);

    // Dismissing modal re-attaches both at their exact bounds.
    mgr.setOccluded(false);
    expect(host.children.size).toBe(2);
    expect(createdViews[0].bounds).toEqual({ x: 10, y: 20, width: 500, height: 400 });

    // Zoom clamping & update.
    const zRes = mgr.setZoom("pane_1", 3.5);
    expect(zRes.ok).toBe(true);
    expect(createdViews[0].webContents.zoom).toBe(2.0);

    // Switching profile destroys prior profile's views and uses new partition.
    profileId = "prof-b";
    mgr.setActiveProfile("prof-b");
    expect(createdViews[0].webContents.destroyed).toBe(true);
    expect(createdViews[1].webContents.destroyed).toBe(true);
    expect(host.children.size).toBe(0);

    await mgr.mount("pane_3", {
      url: "https://example.com/b",
      bounds: { x: 10, y: 20, width: 500, height: 400 },
      visible: true,
    });
    expect(createdViews[2].partition).toBe("persist:axe-browser-prof-b");
    expect(configuredPartitions).toEqual(["persist:axe-browser-prof-a", "persist:axe-browser-prof-b"]);

    // Reconcile destroys removed panes.
    mgr.reconcilePanes(new Set());
    expect(createdViews[2].webContents.destroyed).toBe(true);
    expect(events.some((e) => e.type === "destroyed" && e.paneId === "pane_3")).toBe(true);
  });

  it("blocks disallowed schemes/popups, forwards safe new-window targets, and performs tunnel auth handoff", async () => {
    const events: BrowserEvent[] = [];
    const createdViews: FakeView[] = [];
    const handoff = vi.fn(async (tunnelId: string, next = "/") => ({
      ok: true as const,
      value: { location: `http://t-${tunnelId}.axe.lan/__axe_tunnel_auth?code=one-time-code&next=${encodeURIComponent(next)}` },
    }));

    const mgr = new BrowserViewManager({
      getActiveProfileId: () => "prof-a",
      getServerUrl: () => "http://axe.lan",
      requestTunnelAuthHandoff: handoff,
      emit: (e) => events.push(e),
      createView: (partition) => {
        const v = new FakeView(partition);
        createdViews.push(v);
        return v;
      },
      configurePartition: () => {},
    });

    await mgr.mount("pane_1", { tunnelId: "7a2", visible: true, bounds: { x: 0, y: 0, width: 400, height: 300 } });
    expect(handoff).toHaveBeenCalledWith("7a2", "/");
    expect(createdViews[0].webContents.loadedUrls).toEqual([
      "http://t-7a2.axe.lan/__axe_tunnel_auth?code=one-time-code&next=%2F",
    ]);

    // Unsafe navigate is denied and emits blocked notice.
    const badNav = await mgr.navigate("pane_1", { url: "file:///etc/passwd" });
    expect(badNav.ok).toBe(false);

    // will-navigate with javascript: is prevented.
    const prevent = vi.fn();
    createdViews[0].webContents.emit("will-navigate", { preventDefault: prevent }, "javascript:alert(1)");
    expect(prevent).toHaveBeenCalledTimes(1);

    // Safe popup is denied natively and forwarded as `new_window` to host router.
    const safePopup = createdViews[0].webContents.windowOpenHandler?.({ url: "https://example.com/child" });
    expect(safePopup).toEqual({ action: "deny" });
    expect(events).toContainEqual({ type: "new_window", paneId: "pane_1", url: "https://example.com/child" });

    // Unsafe popup is denied and never forwarded as `new_window`.
    const unsafePopup = createdViews[0].webContents.windowOpenHandler?.({ url: "javascript:void(0)" });
    expect(unsafePopup).toEqual({ action: "deny" });
    expect(events.filter((e) => e.type === "new_window")).toHaveLength(1);

    // Focus event forwards to renderer.
    createdViews[0].webContents.emit("focus");
    expect(events).toContainEqual({ type: "focus", paneId: "pane_1" });
  });

  it("handles per-pane keyboard zoom shortcuts in WebContentsView before-input-event with clamps and reset", async () => {
    const events: BrowserEvent[] = [];
    const createdViews: FakeView[] = [];
    const mgr = new BrowserViewManager({
      getActiveProfileId: () => "prof-zoom",
      getServerUrl: () => "http://axe.lan",
      requestTunnelAuthHandoff: async () => ({ ok: false, status: 404, error: "not found" }),
      emit: (e) => events.push(e),
      createView: (partition) => {
        const v = new FakeView(partition);
        createdViews.push(v);
        return v;
      },
      configurePartition: () => {},
    });

    await mgr.mount("pane_a", { url: "https://example.com/a", visible: true, bounds: { x: 0, y: 0, width: 400, height: 300 } });
    await mgr.mount("pane_b", { url: "https://example.com/b", visible: true, bounds: { x: 400, y: 0, width: 400, height: 300 } });

    const isMac = process.platform === "darwin";
    const mod = isMac ? { meta: true, control: false } : { meta: false, control: true };

    // Zoom in pane_a via = and +
    const p1 = vi.fn();
    createdViews[0].webContents.emit("before-input-event", { preventDefault: p1 }, { type: "keyDown", key: "=", code: "Equal", ...mod, shift: false, alt: false });
    expect(p1).toHaveBeenCalledTimes(1);
    expect(createdViews[0].webContents.getZoomFactor()).toBe(1.1);
    expect(createdViews[1].webContents.getZoomFactor()).toBe(1);

    const p2 = vi.fn();
    createdViews[0].webContents.emit("before-input-event", { preventDefault: p2 }, { type: "keyDown", key: "+", code: "Equal", ...mod, shift: true, alt: false });
    expect(p2).toHaveBeenCalledTimes(1);
    expect(createdViews[0].webContents.getZoomFactor()).toBe(1.2);

    // Zoom out pane_a
    const p3 = vi.fn();
    createdViews[0].webContents.emit("before-input-event", { preventDefault: p3 }, { type: "keyDown", key: "-", code: "Minus", ...mod, shift: false, alt: false });
    expect(p3).toHaveBeenCalledTimes(1);
    expect(createdViews[0].webContents.getZoomFactor()).toBe(1.1);

    // Reset pane_a via 0
    const p4 = vi.fn();
    createdViews[0].webContents.emit("before-input-event", { preventDefault: p4 }, { type: "keyDown", key: "0", code: "Digit0", ...mod, shift: false, alt: false });
    expect(p4).toHaveBeenCalledTimes(1);
    expect(createdViews[0].webContents.getZoomFactor()).toBe(1);

    // Ordinary text editing (+, -, 0 without primary modifier) is NOT intercepted.
    const plain = vi.fn();
    createdViews[0].webContents.emit("before-input-event", { preventDefault: plain }, { type: "keyDown", key: "+", meta: false, control: false, shift: true, alt: false });
    createdViews[0].webContents.emit("before-input-event", { preventDefault: plain }, { type: "keyDown", key: "-", meta: false, control: false, shift: false, alt: false });
    createdViews[0].webContents.emit("before-input-event", { preventDefault: plain }, { type: "keyDown", key: "0", meta: false, control: false, shift: false, alt: false });
    expect(plain).not.toHaveBeenCalled();

    // Clamps at 0.5 and 2.0 independently per pane.
    mgr.setZoom("pane_a", 2.0);
    mgr.stepZoom("pane_a", "in");
    expect(createdViews[0].webContents.getZoomFactor()).toBe(2.0);
    mgr.setZoom("pane_b", 0.5);
    mgr.stepZoom("pane_b", "out");
    expect(createdViews[1].webContents.getZoomFactor()).toBe(0.5);
  });
});

describe("quiet URL formatting and zoom shortcut helpers", () => {
  it("formats HTTPS and HTTP URLs accurately without exposing credentials or auth handoff tokens", () => {
    expect(formatQuietBrowserUrl("https://example.com/docs/guide?tab=1#top")).toEqual({
      scheme: "https",
      host: "example.com",
      path: "/docs/guide?tab=1#top",
      displayUrl: "https://example.com/docs/guide?tab=1#top",
    });
    expect(formatQuietBrowserUrl("http://axe.lan/")).toEqual({
      scheme: "http",
      host: "axe.lan",
      path: "",
      displayUrl: "http://axe.lan/",
    });
    expect(formatQuietBrowserUrl("http://127.0.0.1:8790/tasks/42")).toEqual({
      scheme: "http",
      host: "127.0.0.1:8790",
      path: "/tasks/42",
      displayUrl: "http://127.0.0.1:8790/tasks/42",
    });
    // Strips credentials defensively if ever passed.
    expect(formatQuietBrowserUrl("https://user:secret@example.com/path")).toEqual({
      scheme: "https",
      host: "example.com",
      path: "/path",
      displayUrl: "https://example.com/path",
    });
    // Redacts reserved auth handoff query tokens.
    expect(formatQuietBrowserUrl("https://t-abc.axe-os.app/__axe_tunnel_auth?code=secret-token&next=%2F")).toEqual({
      scheme: "https",
      host: "t-abc.axe-os.app",
      path: "/__axe_tunnel_auth",
      displayUrl: "https://t-abc.axe-os.app/__axe_tunnel_auth",
    });
    expect(formatQuietBrowserUrl("http://axe.lan/tunnel/auth?tunnel=abc&token=xyz")).toEqual({
      scheme: "http",
      host: "axe.lan",
      path: "/tunnel/auth",
      displayUrl: "http://axe.lan/tunnel/auth",
    });
  });

  it("matches Cmd/Ctrl zoom shortcuts per platform and ignores ordinary typing", () => {
    expect(matchBrowserZoomShortcut({ type: "keyDown", key: "=", meta: true, control: false, shift: false, alt: false }, true)).toBe("in");
    expect(matchBrowserZoomShortcut({ type: "keyDown", key: "+", meta: true, control: false, shift: true, alt: false }, true)).toBe("in");
    expect(matchBrowserZoomShortcut({ type: "keyDown", key: "-", meta: true, control: false, shift: false, alt: false }, true)).toBe("out");
    expect(matchBrowserZoomShortcut({ type: "keyDown", key: "0", meta: true, control: false, shift: false, alt: false }, true)).toBe("reset");
    // macOS rejects Ctrl+=/Ctrl+-/Ctrl+0
    expect(matchBrowserZoomShortcut({ type: "keyDown", key: "=", meta: false, control: true, shift: false, alt: false }, true)).toBeNull();
    // Linux/Windows accepts Ctrl equivalents and rejects Meta
    expect(matchBrowserZoomShortcut({ type: "keyDown", key: "=", meta: false, control: true, shift: false, alt: false }, false)).toBe("in");
    expect(matchBrowserZoomShortcut({ type: "keyDown", key: "+", meta: false, control: true, shift: true, alt: false }, false)).toBe("in");
    expect(matchBrowserZoomShortcut({ type: "keyDown", key: "-", meta: false, control: true, shift: false, alt: false }, false)).toBe("out");
    expect(matchBrowserZoomShortcut({ type: "keyDown", key: "0", meta: false, control: true, shift: false, alt: false }, false)).toBe("reset");
    expect(matchBrowserZoomShortcut({ type: "keyDown", key: "=", meta: true, control: false, shift: false, alt: false }, false)).toBeNull();
    // Plain typing never matches
    expect(matchBrowserZoomShortcut({ type: "keyDown", key: "+", meta: false, control: false, shift: true, alt: false }, true)).toBeNull();
    expect(matchBrowserZoomShortcut({ type: "keyDown", key: "-", meta: false, control: false, shift: false, alt: false }, false)).toBeNull();
    expect(matchBrowserZoomShortcut({ type: "keyDown", key: "0", meta: false, control: false, shift: false, alt: false }, false)).toBeNull();
    // Clamped zoom stepping
    expect(stepBrowserZoom(1, "in")).toBe(1.1);
    expect(stepBrowserZoom(2, "in")).toBe(2);
    expect(stepBrowserZoom(0.5, "out")).toBe(0.5);
    expect(stepBrowserZoom(1.4, "reset")).toBe(1);
  });
});
