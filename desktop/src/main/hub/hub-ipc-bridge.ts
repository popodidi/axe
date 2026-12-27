/**
 * `HubIpcBridge`: Main-process IPC adapter over `AxeDataHub`.
 *
 * - Per-`WebContents` subscription ownership: a renderer may only unsubscribe
 *   or resync its own `subId`s.
 * - Automatic cleanup on `WebContents` `destroyed` and top-level
 *   `did-start-navigation` (reload/crash safety, no lease polling).
 * - Per-`subId` 32 ms coalescing (`FLUSH_MS`): flushes immediately when idle
 *   and coalesces bursts at 32 ms; bounded by view size, never event rate.
 * - Paused subscriptions (a pane out of sight) and every subscription of a
 *   hidden or minimized window: no `hub:patch`, and the hub makes no request for
 *   them (`setPaused`). When shown again each gets the last data the hub holds
 *   as one fresh `snapshot`, then at most one catch-up load.
 */
import {
  computePatch,
  type AxeDataHub,
  type HubAction,
  type HubActionResult,
  type HubClock,
  type TouchScope,
  type ViewPatch,
  type ViewSnapshot,
  type ViewSpec,
} from "@axe-os/data-hub";
import { CH, type Result } from "../../shared/ipc";

/** Burst coalescing interval in ms. */
export const FLUSH_MS = 32;

const realClock: HubClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

/** Minimal `Electron.WebContents` surface needed by the bridge (easy to mock in tests). */
export type WebContentsLike = {
  id: number;
  isDestroyed(): boolean;
  send(channel: string, payload: unknown): void;
  once(event: "destroyed", listener: () => void): void;
  on(event: "did-start-navigation", listener: (e: unknown, url?: string, isInPlace?: boolean, isMainFrame?: boolean) => void): void;
  removeListener?(event: "did-start-navigation", listener: (e: unknown, url?: string, isInPlace?: boolean, isMainFrame?: boolean) => void): void;
};

/** Minimal `Electron.BrowserWindow` surface for hidden-window suspension/recovery. */
export type WindowLike = {
  isVisible(): boolean;
  isMinimized(): boolean;
  isDestroyed(): boolean;
  on(event: "hide" | "minimize" | "show" | "restore" | "focus" | "closed", listener: () => void): void;
};

type SubEntry = {
  subId: string;
  ownerId: number;
  sender: WebContentsLike;
  spec: ViewSpec;
  hubUnsub: () => void;
  hubSetPaused: (paused: boolean) => void;
  lastSentRev: number;
  lastSentSnapshot: ViewSnapshot;
  latestRev: number;
  latestSnapshot: ViewSnapshot;
  dirty: boolean;
  forceSnapshot: boolean;
  paused: boolean;
  lastFlushAt: number;
  flushTimer: unknown;
};

export type HubIpcBridgeOptions = {
  hub: AxeDataHub;
  clock?: HubClock;
  flushMs?: number;
  trace?: (channel: string, payload: unknown) => void;
  /** The window of `ownerId` was hidden or minimized (`true`), or shown again. */
  onSuspended?: (ownerId: number, suspended: boolean) => void;
};

export class HubIpcBridge {
  private readonly hub: AxeDataHub;
  private readonly clock: HubClock;
  private readonly flushMs: number;
  private readonly trace?: (channel: string, payload: unknown) => void;
  private readonly onSuspended?: (ownerId: number, suspended: boolean) => void;

  private nextSubSeq = 1;
  private subs = new Map<string, SubEntry>();
  private byOwner = new Map<number, Set<string>>();
  private ownerCleanups = new Map<number, () => void>();
  private suspended = new Set<number>();

  constructor(opts: HubIpcBridgeOptions) {
    this.hub = opts.hub;
    this.clock = opts.clock ?? realClock;
    this.flushMs = opts.flushMs ?? FLUSH_MS;
    this.trace = opts.trace;
    this.onSuspended = opts.onSuspended;
  }

  get activeSubscriptionCount(): number {
    return this.subs.size;
  }

  isSuspended(ownerId: number): boolean {
    return this.suspended.has(ownerId);
  }

