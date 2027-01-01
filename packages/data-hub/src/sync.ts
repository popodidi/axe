/**
 * Quiet sync state machine for `AxeDataHub`: decides when a drop or catch-up
 * is worth showing to the user (2 s for updating, 5 s for offline, at once for
 * blocked), so phone and Desktop behave identically.
 */
import type { HubClock, LinkState, LinkStatus, SyncPhase, SyncReason, SyncState } from "./types";

/** Show "Updating…" only after a catch-up or drop lasts this long. */
export const UPDATING_SHOW_MS = 2_000;
/** Show "Offline" only after a drop lasts this long. */
export const OFFLINE_SHOW_MS = 5_000;

function blockedReason(status: LinkStatus): SyncReason | undefined {
  if (status === "unauthorized") return "signed_out";
  if (status === "client_too_old") return "update_app";
  if (status === "server_too_old" || status === "use_stable") return "update_server";
  return undefined;
}

function sameSync(a: SyncState, b: SyncState): boolean {
  return (
    a.phase === b.phase &&
    a.updatedAt === b.updatedAt &&
    a.waiting === b.waiting &&
    a.nextTryAt === b.nextTryAt &&
    a.reason === b.reason
  );
}

export class SyncTracker {
  private readonly clock: HubClock;
  private readonly onChange: (state: SyncState) => void;
  private linkStatus: LinkStatus;
  private nextTryAt: number | null = null;
  private updatedAt: number | null = null;
  private waiting = 0;
  private paused = false;
  private refreshing = 0;
  private disconnectedSince: number | null = null;
  private updatingSince: number | null = null;
  private timer: unknown = null;
  private state: SyncState;

  constructor(clock: HubClock, initiallyConnected: boolean, onChange: (state: SyncState) => void) {
    this.clock = clock;
    this.onChange = onChange;
    this.linkStatus = initiallyConnected ? "connected" : "connecting";
    this.state = {
      phase: "live",
      updatedAt: null,
      waiting: 0,
      nextTryAt: null,
    };
  }

  get current(): SyncState {
    return this.state;
  }

  get isBlocked(): boolean {
    return blockedReason(this.linkStatus) !== undefined;
  }

  get isOffline(): boolean {
    return this.state.phase === "offline";
  }

  onLinkState(s: LinkState): void {
    const prev = this.linkStatus;
    this.linkStatus = s.status;
    this.nextTryAt = s.nextTryAt ?? null;
    const now = this.clock.now();

    if (blockedReason(s.status)) {
      this.disconnectedSince = null;
      this.updatingSince = null;
      this.recompute();
      return;
    }

    if (s.status === "connected") {
      // Carry the drop start into catch-up so a 2.5 s drop does not flash live during resync.
      if (this.refreshing > 0 && this.updatingSince === null) {
        this.updatingSince = this.disconnectedSince ?? now;
      }
      this.disconnectedSince = null;
      if (this.refreshing === 0 && prev !== "connected") {
        this.updatingSince = null;
        this.updatedAt = Math.max(this.updatedAt ?? 0, now);
      }
      this.recompute();
      return;
    }

    // connecting / reconnecting / offline
    if (!this.paused && this.disconnectedSince === null) {
      this.disconnectedSince = now;
    }
    this.recompute();
  }

  onRefreshing(count: number): void {
    const next = Math.max(0, count);
    const was = this.refreshing;
    this.refreshing = next;
    const now = this.clock.now();

    if (this.linkStatus === "connected") {
      if (next > 0 && this.updatingSince === null) {
        this.updatingSince = now;
      } else if (next === 0) {
        this.updatingSince = null;
        if (was > 0) this.updatedAt = Math.max(this.updatedAt ?? 0, now);
      }
    }
    this.recompute();
  }

  onDataUpdated(at: number): void {
    if (at <= 0) return;
    if (this.updatedAt !== null && at <= this.updatedAt) return;
    this.updatedAt = at;
    this.recompute();
  }

  setWaiting(count: number): void {
    const next = Math.max(0, count);
    if (next === this.waiting) return;
    this.waiting = next;
    this.recompute();
  }

  setPaused(paused: boolean): void {
    if (paused === this.paused) return;
    this.paused = paused;
    if (paused) {
      this.clearTimer();
      this.disconnectedSince = null;
      this.updatingSince = null;
    } else if (this.linkStatus !== "connected" && !this.isBlocked) {
      this.disconnectedSince = this.clock.now();
    }
    this.recompute();
  }

  reset(initiallyConnected: boolean): void {
    this.clearTimer();
    this.linkStatus = initiallyConnected ? "connected" : "connecting";
    this.nextTryAt = null;
    this.updatedAt = null;
    this.refreshing = 0;
    this.disconnectedSince = null;
    this.updatingSince = null;
    this.recompute();
  }

  dispose(): void {
    this.clearTimer();
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      this.clock.clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private arm(ms: number): void {
    this.clearTimer();
    const delay = Math.min(OFFLINE_SHOW_MS, Math.max(1, ms));
    this.timer = this.clock.setTimeout(() => {
      this.timer = null;
      this.recompute();
    }, delay);
  }

  private recompute(): void {
    this.clearTimer();
    const now = this.clock.now();
    const reason = blockedReason(this.linkStatus);
    let phase: SyncPhase = "live";
    let nextTryAt: number | null = this.nextTryAt;

    if (reason) {
      phase = "blocked";
      nextTryAt = null;
    } else if (this.paused) {
      phase = "live";
      nextTryAt = null;
    } else if (this.linkStatus === "connected") {
      nextTryAt = null;
      if (this.refreshing > 0) {
        if (this.updatingSince === null || now < this.updatingSince) this.updatingSince = now;
        const elapsed = now - this.updatingSince;
        if (this.state.phase === "offline" || elapsed >= UPDATING_SHOW_MS) {
          phase = "updating";
        } else {
          phase = "live";
          this.arm(UPDATING_SHOW_MS - elapsed);
        }
      } else {
        phase = "live";
      }
    } else {
      if (this.disconnectedSince === null || now < this.disconnectedSince) this.disconnectedSince = now;
      const elapsed = now - this.disconnectedSince;
      if (elapsed >= OFFLINE_SHOW_MS) {
        phase = "offline";
      } else if (elapsed >= UPDATING_SHOW_MS) {
        phase = "updating";
        this.arm(OFFLINE_SHOW_MS - elapsed);
      } else {
        phase = "live";
        this.arm(UPDATING_SHOW_MS - elapsed);
      }
    }

    const next: SyncState = {
      phase,
      updatedAt: this.updatedAt,
      waiting: this.waiting,
      nextTryAt,
      ...(reason ? { reason } : {}),
    };
    if (!sameSync(this.state, next)) {
      this.state = next;
      this.onChange(next);
    }
  }
}
