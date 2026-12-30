import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { BrowserWindow, screen, type WebContents } from "electron";
import { validateManifest } from "../shared/canvas/contract";
import { CH, MAX_COPY } from "../shared/ipc";
import { supportsWindow, type WindowWidget, type WidgetRequest } from "../shared/widget-window";
import { isClosePaneShortcut } from "./close-pane-shortcut";
import type { HubIpcBridge } from "./hub/hub-ipc-bridge";
import { ProfileStateStore } from "./profile-state-store";
import { WEB_PREFERENCES } from "./security";
import { WidgetViewManager, type WidgetViewManagerDeps } from "./widget-views";
import { readPlacements, visibleBounds, type Placement } from "./widget-window-state";

type Entry = {
  win: BrowserWindow;
  views: WidgetViewManager;
  profile: string;
  paneId: string;
  id: string;
  store: boolean;
  widget: WindowWidget;
  remember(): void;
};

export class WidgetWindows {
  readonly entries = new Map<number, Entry>();
  private readonly state: ProfileStateStore;
  private canvasListens = false;
  /** The last link clicked while no canvas listened: it opens once one does. */
  private heldLink: { entry: Entry; request: WidgetRequest } | null = null;

  constructor(private deps: {
    userData: string;
    profile(): string | null;
    app: { rendererFile: string; devServer?: string };
    hub: HubIpcBridge;
    views: Pick<WidgetViewManagerDeps, "fetchDoc" | "fetchBlobBytes" | "hub" | "preloadPath">;
    showMain(): void;
    /** Whether a shell in this window has the keyboard, with a key the app does not take from it. */
    shellKey?(sender: number, input: Electron.Input): boolean;
    dispatch(profile: string, paneId: string, request: WidgetRequest): void;
  }) {
    this.state = new ProfileStateStore(join(deps.userData, "widget-windows.json"));
  }

  switchProfile(profile: string | null) {
    for (const entry of this.entries.values()) {
      if (entry.profile === profile) continue;
      entry.remember();
      entry.win.destroy();
    }
    this.state.flush();
  }

  private saved(profile: string) {
    return readPlacements(this.state.get(profile));
  }

  /** The canvas asks right after it starts listening for widget requests. */
  ids(profile: string) {
    if (profile !== this.deps.profile()) return [];
    this.canvasListens = true;
    const held = this.heldLink;
    this.heldLink = null;
    if (held?.entry.profile === profile) this.deps.dispatch(profile, held.entry.paneId, held.request);
    return this.saved(profile).map((w) => w.paneId);
  }

  mainClosed() {
    this.canvasListens = false;
  }

  private save(profile: string, paneId: string, placement?: Placement) {
    const windows = this.saved(profile).filter((w) => w.paneId !== paneId);
    if (placement) windows.push(placement);
    this.state.set(profile, { version: 1, windows });
  }

  request(sender: number, request: WidgetRequest) {
    const entry = this.entries.get(sender);
    if (!entry || entry.profile !== this.deps.profile()) return;
    if (request?.type === "link" && typeof request.target === "string" && request.target.length <= MAX_COPY) {
      const { pane, newTab, altKey, userGesture, view } = request.options ?? {};
      const link: WidgetRequest = { type: "link", target: request.target, options: { pane, newTab, altKey, userGesture, view } };
      this.deps.showMain();
      if (this.canvasListens) this.deps.dispatch(entry.profile, entry.paneId, link);
      else this.heldLink = { entry, request: link };
    } else if (request?.type === "configure" && !entry.store && request.patch?.mode === "patch") {
      this.deps.dispatch(entry.profile, entry.paneId, { type: "configure", patch: { mode: "patch", config: request.patch.config } });
    } else if (request?.type === "removed" && entry.store) {
      this.deps.dispatch(entry.profile, entry.paneId, request);
      entry.win.close();
    }
  }

