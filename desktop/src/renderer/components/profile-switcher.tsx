/**
 * The Top-Right Profile Switcher pill (axe-desktop-app.md §4.3): the
 * active profile's name and state; its menu lists every saved profile
 * (the active one marked, the others idle: nothing of theirs runs),
 * then + New Profile and Settings. Picking another profile switches to it
 * (Main runs the whole stop-then-start sequence).
 */
import { ActionMenu, type ActionItem } from "@axe-os/ui";
import type { Activation, ProfilesState } from "../../shared/profiles";
import { shortcutKeycap } from "../../shared/shortcuts";
import { useAxe } from "../api";
import { useConnection } from "../use-connection";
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
  // As the profile card in Settings: green while the server answers, not just while the profile is chosen.
  const { status } = useConnection();
  const reached = a.phase === "ready" && status === "connected";
  const away = a.phase === "ready" && !reached ? (status === "connecting" ? "Connecting" : "Offline") : null;
  const items: ActionItem[] = [
    ...state.profiles.map((p) => ({
      label: (
        <span className={styles.row} data-profile={p.id}>
          <span className={styles.dot} data-active={(p.id === a.activeId && reached) || undefined} aria-hidden />
          <span className={styles.name}>{p.name}</span>
          <span className={styles.tag}>{p.id === a.activeId ? (away ?? "Active") : "Idle"}</span>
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
  const note = phaseText(a, name);
  return (
    <div className={styles.anchor}>
      <ActionMenu
        label={`Profile: ${active}${away ? `, ${away.toLowerCase()}` : ""}`}
        items={items}
        trigger={
          <button data-control="profile-menu" type="button" className={styles.pill} data-phase={a.phase} title={away ? `${active}: ${away.toLowerCase()}` : undefined}>
            <span className={styles.dot} data-active={reached || undefined} data-phase={a.phase} aria-hidden />
            <span className={styles.name}>{note ?? active}</span>
            <span className={styles.caret} aria-hidden>
              ▾
            </span>
          </button>
        }
      />
    </div>
  );
}