  /** Attaches visibility/focus lifecycle listeners for a BrowserWindow's WebContents. */
  attachWindow(ownerId: number, win: WindowLike): () => void {
    if (!win.isVisible() || win.isMinimized()) {
      this.suspended.add(ownerId);
      this.onSuspended?.(ownerId, true);
    }
    const suspend = () => {
      if (!this.suspended.has(ownerId)) {
        this.suspended.add(ownerId);
        this.onSuspended?.(ownerId, true);
      }
      const ids = this.byOwner.get(ownerId);
      if (!ids) return;
      for (const subId of ids) {
        const sub = this.subs.get(subId);
        if (sub && sub.flushTimer !== null) {
          this.clock.clearTimeout(sub.flushTimer);
          sub.flushTimer = null;
        }
        sub?.hubSetPaused(true);
      }
    };
    const resume = (alwaysTouch: boolean) => {
      if (win.isDestroyed()) return;
      const wasSuspended = this.suspended.delete(ownerId);
      if (wasSuspended) {
        const ids = this.byOwner.get(ownerId);
        if (ids) {
          for (const subId of ids) {
            const sub = this.subs.get(subId);
            if (!sub) continue;
            if (sub.latestRev > sub.lastSentRev) {
              sub.dirty = true;
              sub.forceSnapshot = true;
              this.flushSub(sub);
            }
            sub.hubSetPaused(sub.paused);
          }
        }
        this.onSuspended?.(ownerId, false);
      }
      if (wasSuspended || alwaysTouch) {
        this.hub.touch("subscribed");
      }
    };
    win.on("hide", suspend);
    win.on("minimize", suspend);
    win.on("show", () => resume(true));
    win.on("restore", () => resume(true));
    win.on("focus", () => resume(true));
    win.on("closed", () => {
      this.suspended.delete(ownerId);
      this.cleanupOwner(ownerId);
    });
    // macOS can show a background window without delivering show or focus.
    return () => {
      if (win.isVisible() && !win.isMinimized()) resume(false);
    };
  }

  /** Registers a bounded view subscription owned by `sender`. */
  subscribe(sender: WebContentsLike, spec: ViewSpec): Result<{ subId: string; rev: number; snapshot: ViewSnapshot }> {
    if (sender.isDestroyed()) {
      return { ok: false, status: 410, error: "sender destroyed" };
    }
    const ownerId = sender.id;
    const subId = `sub_${ownerId}_${this.nextSubSeq++}`;
    this.ensureOwnerLifecycle(sender);

    let entry: SubEntry | null = null;
    const { snapshot, rev, unsubscribe, setPaused } = this.hub.subscribe(spec, (nextSnapshot, nextRev) => {
      if (entry) this.onHubUpdate(entry, nextSnapshot, nextRev);
    });

    entry = {
      subId,
      ownerId,
      sender,
      spec,
      hubUnsub: unsubscribe,
      hubSetPaused: setPaused,
      lastSentRev: rev,
      lastSentSnapshot: snapshot,
      latestRev: rev,
      latestSnapshot: snapshot,
      dirty: false,
      forceSnapshot: false,
      paused: false,
      lastFlushAt: -Infinity,
      flushTimer: null,
    };

    this.subs.set(subId, entry);
    let owned = this.byOwner.get(ownerId);
    if (!owned) {
      owned = new Set();
      this.byOwner.set(ownerId, owned);
    }
    owned.add(subId);
    // Its first load is already on its way: a window still opening has data when shown.
    if (this.suspended.has(ownerId)) setPaused(true);

    return { ok: true, value: { subId, rev, snapshot } };
  }

  /** Removes a subscription if and only if it belongs to `ownerId`. */
  unsubscribe(ownerId: number, subId: string): boolean {
    const sub = this.subs.get(subId);
    if (!sub || sub.ownerId !== ownerId) return false;
    this.removeSub(sub);
    return true;
  }

  /** Pauses or resumes one subscription (a pane out of sight): its patches and its requests. */
  setPaused(ownerId: number, subId: string, paused: boolean): boolean {
    const sub = this.subs.get(subId);
    if (!sub || sub.ownerId !== ownerId) return false;
    if (sub.paused === paused) return true;
    sub.paused = paused;
    if (paused) {
      if (sub.flushTimer !== null) {
        this.clock.clearTimeout(sub.flushTimer);
        sub.flushTimer = null;
      }
      sub.hubSetPaused(true);
      return true;
    }
    if (this.suspended.has(sub.ownerId)) return true;
    if (sub.dirty) {
      sub.forceSnapshot = true;
      this.flushSub(sub);
    }
    sub.hubSetPaused(false);
    return true;
  }

  /** Returns a fresh full snapshot for a subscription owned by `ownerId` (sequence gap recovery). */
  resync(ownerId: number, subId: string): Result<{ rev: number; snapshot: ViewSnapshot }> {
    const sub = this.subs.get(subId);
    if (!sub || sub.ownerId !== ownerId) {
      return { ok: false, status: 404, error: `unknown subscription ${subId}` };
    }
    if (sub.flushTimer !== null) {
      this.clock.clearTimeout(sub.flushTimer);
      sub.flushTimer = null;
    }
    sub.lastSentRev = sub.latestRev;
    sub.lastSentSnapshot = sub.latestSnapshot;
    sub.dirty = false;
    sub.forceSnapshot = false;
    sub.lastFlushAt = this.clock.now();
    return { ok: true, value: { rev: sub.latestRev, snapshot: sub.latestSnapshot } };
  }

