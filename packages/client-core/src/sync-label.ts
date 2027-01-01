/**
 * Shared sync state wording for phone and Desktop so both apps show the same
 * quiet status text and countdowns.
 */
import type { SyncState } from "@axe-os/data-hub";

/** "just now", "14m ago", "2h ago", "3d ago". */
export function syncAgo(at: number, now = Date.now()): string {
  const m = Math.floor(Math.max(0, now - at) / 60_000);
  if (m < 1) return "just now";
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h ago` : `${Math.floor(h / 24)}d ago`;
}

/** Short local 24h time like "11:38". */
export function syncClockTime(at: number): string {
  const d = new Date(at);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/** The one-line status shown under the phone title and beside the Desktop server name. Empty when live. */
export function syncStatusText(sync: SyncState, now = Date.now()): string {
  switch (sync.phase) {
    case "live":
      return "";
    case "updating":
      return "Updating…";
    case "offline":
      return sync.updatedAt ? `Offline · updated ${syncAgo(sync.updatedAt, now)}` : "Offline";
    case "blocked":
      if (sync.reason === "signed_out") return "Sign in again";
      if (sync.reason === "update_app") return "Update the app";
      return "Update the server";
  }
}

/** "Next try in 8 s." when a reconnect timer is armed, else null. */
export function nextTryText(nextTryAt: number | null, now = Date.now()): string | null {
  if (nextTryAt === null) return null;
  const secs = Math.max(1, Math.ceil((nextTryAt - now) / 1000));
  return `Next try in ${secs} s.`;
}
