/**
 * Panes opened, closed and visible, by type, from the canvas layout the window
 * saves on every change (`axe:set-workspace`). Only the widget's type and
 * which tab is active are read; a store widget is `custom` whatever its name.
 */
import { BUNDLED_PRESETS } from "../../shared/canvas/presets";
import type { Recorder } from "./recorder";

const TYPES = new Map<unknown, string>(BUNDLED_PRESETS.map((p) => [p.id, p.id.replace(/^axe\./, "")]));

type Pane = { pane: string; shownAt: number | null };
type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {});

export class Panes {
  private panes = new Map<string, Pane>();
  private active = new Set<string>();
  private windowShown = true;

  constructor(private readonly recorder: Recorder, private readonly now: () => number = Date.now) {}

  /** The layout now. `loaded`: it was restored (start, another profile), so its panes were not just opened. */
  layout(state: unknown, loaded = false) {
    const tabs = Array.isArray(obj(state).tabs) ? (obj(state).tabs as unknown[]).map(obj) : [];
    const next = new Map<string, string>();
    this.active = new Set();
    for (const t of tabs) {
      const panes = Object.entries(obj(t.panes));
      for (const [id, p] of panes) next.set(id, TYPES.get(obj(p).widgetId) ?? "custom");
      // A zoomed pane covers the others of its tab.
      const zoomed = typeof t.zoomedPaneId === "string" ? t.zoomedPaneId : null;
      if (t.id === obj(state).activeTabId) for (const [id] of panes) if (!zoomed || id === zoomed) this.active.add(id);
    }
    for (const [id, p] of this.panes) {
      if (next.get(id) === p.pane) continue;
      this.show(p, false);
      this.panes.delete(id);
      if (!loaded) this.see(p, "closed");
    }
    for (const [id, pane] of next) {
      if (this.panes.has(id)) continue;
      const p = { pane, shownAt: null };
      this.panes.set(id, p);
      if (!loaded) this.see(p, "opened");
    }
    this.update();
  }

  /** The window was shown or hidden (minimized too). */
  window(shown: boolean) {
    this.windowShown = shown;
    this.update();
  }

  private update() {
    for (const [id, p] of this.panes) this.show(p, this.windowShown && this.active.has(id));
  }

  private show(p: Pane, shown: boolean) {
    if (shown === (p.shownAt !== null)) return;
    const ms = p.shownAt === null ? 0 : this.now() - p.shownAt;
    p.shownAt = shown ? this.now() : null;
    this.see(p, shown ? "shown" : "hidden", ms);
  }

  private see(p: Pane, change: string, ms = 0) {
    this.recorder.see("pane", { pane: p.pane, change }, {}, { ms, waits: true });
  }
}
