/**
 * The Top-Right Profile Switcher pill (axe-desktop-app.md §4.3): the
 * active profile's name and quiet sync state; its menu shows offline/blocked
 * details and recovery when needed, then every saved profile (the active one
 * marked, the others idle), then + New Profile and Settings.
 */
import { nextTryText, syncClockTime, syncStatusText } from "@axe-os/client-core";
import { ActionMenu, type ActionItem } from "@axe-os/ui";
import { useEffect, useState } from "react";
import { UPGRADE_GUIDE } from "../../shared/desktop-compat";
import type { Activation, ProfilesState } from "../../shared/profiles";
import { shortcutKeycap } from "../../shared/shortcuts";
import { useAxe } from "../api";
import { useConnection, useSyncState } from "../use-connection";
import { RELEASES } from "./conn-state";
import styles from "./profile-switcher.module.css";

export function phaseText(a: Activation, name: (id: string) => string) {
  if (a.phase === "switching") return `Switching to ${name(a.target ?? a.activeId ?? "")}…`;
  if (a.phase === "failed") return "Needs attention";
  return null;
}

export function ProfileSwitcher({ state, onNew, onSettings }: { state: ProfilesState; onNew: () => void; onSettings: () => void }) {
  const api = useAxe();
  const a = state.activation;
  const name = (id: string) => state.profiles.find((p) => p.id === id)?.name ?? id;
  const active = a.activeId ? name(a.activeId) : "No profile";
  const conn = useConnection();
  const sync = useSyncState();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (sync.phase !== "offline") return;
    const id = setInterval(() => setNow(Date.now()), sync.nextTryAt ? 1000 : 30_000);
    return () => clearInterval(id);
  }, [sync.phase, sync.nextTryAt]);

  const note = phaseText(a, name);
  const ready = a.phase === "ready";
  const live = ready && sync.phase === "live" && conn.status === "connected";
  const syncLabel = ready && !note ? syncStatusText(sync, now) : "";
  const syncPhase = ready && !note && sync.phase !== "live" ? sync.phase : undefined;

  const awayTag =
    ready && sync.phase === "offline"
      ? "Offline"
      : ready && sync.phase === "updating"
        ? "Updating"
        : ready && sync.phase === "blocked"
          ? sync.reason === "signed_out"
            ? "Signed out"
            : "Update"
          : ready && !live
            ? conn.status === "connecting"
              ? "Connecting"
              : "Offline"
            : null;

  const topItems: ActionItem[] = [];
  if (ready && sync.phase === "offline") {
    const parts: string[] = [];
    if (sync.updatedAt) parts.push(`Last updated at ${syncClockTime(sync.updatedAt)}.`);
    if (sync.waiting > 0) parts.push(`${sync.waiting} ${sync.waiting === 1 ? "message waits" : "messages wait"}.`);
    const nextTry = nextTryText(sync.nextTryAt, now);
    if (nextTry) parts.push(nextTry);
    topItems.push(
      {
        label: (
          <span className={styles.menuNotice}>
            <span className={styles.menuNoticeTitle}>Can&apos;t reach {conn.host || active}</span>
            {parts.length > 0 && <span className={styles.menuNoticeDetail}>{parts.join(" ")}</span>}
          </span>
        ),
        disabled: true,
        onSelect: () => {},
      },
      {
        label: "Try now",
        onSelect: () => void api.retry(),
      },
      "separator",
    );
  } else if (ready && sync.phase === "blocked") {
    const fixLabel =
      sync.reason === "signed_out"
        ? conn.keyless
          ? "Add API Key"
          : "Sign in again"
        : sync.reason === "update_app"
          ? "Download update ↗"
          : "Upgrade guide ↗";
    const fixAction = () => {
      if (sync.reason === "signed_out") onSettings();
      else if (sync.reason === "update_app") void api.openExternal(RELEASES);
      else void api.openExternal(UPGRADE_GUIDE);
    };
    topItems.push(
      {
        label: (
          <span className={styles.menuNotice}>
            <span className={styles.menuNoticeTitle}>{syncStatusText(sync, now)}</span>
            {conn.detail && <span className={styles.menuNoticeDetail}>{conn.detail}</span>}
          </span>
        ),
        disabled: true,
        onSelect: () => {},
      },
      { label: fixLabel, onSelect: fixAction },
      "separator",
    );
  }

  const items: ActionItem[] = [
    ...topItems,
    ...state.profiles.map((p) => ({
      label: (
        <span className={styles.row} data-profile={p.id}>
          <span
            className={styles.dot}
            data-active={(p.id === a.activeId && live) || undefined}
            data-sync={p.id === a.activeId ? syncPhase : undefined}
            aria-hidden
          />
          <span className={styles.name}>{p.name}</span>
          <span className={styles.tag}>{p.id === a.activeId ? (awayTag ?? "Active") : "Idle"}</span>
        </span>
      ),
      onSelect: () => {
        if (p.id !== a.activeId || a.phase === "failed") void api.switchProfile(p.id);
      },
    })),
    "separator",
    { label: "+ New Profile", onSelect: onNew },
    {
      label: (
        <span className={styles.row}>
          <span className={styles.name}>Settings</span>
          <span className={styles.tag} aria-hidden>
            {shortcutKeycap("settings")}
          </span>
        </span>
      ),
      onSelect: onSettings,
    },
  ];
  return (
    <div className={styles.anchor}>
      <ActionMenu
        label={`Profile: ${active}${syncLabel ? `, ${syncLabel}` : awayTag ? `, ${awayTag.toLowerCase()}` : ""}`}
        items={items}
        trigger={
          <button
            data-control="profile-menu"
            data-sync-phase={syncPhase}
            type="button"
            className={styles.pill}
            data-phase={a.phase}
            title={syncLabel ? `${active} · ${syncLabel}` : awayTag ? `${active}: ${awayTag.toLowerCase()}` : undefined}
          >
            <span className={styles.dot} data-active={live || undefined} data-sync={syncPhase} data-phase={a.phase} aria-hidden />
            <span className={styles.name}>{note ?? active}</span>
            {syncLabel && (
              <span className={styles.syncText} data-tone={syncPhase === "blocked" ? "blocked" : undefined} role="status">
                {syncLabel}
              </span>
            )}
            <span className={styles.caret} aria-hidden>
              ▾
            </span>
          </button>
        }
      />
    </div>
  );
}