  sync(profile: string, paneId: string, widget: WindowWidget | null, open: boolean) {
    if (!profile || profile !== this.deps.profile() || typeof paneId !== "string" || !/^[\w-]{1,64}$/.test(paneId)) return;
    const existing = [...this.entries.values()].find((e) => e.profile === profile && e.paneId === paneId);
    const saved = this.saved(profile).find((w) => w.paneId === paneId);
    if (!open && !saved) return;
    if (!widget || !validateManifest(widget.manifest).ok || widget.pane?.paneId !== paneId || widget.pane.widgetId !== widget.manifest?.id ||
        !supportsWindow(widget.manifest) || (!open && saved?.widgetId !== widget.pane.widgetId)) {
      this.save(profile, paneId);
      existing?.win.destroy();
      return;
    }
    if (widget.theme !== "dark" && widget.theme !== "light") return;
    if (existing) {
      if (existing.widget.manifest.id !== widget.manifest.id || existing.widget.manifest.source !== widget.manifest.source) return;
      if (existing.store && existing.widget.theme !== widget.theme) existing.views.updateEnv(existing.id, { theme: widget.theme });
      existing.widget = widget;
      existing.win.setTitle(widget.manifest.title);
      this.send(existing);
      if (open) existing.win.show();
      return;
    }

    const store = widget.manifest.source === "store";
    const win = new BrowserWindow({
      width: 960, height: 680, minWidth: 480, minHeight: 300, show: false, autoHideMenuBar: true,
      ...(saved && visibleBounds(saved, screen.getAllDisplays(), screen.getPrimaryDisplay())),
      title: widget.manifest.title,
      webPreferences: {
        ...WEB_PREFERENCES, preload: join(import.meta.dirname, "../preload/index.cjs"),
        additionalArguments: store ? ["--widget-window", "--store-widget"] : ["--widget-window"],
      },
    });
    const contents = win.webContents;
    const owner = contents.id;
    const views = new WidgetViewManager({
      ...this.deps.views,
      emit: (ev) => { if (!contents.isDestroyed()) contents.send(CH.widgetEvent, ev); },
      onCloseActivePane: () => win.close(),
    });
    const remember = () => {
      if (win.isDestroyed() || !this.entries.has(owner)) return;
      const bounds = win.getNormalBounds();
      this.save(profile, paneId, {
        paneId, widgetId: widget.pane.widgetId, bounds,
        display: screen.getDisplayMatching(bounds).id, fullScreen: win.isFullScreen(),
      });
    };
    const entry = { win, views, profile, paneId, id: "window_" + randomUUID(), store, widget, remember };
    this.entries.set(owner, entry);
    views.attachWindow(win);
    const resume = this.deps.hub.attachWindow(owner, win);
    guardWindow(contents, win, (input) => !!this.deps.shellKey?.(owner, input));
    contents.on("did-finish-load", () => this.send(entry));
    win.once("ready-to-show", () => {
      win.show();
      resume();
      if (saved?.fullScreen) win.setFullScreen(true);
    });
    win.on("move", remember);
    win.on("resize", remember);
    win.on("enter-full-screen", remember);
    win.on("leave-full-screen", remember);
    if (!saved) remember();
    // App quit and profile changes destroy the window directly, preserving placement.
    win.on("close", () => {
      this.entries.delete(owner);
      this.save(profile, paneId);
    });
    win.once("closed", () => {
      this.entries.delete(owner);
      views.attachWindow(null);
      views.destroyAll();
    });
    const { devServer, rendererFile } = this.deps.app;
    void (devServer ? win.loadURL(devServer) : win.loadFile(rendererFile)).catch(() => {
      if (!win.isDestroyed()) win.destroy();
    });
  }

  private send(entry: Entry) {
    const { widget, win, id } = entry;
    win.webContents.send(CH.windowWidget, { ...widget, pane: { ...widget.pane, paneId: id } });
  }
}

function guardWindow(contents: WebContents, win: BrowserWindow, shellKey: (input: Electron.Input) => boolean) {
  contents.setWindowOpenHandler(() => ({ action: "deny" }));
  contents.on("will-navigate", (e) => e.preventDefault());
  contents.on("will-attach-webview", (e) => e.preventDefault());
  contents.on("page-title-updated", (e) => e.preventDefault());
  contents.on("before-input-event", (e, input) => {
    if (!isClosePaneShortcut(input) || shellKey(input)) return;
    e.preventDefault();
    if (!input.isAutoRepeat) win.close();
  });
}
