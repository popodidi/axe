/**
 * The shells of the Terminal panes. Main owns them, so a hidden tab, a moved
 * pane and a pane in its own window all show the same one; a pane that is
 * closed ends its shell. Only a user's `start` makes one.
 */
import { randomUUID } from "node:crypto";
import { sameSource, type TerminalCall, type TerminalEnd, type TerminalNews, type TerminalSize, type TerminalSource } from "../../shared/terminal";
import { Replay } from "./replay";
import type { TerminalTransport, TransportEvents } from "./transport";

/** A window showing a pane. */
export type Viewer = { id: number; send(news: TerminalNews): void };

export type OpenTransport = (source: TerminalSource, owner: boolean, size: TerminalSize, on: TransportEvents) => TerminalTransport;

/** A view this far behind makes the shell wait, until it is nearly level again. */
const BEHIND_MAX = 512 * 1024;
const BEHIND_LOW = 128 * 1024;

type View = { viewer: Viewer; size: TerminalSize | null; behind: number };
type Session = {
  id: string;
  source: TerminalSource;
  owner: boolean;
  transport: TerminalTransport;
  replay: Replay;
  size: TerminalSize;
  end: TerminalEnd | null;
  paused: boolean;
};
type Pane = {
  views: Map<number, View>;
  /** The view that types, and whose size the shell has: the last one used. */
  lead: number | null;
  session: Session | null;
};

export class TerminalManager {
  private readonly panes = new Map<string, Pane>();
  private focused: { key: string; viewer: number } | null = null;

  constructor(private readonly open: OpenTransport) {}

  /** `key`: the profile and its pane (`terminalKey`). */
  call(key: string, viewer: Viewer, call: TerminalCall): void {
    if (call.op === "focus") {
      if (call.on) this.focused = { key, viewer: viewer.id };
      else if (this.focused?.key === key && this.focused.viewer === viewer.id) this.focused = null;
    }
    const pane = this.panes.get(key);
    const view = pane?.views.get(viewer.id);
    if (call.op === "attach") return this.attach(key, viewer, call.size);
    if (!pane || !view) return;
    const session = pane.session;
    switch (call.op) {
      case "detach":
        this.drop(pane, viewer.id);
        break;
      case "start":
        view.size = call.size;
        // A second click, or one in a window that did not see the last session.
        if ((session?.id ?? null) !== call.after) this.show(pane, view);
        else this.start(pane, call);
        this.follow(pane, viewer.id);
        break;
      case "write":
        // A terminal answers a program's questions by itself: one of the views does.
        if (pane.lead === viewer.id && session?.id === call.to && !session.end) session.transport.write(call.data);
        break;
      case "resize":
        view.size = call.size;
        if (pane.lead === null || pane.lead === viewer.id) this.follow(pane, viewer.id);
        break;
      case "drawn":
        view.behind = Math.max(0, view.behind - call.bytes);
        this.flow(pane);
        break;
      case "focus":
        if (call.on) this.follow(pane, viewer.id);
        break;
    }
  }

  /** Whether `viewer` has a running shell under its keyboard. */
  hasKeyboard(viewer: number): boolean {
    if (this.focused?.viewer !== viewer) return false;
    const session = this.panes.get(this.focused.key)?.session;
    return !!session && !session.end;
  }

  /** The window is gone or loads anew. */
  forget(viewer: number): void {
    if (this.focused?.viewer === viewer) this.focused = null;
    for (const pane of this.panes.values()) this.drop(pane, viewer);
  }

  /** Ends the shells of a profile's panes that are no longer on its canvas. */
  reconcile(profile: string, open: ReadonlySet<string>): void {
    for (const [key, pane] of this.panes) {
      if (!key.startsWith(`${profile}/`) || open.has(key.slice(profile.length + 1))) continue;
      this.panes.delete(key);
      if (pane.session && !pane.session.end) pane.session.transport.close();
    }
  }

  closeAll(): void {
    for (const { session } of this.panes.values()) if (session && !session.end) session.transport.close();
    this.panes.clear();
  }

  private attach(key: string, viewer: Viewer, size: TerminalSize | null): void {
    let pane = this.panes.get(key);
    if (!pane) this.panes.set(key, (pane = { views: new Map(), lead: null, session: null }));
    const view: View = { viewer, size, behind: 0 };
    pane.views.set(viewer.id, view);
    this.show(pane, view);
    if (size) this.follow(pane, viewer.id);
  }

  private drop(pane: Pane, viewer: number): void {
    pane.views.delete(viewer);
    if (pane.lead === viewer) {
      pane.lead = null;
      const next = [...pane.views].find(([, v]) => v.size);
      if (next) this.follow(pane, next[0]);
    }
    this.flow(pane);
  }

  private start(pane: Pane, { source, owner, size }: Extract<TerminalCall, { op: "start" }>): void {
    const before = pane.session;
    if (before && !before.end) before.transport.close();
    let said = false;
    // A late word from the session before is nobody's.
    const current = () => pane.session === session;
    const session: Session = {
      id: randomUUID(),
      source,
      owner,
      replay: new Replay(),
      size,
      end: null,
      paused: false,
      transport: this.open(source, owner, size, {
        data: (data) => {
          if (!current()) return;
          said = true;
          session.replay.push(data);
          for (const v of pane.views.values()) {
            v.behind += data.byteLength;
            v.viewer.send({ type: "data", data });
          }
          this.flow(pane);
        },
        end: (end) => {
          if (!current()) return;
          session.end = end;
          // No shell to be had there again: what the last one showed stays.
          if (!said && end.message && before && sameSource(before.source, source)) {
            session.replay = before.replay;
            for (const v of pane.views.values()) this.show(pane, v);
            return;
          }
          for (const v of pane.views.values()) v.viewer.send({ type: "end", end });
        },
      }),
    };
    pane.session = session;
    for (const v of pane.views.values()) this.show(pane, v);
  }

  private show(pane: Pane, view: View): void {
    const s = pane.session;
    const data = s?.replay.bytes() ?? new Uint8Array();
    view.behind = data.byteLength;
    view.viewer.send({ type: "screen", screen: s && { sessionId: s.id, source: s.source, owner: s.owner, ...s.size, data, end: s.end } });
  }

  private follow(pane: Pane, viewer: number): void {
    pane.lead = viewer;
    const size = pane.views.get(viewer)?.size;
    const s = pane.session;
    if (!size || !s || (size.cols === s.size.cols && size.rows === s.size.rows)) return;
    s.size = size;
    if (!s.end) s.transport.resize(size);
    for (const v of pane.views.values()) v.viewer.send({ type: "size", size });
  }

  private flow(pane: Pane): void {
    const s = pane.session;
    if (!s) return;
    const behind = Math.max(0, ...[...pane.views.values()].map((v) => v.behind));
    if (!s.paused && behind > BEHIND_MAX) {
      s.paused = true;
      s.transport.pause();
    } else if (s.paused && behind < BEHIND_LOW) {
      s.paused = false;
      s.transport.resume();
    }
  }
}
