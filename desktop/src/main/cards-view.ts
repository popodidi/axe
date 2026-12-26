/**
 * The native views of what lies above the canvas's panes: the cards at the
 * top of the window (the notifications offer, a required update), a bot's
 * question and what it points at. Canvas web pages and store widgets are
 * `WebContentsView`s, which paint over the window's page, so nothing in the
 * page can cover them. While such a pane is open the renderer opens one of
 * these for each (`window.open` of a `CARDS_FRAMES` name, an `about:blank`
 * of its own origin and process) and moves the DOM into it
 * (renderer/components/above-panes.tsx); Main only keeps them above the
 * panes, in the frames' order, and places them.
 *
 * They have no preload, and IPC refuses their frames (`validSender`): the
 * handlers run in the window's renderer. They load and open nothing.
 */
import { WebContentsView, type BrowserWindow, type NativeImage, type WebContents, type WindowOpenHandlerResponse } from "electron";
import type { BrowserBounds } from "../shared/browser";
import { CARDS_FRAMES, type CardsFrame } from "../shared/ipc";
import { WEB_PREFERENCES } from "./security";

type Open = { view: WebContentsView; shown: boolean };

export class CardsView {
  private views = new Map<CardsFrame, Open>();

  constructor(
    private readonly win: BrowserWindow,
    private readonly deps: { onContents: (contents: WebContents) => void; onFocusedViewHidden: () => void },
  ) {
    // A reloaded or crashed renderer leaves its cards behind.
    win.webContents.on("did-navigate", () => this.closeAll());
    win.webContents.on("render-process-gone", () => this.closeAll());
  }

  /** The window's `setWindowOpenHandler`: these views only. */
  open(details: { url: string; frameName: string }): WindowOpenHandlerResponse {
    const frame = CARDS_FRAMES.find((f) => f === details.frameName);
    if (!frame || details.url !== "about:blank") return { action: "deny" };
    return {
      action: "allow",
      overrideBrowserWindowOptions: { webPreferences: { ...WEB_PREFERENCES } },
      createWindow: (options) => {
        this.close(frame);
        // `webContents` (the opened window's own) comes with the options, untyped.
        const view = new WebContentsView(options as Electron.WebContentsViewConstructorOptions);
        view.setBackgroundColor("#00000000");
        view.setVisible(false);
        const contents = view.webContents;
        contents.setWindowOpenHandler(() => ({ action: "deny" }));
        contents.on("will-navigate", (e) => e.preventDefault());
        contents.once("destroyed", () => this.drop(frame, view));
        this.deps.onContents(contents);
        this.views.set(frame, { view, shown: false });
        this.win.contentView.addChildView(view);
        return contents;
      },
    };
  }

  /** Shows the view there, above every pane; null hides it. */
  place(frame: CardsFrame, bounds: BrowserBounds | null): void {
    const o = this.views.get(frame);
    if (!o) return;
    if (bounds) {
      o.view.setBounds(bounds);
      o.shown = true;
      o.view.setVisible(true);
      this.raise();
      return;
    }
    const focused = o.shown && o.view.webContents.isFocused();
    o.shown = false;
    o.view.setVisible(false);
    if (focused) this.deps.onFocusedViewHidden();
  }

  /** The window's content view for the pane managers: a pane they attach goes under these. */
  readonly host = {
    addChildView: (view: unknown) => {
      this.win.contentView.addChildView(view as WebContentsView);
      this.raise();
    },
    removeChildView: (view: unknown) => this.win.contentView.removeChildView(view as WebContentsView),
  };

  isContents(contents: unknown): boolean {
    return [...this.views.values()].some((o) => o.view.webContents === contents);
  }

  /** For a remote control screenshot, while they show. */
  capture(): { paneId: string; bounds: BrowserBounds; translucent: true; capturePage: () => Promise<NativeImage> }[] {
    return this.shown().map((view) => ({ paneId: "", bounds: view.getBounds(), translucent: true, capturePage: () => view.webContents.capturePage() }));
  }

  /** The views on screen, lowest first. */
  private shown(): WebContentsView[] {
    return CARDS_FRAMES.map((f) => this.views.get(f)).flatMap((o) => (o?.shown ? [o.view] : []));
  }

  /** Adding a child again moves it to the top. */
  private raise(): void {
    const want = this.shown();
    const top = this.win.contentView.children.slice(-want.length);
    if (want.length && want.some((v, i) => top[i] !== v)) for (const v of want) this.win.contentView.addChildView(v);
  }

  private closeAll(): void {
    for (const f of [...this.views.keys()]) this.close(f);
  }

  private close(frame: CardsFrame): void {
    const view = this.views.get(frame)?.view;
    if (!view) return;
    this.drop(frame, view);
    if (!view.webContents.isDestroyed()) view.webContents.close();
  }

  private drop(frame: CardsFrame, view: WebContentsView): void {
    if (this.views.get(frame)?.view !== view) return;
    this.views.delete(frame);
    if (!this.win.isDestroyed()) this.win.contentView.removeChildView(view);
  }
}