  /** Routes a UI touch trigger into the hub's freshness/debounce gate. */
  touch(scope: TouchScope, opts?: { force?: boolean }): void {
    this.hub.touch(scope, opts);
  }

  refreshDocComments(path: string): void {
    this.hub.refreshDocComments(path);
  }

  /** Executes a typed write or pagination action through the hub. */
  action<A extends HubAction>(action: A): Promise<HubActionResult<A>> {
    return this.hub.action(action);
  }

  /** Releases all subscriptions owned by `ownerId` (on reload, navigation, or destruction). */
  cleanupOwner(ownerId: number): void {
    const ids = this.byOwner.get(ownerId);
    if (ids) {
      for (const subId of [...ids]) {
        const sub = this.subs.get(subId);
        if (sub) this.removeSub(sub);
      }
      this.byOwner.delete(ownerId);
    }
    const cleanup = this.ownerCleanups.get(ownerId);
    if (cleanup) {
      this.ownerCleanups.delete(ownerId);
      cleanup();
    }
  }

  /** Disposes all subscriptions and pending timers. */
  dispose(): void {
    for (const ownerId of [...this.byOwner.keys()]) {
      this.cleanupOwner(ownerId);
    }
    this.suspended.clear();
  }

  private ensureOwnerLifecycle(sender: WebContentsLike): void {
    if (this.ownerCleanups.has(sender.id)) return;
    const ownerId = sender.id;
    const onNav = (_e: unknown, _url?: string, isInPlace?: boolean, isMainFrame?: boolean) => {
      if (isInPlace === true || isMainFrame === false) return;
      this.cleanupOwner(ownerId);
    };
    const onDestroyed = () => {
      this.suspended.delete(ownerId);
      this.cleanupOwner(ownerId);
    };
    sender.on("did-start-navigation", onNav);
    sender.once("destroyed", onDestroyed);
    this.ownerCleanups.set(ownerId, () => {
      if (!sender.isDestroyed()) {
        sender.removeListener?.("did-start-navigation", onNav);
      }
    });
  }

  private removeSub(sub: SubEntry): void {
    if (sub.flushTimer !== null) {
      this.clock.clearTimeout(sub.flushTimer);
      sub.flushTimer = null;
    }
    this.subs.delete(sub.subId);
    const owned = this.byOwner.get(sub.ownerId);
    if (owned) {
      owned.delete(sub.subId);
      if (owned.size === 0) this.byOwner.delete(sub.ownerId);
    }
    sub.hubUnsub();
  }

  private onHubUpdate(sub: SubEntry, snapshot: ViewSnapshot, rev: number): void {
    if (sub.sender.isDestroyed()) {
      this.cleanupOwner(sub.ownerId);
      return;
    }
    sub.latestRev = rev;
    sub.latestSnapshot = snapshot;
    sub.dirty = true;

    if (this.suspended.has(sub.ownerId) || sub.paused) return;

    const now = this.clock.now();
    if (sub.flushTimer === null && (this.flushMs <= 0 || now - sub.lastFlushAt >= this.flushMs)) {
      this.flushSub(sub);
      return;
    }
    if (sub.flushTimer === null) {
      const delay = Math.max(1, this.flushMs - (now - sub.lastFlushAt));
      sub.flushTimer = this.clock.setTimeout(() => {
        sub.flushTimer = null;
        this.flushSub(sub);
      }, delay);
    }
  }

  private flushSub(sub: SubEntry): void {
    if (!sub.dirty || !this.subs.has(sub.subId)) return;
    if (sub.sender.isDestroyed()) {
      this.cleanupOwner(sub.ownerId);
      return;
    }
    if (this.suspended.has(sub.ownerId) || sub.paused) return;

    const patch: ViewPatch = computePatch(
      sub.subId,
      sub.lastSentRev,
      sub.latestRev,
      sub.forceSnapshot ? null : sub.lastSentSnapshot,
      sub.latestSnapshot,
    );
    sub.lastSentRev = sub.latestRev;
    sub.lastSentSnapshot = sub.latestSnapshot;
    sub.dirty = false;
    sub.forceSnapshot = false;
    sub.lastFlushAt = this.clock.now();

    this.trace?.(CH.hubPatch, patch);
    sub.sender.send(CH.hubPatch, patch);
  }
}
