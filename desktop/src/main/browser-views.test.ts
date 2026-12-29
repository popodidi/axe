import { describe, expect, it, vi } from "vitest";
import {
  browserPartitionForProfile,
  canonicalOrigin,
  deriveTunnelUrl,
  extractSafeLoginNext,
  extractTunnelIdFromUrl,
  formatQuietBrowserUrl,
  isControlPlaneLoginUrl,
  isControlPlaneUrl,
  matchBrowserZoomShortcut,
  nativeSlotBounds,
  parseControlPlaneSetCookie,
  parseTunnelAuthRedirect,
  plainChromeUserAgent,
  shouldSendControlPlaneCookie,
  stepBrowserZoom,
  stripControlPlaneCookiesFromHeader,
  validateBrowserUrl,
  validateTunnelHandoffLocation,
  LINK_TOO_LONG,
  MAX_WEB_URL,
  CANVAS_NATIVE_VIEW_RADIUS,
  OVERLAY_NATIVE_VIEW_RADIUS,
  type BrowserBounds,
  type BrowserEvent,
  type ControlPlaneSessionCookie,
} from "../shared/browser";
import type { Result } from "../shared/ipc";
import type { Original } from "./originals";
import {
  BrowserViewManager,
  configureBrowserSession,
  type BrowserPartitionController,
  type BrowserSessionLike,
  type BrowserViewLike,
  type BrowserWebContentsLike,
  type ContentViewHostLike,
} from "./browser-views";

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
  borderRadius: number | null = null;
  constructor(readonly partition: string) {}
  setBounds(bounds: BrowserBounds): void {
    this.bounds = bounds;
  }
  setBorderRadius(radius: number): void {
    this.borderRadius = radius;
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

/** What Chromium tells of a right-click in a page. */
const at = (over: Partial<Parameters<BrowserViewManager["pageItems"]>[1]>) => ({
  linkURL: "",
  mediaType: "none" as const,
  hasImageContents: false,
  srcURL: "",
  frameURL: "https://example.com/",
  pageURL: "https://example.com/",
  isEditable: false,
  x: 50,
  y: 50,
  selectionText: "",
  selectionRect: { x: 0, y: 0, width: 0, height: 0 },
  ...over,
});

describe("nativeSlotBounds", () => {
  // Task 4211: a split's second pane sits at a half-pixel offset. Rounding the
  // origin and size separately pushed the view's bottom (or right) edge a DIP
  // past the slot, into the rim inset; snapping each edge keeps it flush.
  it("snaps each edge so the view never extends past its DOM slot", () => {
    const slot = { left: 19, top: 523.5, right: 1033, bottom: 881 };
    const b = nativeSlotBounds(slot);
    expect(b).toEqual({ x: 19, y: 524, width: 1014, height: 357 });
    expect(b.y + b.height).toBe(881);
    expect(nativeSlotBounds({ left: 533.5, top: 119, right: 1032.5, bottom: 881 })).toEqual({ x: 534, y: 119, width: 499, height: 762 });
    expect(nativeSlotBounds({ left: 15, top: 83, right: 15, bottom: 83 })).toEqual({ x: 15, y: 83, width: 0, height: 0 });
    expect(nativeSlotBounds({ left: -3, top: -2, right: 10, bottom: 8 })).toEqual({ x: 0, y: 0, width: 10, height: 8 });
  });
});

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

  it("opens a link of up to 8,192 characters as it loads, and refuses the rest in plain words", () => {
    const url = (n: number) => "https://github.com/".padEnd(n, "x");
    expect(validateBrowserUrl(url(4800))).toMatchObject({ ok: true, url: url(4800) });
    expect(validateBrowserUrl(url(MAX_WEB_URL)).ok).toBe(true);
    expect(validateBrowserUrl(url(MAX_WEB_URL + 1))).toEqual({ ok: false, reason: LINK_TOO_LONG });
    // Under the limit as written, over it once encoded.
    expect(validateBrowserUrl(`https://github.com/${"\u6587".repeat(1000)}`)).toEqual({ ok: false, reason: LINK_TOO_LONG });
    for (const bad of [url(9000), "javascript:alert(1)", "https://user:pass@example.com/", "nonsense"]) {
      const checked = validateBrowserUrl(bad);
      expect(checked.ok ? "" : checked.reason).toMatch(/^(This link|Axe opens only|This is not) .*\.$/);
    }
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
  it("gives each pane the sealing bridge's preload and knows its own panes' contents (task 4269)", async () => {
    const created: { view: FakeView; preload?: string }[] = [];
    const mgr = new BrowserViewManager({
      getActiveProfileId: () => "prof-a",
      getServerUrl: () => "http://axe.lan",
      requestTunnelAuthHandoff: vi.fn(async () => ({ ok: false as const, status: 404, error: "not found" })),
      emit: () => {},
      preloadPath: "/app/out/preload/browser-pane.cjs",
      createView: (partition, preload) => {
        const v = new FakeView(partition);
        created.push({ view: v, preload });
        return v;
      },
      configurePartition: () => {},
    });
    mgr.attachWindow(new FakeHost());
    await mgr.mount("pane_1", { url: "http://axe.lan/", bounds: { x: 0, y: 0, width: 10, height: 10 }, visible: true });
    expect(created[0].preload).toBe("/app/out/preload/browser-pane.cjs");
    expect(mgr.isPaneContents(created[0].view.webContents)).toBe(true);
    expect(mgr.isPaneContents(new FakeWebContents())).toBe(false);
    expect(mgr.isPaneContents(null)).toBe(false);
    mgr.destroy("pane_1");
    expect(mgr.isPaneContents(created[0].view.webContents)).toBe(false);
  });

  it("gives a page's link its menu: open there, in the browser, or copied; a refusal shows in the pane", async () => {
    const events: BrowserEvent[] = [];
    const copied: string[] = [];
    const outside = vi.fn(async (url: string) => (url.startsWith("https:") ? { ok: true as const, value: null } : { ok: false as const, status: 403, error: "only https" }));
    let view!: FakeView;
    const mgr = new BrowserViewManager({
      getActiveProfileId: () => "prof-a",
      getServerUrl: () => "http://axe.lan",
      requestTunnelAuthHandoff: vi.fn(async () => ({ ok: false as const, status: 404, error: "not found" })),
      emit: (e) => events.push(e),
      openExternal: outside,
      copy: (t) => copied.push(t),
      createView: (partition) => (view = new FakeView(partition)),
      configurePartition: () => {},
    });
    mgr.attachWindow(new FakeHost());
    await mgr.mount("pane_1", { url: "https://example.com/" });
    const pick = async (url: string, id: string) => {
      const item = mgr.pageItems(view.webContents, at({ linkURL: url })).find((i) => i.id === id);
      (item!.click as () => void)();
      await new Promise((r) => setTimeout(r));
    };
    const long = `https://github.com/compare?q=a%26b&t=${"x".repeat(4800)}`;
    await pick(long, "copy");
    expect(copied).toEqual([long]);
    await pick(long, "open");
    expect(view.webContents.loadedUrls.at(-1)).toBe(long);
    await pick(long, "browser");
    expect(outside).toHaveBeenLastCalledWith(long);
    await pick("http://intranet.example/", "browser");
    expect(events.at(-1)).toMatchObject({ type: "state", state: { blocked: { kind: "external", url: "http://intranet.example/", reason: "only https" } } });
    await pick("https://example.com/next", "pane");
    expect(events.at(-1)).toEqual({ type: "new_window", paneId: "pane_1", url: "https://example.com/next", disposition: "background-tab" });
    expect(mgr.pageItems(view.webContents, at({ linkURL: "javascript:alert(1)" })).map((i) => i.id)).toEqual(["copy"]);
    expect(mgr.pageItems({}, at({ linkURL: long }))).toEqual([]);
  });

  it("offers Reload beside a page's text and links, and Back and Forward only where there is somewhere to go", async () => {
    let view!: FakeView;
    const mgr = new BrowserViewManager({
      getActiveProfileId: () => "prof-a",
      getServerUrl: () => "http://axe.lan",
      requestTunnelAuthHandoff: vi.fn(async () => ({ ok: false as const, status: 404, error: "not found" })),
      emit: () => {},
      createView: (partition) => (view = new FakeView(partition)),
      configurePartition: () => {},
    });
    mgr.attachWindow(new FakeHost());
    await mgr.mount("pane_1", { url: "https://example.com/" });
    const items = (over: Parameters<typeof at>[0] = {}) => mgr.pageItems(view.webContents, at(over));
    const labels = (over?: Parameters<typeof at>[0]) => items(over).map((i) => i.label);
    const pick = (id: string) => (items().find((i) => i.id === id)!.click as () => void)();
    expect(labels()).toEqual(["Reload"]);
    await mgr.navigate("pane_1", { url: "https://example.com/next" });
    expect(labels()).toEqual(["Back", "Reload"]);
    pick("back");
    expect(view.webContents.getURL()).toBe("https://example.com/");
    expect(labels()).toEqual(["Forward", "Reload"]);
    pick("forward");
    expect(view.webContents.getURL()).toBe("https://example.com/next");
    const reload = vi.spyOn(view.webContents, "reload");
    pick("reload");
    expect(reload).toHaveBeenCalledOnce();

    expect(labels({ isEditable: true })).toEqual([]);
    const words = { selectionText: "words", selectionRect: { x: 40, y: 40, width: 40, height: 20 } };
    expect(labels(words)).toEqual([]);
    expect(labels({ ...words, y: 400 })).toEqual(["Back", "Reload"]);
    expect(mgr.pageItems({}, at({}))).toEqual([]);
  });

  it("gives a page's picture and video their menus, read as the page got them", async () => {
    const events: BrowserEvent[] = [];
    const copied: string[] = [];
    const asked: unknown[] = [];
    const taken: [string, Original][] = [];
    let view!: FakeView;
    const answer = { value: { ok: true, value: null } as Result<null> };
    const mgr = new BrowserViewManager({
      getActiveProfileId: () => "prof-a",
      getServerUrl: () => "http://axe.lan",
      requestTunnelAuthHandoff: vi.fn(async () => ({ ok: false as const, status: 404, error: "not found" })),
      emit: (e) => events.push(e),
      copy: (t) => copied.push(t),
      createView: (partition) => (view = new FakeView(partition)),
      configurePartition: () => {},
      fetch: async (...a) => (asked.push(a), new Response("x")),
      originals: { copyImage: async (from) => (taken.push(["image", from]), answer.value), save: async (from, kind) => (taken.push([kind, from]), answer.value) },
    });
    mgr.attachWindow(new FakeHost());
    await mgr.mount("pane_1", { url: "https://example.com/" });
    const SRC = "https://example.com/a.png";
    const image = (over: object = {}) => at({ mediaType: "image", hasImageContents: true, srcURL: SRC, ...over });
    const labels = (p: ReturnType<typeof at>) => mgr.pageItems(view.webContents, p).map((i) => i.label ?? "-");
    const pick = async (p: ReturnType<typeof at>, id: string) => {
      (mgr.pageItems(view.webContents, p).find((i) => i.id === id)!.click as () => void)();
      await new Promise((r) => setTimeout(r));
    };
    expect(labels(image())).toEqual(["Open", "Open in canvas", "-", "Copy image", "Save image as…", "Copy link"]);
    expect(labels(image({ srcURL: "data:image/png;base64,AA" }))).toEqual(["Copy image", "Save image as…"]);
    expect(labels(at({ mediaType: "video", srcURL: "https://example.com/a.mp4" }))).toEqual(["Open", "Open in canvas", "-", "Save as…", "Copy link"]);
    // Only the page's own menu for what the page does not show, and no address the pane itself would refuse.
    for (const srcURL of ["file:///etc/passwd", "blob:https://example.com/1", "https://user:pw@example.com/a.png", "data:text/html,x"]) expect(labels(image({ srcURL })), srcURL).toEqual(["Reload"]);
    expect(labels(image({ hasImageContents: false }))).toEqual(["Reload"]);

    await pick(image(), "open");
    expect(events.at(-1)).toEqual({ type: "new_window", paneId: "pane_1", url: SRC });
    // In a link, the link is what opens and is copied; the picture is what is saved.
    const linked = image({ linkURL: "https://example.com/story" });
    await pick(linked, "copy");
    expect(copied).toEqual(["https://example.com/story"]);
    await pick(linked, "save");
    await pick(image({ srcURL: "https://cdn.example.net/b.png" }), "image");
    expect(taken.map(([kind, from]) => [kind, from.from === "page" && from.url])).toEqual([["image", SRC], ["image", "https://cdn.example.net/b.png"]]);
    for (const [, from] of taken) if (from.from === "page") await from.fetch(from.url);
    expect(asked).toEqual([
      ["persist:axe-browser-prof-a", SRC, { credentials: "include", headers: { Referer: "https://example.com/" } }],
      ["persist:axe-browser-prof-a", "https://cdn.example.net/b.png", { credentials: "omit", headers: { Referer: "https://example.com/" } }],
    ]);

    // The server's own pages show its blobs with a session that stays in the pane: Main reads them.
    const sha = "a".repeat(64);
    const page = "http://axe.lan/chats/1";
    await pick(image({ srcURL: `http://axe.lan/api/blobs/${sha}`, pageURL: page, frameURL: page }), "image");
    expect(taken.at(-1)![1]).toEqual({ from: "blob", sha256: sha });
    await pick(image({ srcURL: `http://axe.lan/api/blobs/${sha}` }), "image");
    expect(taken.at(-1)![1]).toMatchObject({ from: "page" });

    answer.value = { ok: false, status: 0, error: "It is no longer on the site." };
    await pick(image(), "save");
    expect(events.at(-1)).toMatchObject({ type: "state", state: { blocked: { kind: "picture", url: SRC, reason: "Could not save the image. It is no longer on the site." } } });
  });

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
    // A renderer-driven teardown and a profile switch are not evictions.
    expect(events.some((e) => e.type === "destroyed" && e.evicted)).toBe(false);

    // A client reconnect evicts every view: the renderer remounts the panes it still shows.
    await mgr.mount("pane_4", { url: "https://example.com/c", bounds: { x: 10, y: 20, width: 500, height: 400 }, visible: true });
    mgr.destroyAll(true);
    expect(createdViews[3].webContents.destroyed).toBe(true);
    expect(events.at(-1)).toEqual({ type: "destroyed", paneId: "pane_4", evicted: true });
    // Quitting is not.
    await mgr.mount("pane_5", { url: "https://example.com/d", bounds: { x: 10, y: 20, width: 500, height: 400 }, visible: true });
    mgr.destroyAll();
    expect(events.at(-1)).toEqual({ type: "destroyed", paneId: "pane_5" });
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

    // A pane opened on a page never says "not loading" before its load began: `axe rc run` waits on that.
    const first = events.find((e) => e.type === "state");
    expect(first).toMatchObject({ state: { loading: true } });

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

    // How the page opened it goes along, so ⌘-click can ask for a pane.
    createdViews[0].webContents.windowOpenHandler?.({ url: "https://example.com/bg", disposition: "background-tab" } as { url: string });
    expect(events).toContainEqual({ type: "new_window", paneId: "pane_1", url: "https://example.com/bg", disposition: "background-tab" });

    // Unsafe popup is denied and never forwarded as `new_window`.
    const unsafePopup = createdViews[0].webContents.windowOpenHandler?.({ url: "javascript:void(0)" });
    expect(unsafePopup).toEqual({ action: "deny" });
    expect(events.filter((e) => e.type === "new_window")).toHaveLength(2);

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

  it("forwards app-scoped chat visibility/layout shortcuts from focused WebContentsView while preserving browser text input", async () => {
    const createdViews: FakeView[] = [];
    const received: string[] = [];
    const mgr = new BrowserViewManager({
      getActiveProfileId: () => "prof_1",
      getServerUrl: () => "http://127.0.0.1:8790",
      requestTunnelAuthHandoff: async () => ({ ok: false, status: 404, error: "nope" }),
      emit: () => {},
      onChatShortcut: (cmd) => received.push(cmd),
      createView: (partition) => {
        const v = new FakeView(partition);
        createdViews.push(v);
        return v;
      },
      configurePartition: () => {},
    });
    await mgr.mount("pane_a", { url: "https://example.com", visible: true, bounds: { x: 0, y: 0, width: 400, height: 300 } });
    const mod = process.platform === "darwin" ? { meta: true, control: false } : { meta: false, control: true };

    const p1 = vi.fn();
    createdViews[0].webContents.emit("before-input-event", { preventDefault: p1 }, { type: "keyDown", key: "b", code: "KeyB", ...mod, shift: false, alt: false });
    expect(p1).toHaveBeenCalledTimes(1);

    const p2 = vi.fn();
    createdViews[0].webContents.emit("before-input-event", { preventDefault: p2 }, { type: "keyDown", key: "B", code: "KeyB", ...mod, shift: true, alt: false });
    expect(p2).toHaveBeenCalledTimes(1);

    // Ordinary b / B typing without primary modifier pass through untouched to browser page.
    const plain = vi.fn();
    createdViews[0].webContents.emit("before-input-event", { preventDefault: plain }, { type: "keyDown", key: "b", code: "KeyB", meta: false, control: false, shift: false, alt: false });
    createdViews[0].webContents.emit("before-input-event", { preventDefault: plain }, { type: "keyDown", key: "B", code: "KeyB", meta: false, control: false, shift: true, alt: false });
    expect(plain).not.toHaveBeenCalled();

    expect(received).toEqual(["toggle_chat_visibility", "toggle_chat_layout"]);
  });

  it("forwards Cmd/Ctrl+1..9 from a focused browser pane (Control Plane, Grafana) so the page never sees them", async () => {
    const createdViews: FakeView[] = [];
    const received: number[] = [];
    const mgr = new BrowserViewManager({
      getActiveProfileId: () => "prof_1",
      getServerUrl: () => "http://127.0.0.1:8790",
      requestTunnelAuthHandoff: async () => ({ ok: false, status: 404, error: "nope" }),
      emit: () => {},
      onSelectTab: (tab) => received.push(tab),
      createView: (partition) => {
        const v = new FakeView(partition);
        createdViews.push(v);
        return v;
      },
      configurePartition: () => {},
    });
    await mgr.mount("pane_a", { url: "https://grafana.example/d/1", visible: true, bounds: { x: 0, y: 0, width: 400, height: 300 } });
    const mod = process.platform === "darwin" ? { meta: true, control: false } : { meta: false, control: true };
    const wc = createdViews[0].webContents;

    for (let n = 1; n <= 9; n++) {
      const p = vi.fn();
      wc.emit("before-input-event", { preventDefault: p }, { type: "keyDown", key: String(n), code: `Digit${n}`, ...mod, shift: false, alt: false });
      expect(p).toHaveBeenCalledTimes(1);
    }
    // Auto-repeat is swallowed but not re-dispatched; keyUp, plain digits and Shift pass through to the page.
    const rep = vi.fn();
    wc.emit("before-input-event", { preventDefault: rep }, { type: "keyDown", key: "2", code: "Digit2", ...mod, shift: false, alt: false, isAutoRepeat: true });
    expect(rep).toHaveBeenCalledTimes(1);
    const plain = vi.fn();
    wc.emit("before-input-event", { preventDefault: plain }, { type: "keyDown", key: "1", code: "Digit1", meta: false, control: false, shift: false, alt: false });
    wc.emit("before-input-event", { preventDefault: plain }, { type: "keyUp", key: "1", code: "Digit1", ...mod, shift: false, alt: false });
    wc.emit("before-input-event", { preventDefault: plain }, { type: "keyDown", key: "!", code: "Digit1", ...mod, shift: true, alt: false });
    expect(plain).not.toHaveBeenCalled();

    expect(received).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });

  it("validates Control Plane Set-Cookie parsing and origin/subframe cookie non-disclosure", () => {
    expect(canonicalOrigin("http://axe.test:8790/tasks/1")).toBe("http://axe.test:8790");
    expect(canonicalOrigin("http://user:pass@axe.test/")).toBeNull();
    expect(isControlPlaneUrl("http://axe.test:8790/runtimes", "http://axe.test:8790")).toBe(true);
    expect(isControlPlaneUrl("http://axe.test:9999/", "http://axe.test:8790")).toBe(false);
    expect(isControlPlaneLoginUrl("http://axe.test:8790/login?next=/tasks/1", "http://axe.test:8790")).toBe(true);
    expect(extractSafeLoginNext("http://axe.test/login?next=/tasks/42?tab=spec")).toBe("/tasks/42?tab=spec");
    expect(extractSafeLoginNext("http://axe.test/login?next=//evil.example")).toBe("/");
    expect(extractSafeLoginNext("http://axe.test/login?next=https://evil.example")).toBe("/");

    // HTTP axe_read
    const httpCookie = parseControlPlaneSetCookie(
      ["axe_read=axe_s_secret123; Path=/; Max-Age=3600; HttpOnly; SameSite=Lax"],
      "http://127.0.0.1:8790",
    );
    expect(httpCookie).toEqual({
      ok: true,
      cookie: {
        name: "axe_read",
        value: "axe_s_secret123",
        origin: "http://127.0.0.1:8790",
        path: "/",
        httpOnly: true,
        secure: false,
        sameSite: "lax",
        maxAge: 3600,
      },
    });

    // HTTPS __Host-axe_read
    const httpsCookie = parseControlPlaneSetCookie(
      ["__Host-axe_read=axe_s_tls456; Path=/; Max-Age=86400; HttpOnly; SameSite=Lax; Secure"],
      "https://portal.example.test",
    );
    expect(httpsCookie.ok).toBe(true);
    if (httpsCookie.ok) {
      expect(httpsCookie.cookie.name).toBe("__Host-axe_read");
      expect(httpsCookie.cookie.secure).toBe(true);
    }

    // Rejects __Host- over HTTP, Domain attribute, or missing Secure on __Host-
    expect(parseControlPlaneSetCookie(["__Host-axe_read=abc; Path=/; Secure"], "http://axe.test").ok).toBe(false);
    expect(parseControlPlaneSetCookie(["axe_read=abc; Domain=axe.test; Path=/"], "http://axe.test").ok).toBe(false);
    expect(parseControlPlaneSetCookie(["__Host-axe_read=abc; Path=/; HttpOnly"], "https://axe.test").ok).toBe(false);

    // Exact origin + top-level subframe/subresource cookie guard
    const origin = "http://127.0.0.1:8790";
    expect(shouldSendControlPlaneCookie("http://127.0.0.1:8790/", origin, "mainFrame", "http://evil.example/")).toBe(true);
    expect(shouldSendControlPlaneCookie("http://127.0.0.1:8790/api/tasks", origin, "xhr", "http://127.0.0.1:8790/")).toBe(true);
    // Wrong port on same host -> denied
    expect(shouldSendControlPlaneCookie("http://127.0.0.1:9999/", origin, "mainFrame", "http://127.0.0.1:8790/")).toBe(false);
    // Third-party host -> denied
    expect(shouldSendControlPlaneCookie("http://evil.example/", origin, "mainFrame", "http://127.0.0.1:8790/")).toBe(false);
    // Cross-site subframe / subresource -> denied
    expect(shouldSendControlPlaneCookie("http://127.0.0.1:8790/", origin, "subFrame", "http://evil.example/")).toBe(false);
    expect(shouldSendControlPlaneCookie("http://127.0.0.1:8790/api/tasks", origin, "xhr", "http://127.0.0.1:9999/")).toBe(false);
    // Strip only Control Plane cookies while preserving unrelated cookies
    expect(stripControlPlaneCookiesFromHeader("theme=dark; axe_read=secret; other=1")).toBe("theme=dark; other=1");
    expect(stripControlPlaneCookiesFromHeader("__Host-axe_read=secret")).toBeNull();
  });

  it("authenticates Control Plane panes, recovers from 401/sign-in, respects logout, handles failure, and clears on profile removal", async () => {
    const events: BrowserEvent[] = [];
    const createdViews: FakeView[] = [];
    const cookieJar = new Map<string, ControlPlaneSessionCookie[]>();
    const onEndedCallbacks = new Map<string, (origin: string) => void>();

    const partitionController: BrowserPartitionController = {
      configure(partition, opts) {
        onEndedCallbacks.set(partition, opts.onSessionEnded);
      },
      async setCookie(partition, cookie) {
        const list = cookieJar.get(partition) ?? [];
        cookieJar.set(partition, [...list.filter((c) => !(c.origin === cookie.origin && c.name === cookie.name)), cookie]);
      },
      async getSessionCookies(partition, origin) {
        return (cookieJar.get(partition) ?? [])
          .filter((c) => c.origin === origin)
          .map((c) => ({ name: c.name, value: c.value }));
      },
      async clearSessionCookies(partition, origin) {
        if (!origin) {
          cookieJar.delete(partition);
        } else {
          cookieJar.set(
            partition,
            (cookieJar.get(partition) ?? []).filter((c) => c.origin !== origin),
          );
        }
      },
    };

    let sessionSeq = 0;
    let nextFailure: { status: number; error: string } | null = null;
    const requestControlPlaneSession = vi.fn(async () => {
      if (nextFailure) return { ok: false as const, ...nextFailure };
      sessionSeq += 1;
      return {
        ok: true as const,
        value: {
          cookie: {
            name: "axe_read" as const,
            value: `axe_s_tok_${sessionSeq}`,
            origin: "http://127.0.0.1:8790",
            path: "/" as const,
            httpOnly: true as const,
            secure: false,
            sameSite: "lax" as const,
            maxAge: 3600,
          },
          expiresAt: "2027-01-01T00:00:00Z",
        },
      };
    });
    const revokeControlPlaneSession = vi.fn(async () => {});

    let activeProfile = "prof-a";
    const mgr = new BrowserViewManager({
      getActiveProfileId: () => activeProfile,
      getServerUrl: () => "http://127.0.0.1:8790",
      requestTunnelAuthHandoff: async () => ({ ok: false, status: 404, error: "unused" }),
      requestControlPlaneSession,
      revokeControlPlaneSession,
      partitionController,
      emit: (e) => events.push(e),
      createView: (partition) => {
        const v = new FakeView(partition);
        createdViews.push(v);
        return v;
      },
    });

    // 1. Navigating to third-party or wrong port NEVER requests a Control Plane session.
    await mgr.mount("pane_ext", { url: "http://127.0.0.1:9999/", visible: true, bounds: { x: 0, y: 0, width: 400, height: 300 } });
    expect(requestControlPlaneSession).not.toHaveBeenCalled();

    // 2. Navigating to exact Control Plane origin establishes HttpOnly cookie before loading.
    const cpRes = await mgr.mount("pane_cp", { url: "http://127.0.0.1:8790/", visible: true, bounds: { x: 0, y: 0, width: 400, height: 300 } });
    expect(cpRes.ok).toBe(true);
    expect(requestControlPlaneSession).toHaveBeenCalledTimes(1);
    expect(cookieJar.get("persist:axe-browser-prof-a")?.[0]?.value).toBe("axe_s_tok_1");
    expect(createdViews[1].webContents.loadedUrls).toEqual(["http://127.0.0.1:8790/"]);
    // Cookie value never leaks into state or URL.
    expect(JSON.stringify(cpRes)).not.toContain("axe_s_tok_1");

    // 3. Expired/revoked session (401 on did-navigate) triggers a single bounded re-auth.
    const reloadSpy = vi.spyOn(createdViews[1].webContents, "reload");
    createdViews[1].webContents.emit("did-navigate", {}, "http://127.0.0.1:8790/", 401);
    await vi.waitFor(() => expect(requestControlPlaneSession).toHaveBeenCalledTimes(2));
    expect(cookieJar.get("persist:axe-browser-prof-a")?.[0]?.value).toBe("axe_s_tok_2");
    expect(reloadSpy).toHaveBeenCalledTimes(1);

    // 4. Explicit user sign-out (`POST /api/session-end`) marks signed_out and stops auto-re-auth on 401.
    onEndedCallbacks.get("persist:axe-browser-prof-a")?.("http://127.0.0.1:8790");
    createdViews[1].webContents.emit("did-navigate", {}, "http://127.0.0.1:8790/", 401);
    await Promise.resolve();
    expect(requestControlPlaneSession).toHaveBeenCalledTimes(2);

    // 5. Explicit `authenticate` action recovers an existing sign-in pane (including `/login?next=...`).
    createdViews[1].webContents.url = "http://127.0.0.1:8790/login?next=/runtimes";
    await mgr.action("pane_cp", "authenticate");
    expect(requestControlPlaneSession).toHaveBeenCalledTimes(3);
    expect(createdViews[1].webContents.loadedUrls.at(-1)).toBe("http://127.0.0.1:8790/runtimes");

    // 6. clearProfileSession revokes on server and clears partition cookies.
    await mgr.clearProfileSession("prof-a", { serverUrl: "http://127.0.0.1:8790", revoke: true });
    expect(revokeControlPlaneSession).toHaveBeenCalledWith("axe_read=axe_s_tok_3", "http://127.0.0.1:8790");
    expect(cookieJar.get("persist:axe-browser-prof-a")).toEqual([]);

    // 7. Failed handoff surfaces safe error state without leaking tokens or looping.
    nextFailure = { status: 403, error: "Active profile credential cannot start a Control Plane browser session" };
    const failedAction = await mgr.action("pane_cp", "authenticate");
    expect(failedAction.ok).toBe(true);
    if (failedAction.ok) {
      expect(failedAction.value.controlPlaneAuth).toEqual({
        status: "error",
        error: "Active profile credential cannot start a Control Plane browser session",
      });
    }
    nextFailure = null;

    // 8. Profile switch destroys prior profile views.
    activeProfile = "prof-b";
    mgr.setActiveProfile("prof-b");
    expect(createdViews[1].webContents.destroyed).toBe(true);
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

  it("rounds every native page view to sit inside its rim: canvas panes and preview overlays (task 4200)", async () => {
    const createdViews: FakeView[] = [];
    const mgr = new BrowserViewManager({
      getActiveProfileId: () => "prof_1",
      getServerUrl: () => "http://127.0.0.1:8790",
      requestTunnelAuthHandoff: async () => ({ ok: false, status: 404, error: "nope" }),
      emit: () => {},
      createView: (partition) => {
        const v = new FakeView(partition);
        createdViews.push(v);
        return v;
      },
      configurePartition: () => {},
    });
    mgr.attachWindow(new FakeHost());
    const bounds = { x: 11, y: 81, width: 500, height: 400 };
    await mgr.mount("pane_canvas", { url: "https://canvas.example", visible: true, bounds });
    expect(CANVAS_NATIVE_VIEW_RADIUS).toBeGreaterThan(0);
    expect(createdViews[0].borderRadius).toBe(CANVAS_NATIVE_VIEW_RADIUS);
    // The view keeps the renderer's inset slot exactly; Main never widens it to the pane edge.
    expect(createdViews[0].bounds).toEqual(bounds);
    await mgr.mount("preview_1", { url: "https://preview.example", visible: true, overlay: true, bounds });
    expect(createdViews[1].borderRadius).toBe(OVERLAY_NATIVE_VIEW_RADIUS);
    // A canvas view promoted to an overlay (or back) takes that radius.
    await mgr.mount("pane_canvas", { overlay: true });
    expect(createdViews[0].borderRadius).toBe(OVERLAY_NATIVE_VIEW_RADIUS);
    await mgr.mount("pane_canvas", { overlay: false });
    expect(createdViews[0].borderRadius).toBe(CANVAS_NATIVE_VIEW_RADIUS);
  });

  it("mounts Preview Modal overlay views above occluded canvas views, survives reconcile/hideInactive, and emits escape on Esc/Cmd-W", async () => {
    const createdViews: FakeView[] = [];
    const events: BrowserEvent[] = [];
    const attached = new Set<FakeView>();
    const host = {
      addChildView: (v: FakeView) => attached.add(v),
      removeChildView: (v: FakeView) => attached.delete(v),
    };
    const mgr = new BrowserViewManager({
      getActiveProfileId: () => "prof_1",
      getServerUrl: () => "http://127.0.0.1:8790",
      requestTunnelAuthHandoff: async () => ({ ok: false, status: 404, error: "nope" }),
      emit: (ev) => events.push(ev),
      createView: (partition) => {
        const v = new FakeView(partition);
        createdViews.push(v);
        return v;
      },
      configurePartition: () => {},
    });
    mgr.attachWindow(host as never);

    // 1. Mount a regular canvas browser pane.
    await mgr.mount("pane_canvas", { url: "https://canvas.example", visible: true, bounds: { x: 0, y: 40, width: 600, height: 500 } });
    expect(attached.has(createdViews[0])).toBe(true);

    // 2. Mount an overlay preview browser view while canvas is occluded (e.g. full chat / modal open).
    mgr.setOccluded(true);
    await mgr.mount("preview_browser_1", {
      url: "https://preview.example",
      visible: true,
      overlay: true,
      bounds: { x: 100, y: 80, width: 800, height: 600 },
    });
    expect(attached.has(createdViews[0])).toBe(false);
    expect(attached.has(createdViews[1])).toBe(true);

    // 3. Reconcile/hideInactive for canvas tabs never destroys or hides the overlay view.
    mgr.reconcilePanes(new Set(["pane_canvas"]));
    mgr.hideInactivePanes(new Set(["pane_canvas"]));
    expect(attached.has(createdViews[1])).toBe(true);

    // 4. Escape inside the overlay WebContentsView emits `{ type: "escape", paneId }`.
    const prevent = vi.fn();
    createdViews[1].webContents.emit(
      "before-input-event",
      { preventDefault: prevent },
      { type: "keyDown", key: "Escape", meta: false, control: false, shift: false, alt: false },
    );
    expect(prevent).toHaveBeenCalledTimes(1);
    expect(events).toContainEqual({ type: "escape", paneId: "preview_browser_1" });

    // 5. Destroying the overlay view and clearing occlusion restores the canvas view cleanly.
    mgr.destroy("preview_browser_1");
    expect(attached.has(createdViews[1])).toBe(false);
    mgr.setOccluded(false);
    expect(attached.has(createdViews[0])).toBe(true);
  });
});

describe("browser pane user agent", () => {
  const mac =
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Axe/0.13.0-edge.20261221 Chrome/142.0.7444.59 Electron/45.7.0 Safari/537.36";
  const linux =
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) axe-desktop/0.1.0 Chrome/142.0.7444.59 Electron/45.7.0 Safari/537.36";

  it("strips the app and Electron tokens and keeps Chrome/<ver>", () => {
    expect(plainChromeUserAgent(mac)).toBe(
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.7444.59 Safari/537.36",
    );
    expect(plainChromeUserAgent(linux)).toBe(
      "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.7444.59 Safari/537.36",
    );
  });

  it("strips an app name with spaces (Axe Edge)", () => {
    expect(plainChromeUserAgent(mac.replace("Axe/", "Axe Edge/"))).toBe(plainChromeUserAgent(mac));
    // Electron collapses the space: `AxeEdge/<ver>` reads as legacy Edge to sniffers matching `Edge/`.
    const edge = mac.replace("Axe/0.13.0-edge.20261221", "AxeEdge/0.13.0-edge");
    expect(edge).toContain("Edge/");
    expect(plainChromeUserAgent(edge)).not.toContain("Edge/");
  });

  it("leaves a plain Chrome UA unchanged", () => {
    const chrome = plainChromeUserAgent(mac);
    expect(plainChromeUserAgent(chrome, "1.2.3.4")).toBe(chrome);
  });

  it("fills Chrome/<ver> from the runtime version when the UA lacks it", () => {
    expect(
      plainChromeUserAgent("Mozilla/5.0 (X11) AppleWebKit/537.36 (KHTML, like Gecko) Axe/1.0 Electron/45.7.0 Safari/537.36", "142.0.7444.59"),
    ).toBe("Mozilla/5.0 (X11) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.7444.59 Safari/537.36");
  });

  it("sets the plain Chrome UA and denies permissions on a browser partition session", () => {
    let ua = linux;
    const granted: boolean[] = [];
    const ses: BrowserSessionLike = {
      setPermissionRequestHandler: (h) => h(null, "media", (g) => granted.push(g)),
      setPermissionCheckHandler: (h) => granted.push(h()),
      getUserAgent: () => ua,
      setUserAgent: (next) => {
        ua = next;
      },
    };
    configureBrowserSession(ses, "142.0.7444.59");
    expect(ua).toContain("Chrome/142.0.7444.59");
    expect(ua).not.toMatch(/Electron\/|axe-desktop\/|Axe\//);
    expect(granted).toEqual([false, false]);
  });
});
