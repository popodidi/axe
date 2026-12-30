/**
 * Find in one native view, with Chromium's own search (`findInPage`), which
 * also marks the matches in its own colors. The field is in the pane's header
 * in the app window, so nothing here takes the keyboard while results arrive.
 */
import type { FindInView } from "../shared/ipc";

export interface FindContents {
  findInPage?(text: string, options?: { forward?: boolean; findNext?: boolean }): number;
  stopFindInPage?(action: "clearSelection"): void;
  focus?(): void;
  isDestroyed(): boolean;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
}

type Found = { requestId: number; activeMatchOrdinal: number; matches: number; finalUpdate: boolean };

export class ViewFind {
  /** Find is open on this view: ⌘G and Esc are find's (`isFindKey`). */
  open = false;
  private text = "";
  private asked = 0;

  constructor(
    private readonly wc: FindContents,
    report: (found: { current: number; total: number }) => void,
  ) {
    wc.on("found-in-page", (_e, result) => {
      const r = result as Found;
      // Counts grow until the last update; an older request's do not matter.
      if (!this.open || !this.text || r.requestId !== this.asked || !r.finalUpdate) return;
      report({ current: r.activeMatchOrdinal, total: r.matches });
    });
    // Another page in the same view: search it too.
    wc.on("did-stop-loading", () => this.open && this.text && this.ask(true));
  }

  private ask(first: boolean, forward = true): void {
    if (this.wc.isDestroyed()) return;
    // `findNext` starts a new search, whatever its name says (Electron's docs).
    this.asked = this.wc.findInPage?.(this.text, { forward, findNext: first }) ?? 0;
  }

  search({ text, step }: FindInView): void {
    this.open = true;
    const first = text !== this.text || step === 0;
    this.text = text;
    if (text) this.ask(first, step !== -1);
    else if (!this.wc.isDestroyed()) this.wc.stopFindInPage?.("clearSelection");
  }

  /** Every mark goes; the page stays where it is. */
  close(focus: boolean): void {
    this.open = false;
    this.text = "";
    if (this.wc.isDestroyed()) return;
    this.wc.stopFindInPage?.("clearSelection");
    if (focus) this.wc.focus?.();
  }
}
