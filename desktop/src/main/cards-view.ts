/**
 * The native view of the cards at the top of the window (the notifications
 * offer, a required update; renderer: components/card-stack.tsx). Canvas web
 * pages and store widgets are `WebContentsView`s, which paint over the
 * window's page, so a card in the page cannot cover them. While such a pane
 * is open the renderer opens this one (`window.open` of `CARDS_FRAME`, an
 * `about:blank` of its own origin and process) and moves the cards' DOM into
 * it; Main only keeps it above the panes and places it.
 *
 * It has no preload, and IPC refuses its frame (`validSender`): the cards'
 * handlers run in the window's renderer. It loads and opens nothing.
 */
import { WebContentsView, type BrowserWindow, type NativeImage, type WebContents, type WindowOpenHandlerResponse } from "electron";
import type { BrowserBounds } from "../shared/browser";
import { CARDS_FRAME } from "../shared/ipc";
import { WEB_PREFERENCES } from "./security";

export class CardsView {
  private view: WebContentsView | null = null;
  private shown = false;

  constructor(
    private readonly win: BrowserWindow,
    private readonly deps: { onContents: (contents: WebContents) => void; onFocusedViewHidden: () => void },
  ) {
    // A reloaded or crashed renderer leaves its cards behind.
    win.webContents.on("did-navigate", () => this.close());
    win.webContents.on("render-process-gone", () => this.close());
  }

  /** The window's `setWindowOpenHandler`: the cards' view only. */
  open(details: { url: string; frameName: string }): WindowOpenHandlerResponse {
    if (details.frameName !== CARDS_FRAME || details.url !== "about:blank") return { action: "deny" };
    return {
      action: "allow",
      overrideBrowserWindowOptions: { webPreferences: { ...WEB_PREFERENCES } },
      createWindow: (options) => {
        this.close();
        // `webContents` (the opened window's own) comes with the options, untyped.
        const view = new WebContentsView(options as Electron.WebContentsViewConstructorOptions);
        view.setBackgroundColor("#00000000");
        view.setVisible(false);
        const contents = view.webContents;
        contents.setWindowOpenHandler(() => ({ action: "deny" }));
        contents.on("will-navigate", (e) => e.preventDefault());
        contents.once("destroyed", () => this.drop(view));
        this.deps.onContents(contents);
        this.view = view;
        this.win.contentView.addChildView(view);
        return contents;
      },
    };
  }

  /** Shows the view there, above every pane; null hides it. */
  place(bounds: BrowserBounds | null): void {
    const view = this.view;
    if (!view) return;
    if (bounds) {
      view.setBounds(bounds);
      this.shown = true;
      view.setVisible(true);
      this.raise();
      return;
    }
    const focused = this.shown && view.webContents.isFocused();
    this.shown = false;
    view.setVisible(false);
    if (focused) this.deps.onFocusedViewHidden();
  }

  /** The window's content view for the pane managers: a pane they attach goes under the cards. */
  readonly host = {
    addChildView: (view: unknown) => {
      this.win.contentView.addChildView(view as WebContentsView);
      this.raise();
    },
    removeChildView: (view: unknown) => this.win.contentView.removeChildView(view as WebContentsView),
  };

  isContents(contents: unknown): boolean {
    return !!this.view && this.view.webContents === contents;
  }

  /** For a remote control screenshot, while it shows. */
  capture(): { paneId: string; bounds: BrowserBounds; translucent: true; capturePage: () => Promise<NativeImage> }[] {
    const view = this.view;
    if (!view || !this.shown) return [];
    return [{ paneId: "", bounds: view.getBounds(), translucent: true, capturePage: () => view.webContents.capturePage() }];
  }

  /** Adding a child again moves it to the top. */
  private raise(): void {
    if (this.view && this.shown && this.win.contentView.children.at(-1) !== this.view) this.win.contentView.addChildView(this.view);
  }

  private close(): void {
    const view = this.view;
    if (!view) return;
    this.drop(view);
    if (!view.webContents.isDestroyed()) view.webContents.close();
  }

  private drop(view: WebContentsView): void {
    if (this.view !== view) return;
    this.view = null;
    this.shown = false;
    if (!this.win.isDestroyed()) this.win.contentView.removeChildView(view);
  }
}
