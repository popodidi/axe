/** Keeps open what a described widget asks to read (its `reads`), for the client that draws it. */
import type { ViewSnapshot, ViewSpec } from "@axe-os/data-hub";
import type { WidgetData } from "./widget";

/** Reads one view live. `pause`: it is out of sight, so it keeps its data and asks for nothing. */
export type ReadView = (spec: ViewSpec, got: (snap: ViewSnapshot) => void) => { off: () => void; pause?: (paused: boolean) => void };

export class WidgetReads {
  private readonly open = new Map<string, { view: string; off: () => void; pause?: (paused: boolean) => void }>();
  private paused = false;

  /** `change` gets each step from the data so far to the next. */
  constructor(
    private readonly read: ReadView,
    private readonly change: (next: (data: WidgetData) => WidgetData) => void,
  ) {}

  /** Reads these by name and no others. A name whose view changed keeps its old data until the new arrives. */
  want(specs: Record<string, ViewSpec>): void {
    const gone = [...this.open.keys()].filter((name) => !(name in specs));
    for (const name of gone) {
      this.open.get(name)?.off();
      this.open.delete(name);
    }
    if (gone.length > 0) this.change((d) => Object.fromEntries(Object.entries(d).filter(([name]) => !gone.includes(name))));
    for (const [name, spec] of Object.entries(specs)) {
      const view = JSON.stringify(spec);
      const had = this.open.get(name);
      if (had?.view === view) continue;
      const sub = this.read(spec, (snap) => this.change((d) => ({ ...d, [name]: snap })));
      if (this.paused) sub.pause?.(true);
      this.open.set(name, { view, ...sub });
      had?.off();
    }
  }

  pause(paused: boolean): void {
    this.paused = paused;
    for (const v of this.open.values()) v.pause?.(paused);
  }

  close(): void {
    for (const v of this.open.values()) v.off();
    this.open.clear();
  }
}
