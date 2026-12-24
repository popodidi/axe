/**
 * Where a notification click goes in the window. Main holds the newest
 * click until the window takes it, so a click survives a window that is
 * closed, hidden or still loading, or a connection that is not ready yet,
 * and opens once:
 *
 * - `open` shows the window and nudges it (`onOpenTarget`).
 * - The window takes the target when nudged, when it has mounted the
 *   profile and when it connects. A chat opens at once, as its list is
 *   already there; anything else waits for the connection.
 * - A target belongs to the profile it was clicked on: after a switch it is
 *   dropped, never opened against another server.
 */
import type { OpenTarget } from "../../shared/ipc";

export type OpenTargetDeps = {
  /** The active profile. */
  profileId(): string | null;
  connected(): boolean;
  showWindow(): void;
  /** Tells the window there is a target to take. */
  nudge(): void;
};

export class OpenTargets {
  private pending: { target: OpenTarget; profileId: string | null } | null = null;

  constructor(private readonly d: OpenTargetDeps) {}

  /** Shows the window and opens `target` there; null: just the window. */
  open(target: OpenTarget | null) {
    this.pending = target && { target, profileId: this.d.profileId() };
    this.d.showWindow();
    if (target) this.d.nudge();
  }

  /** The target for the window showing `profileId`, once; null while it waits. */
  take(profileId: string, connected: boolean): OpenTarget | null {
    const p = this.pending;
    if (!p) return null;
    const active = this.d.profileId();
    if (p.profileId !== active) {
      this.pending = null;
      return null;
    }
    if (profileId !== active) return null;
    if (p.target.kind === "ref" && !(connected && this.d.connected())) return null;
    this.pending = null;
    return p.target;
  }
}
