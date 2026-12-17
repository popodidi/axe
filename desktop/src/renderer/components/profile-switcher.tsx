/**
 * The Top-Right Profile Switcher pill (axe-desktop-app.md §4.3): the
 * active profile's name and state; its menu lists every saved profile
 * (the active one marked, the others idle: nothing of theirs runs),
 * then + New Profile and Settings. Picking another profile switches to it
 * (Main runs the whole stop-then-start sequence).
 */
import { ActionMenu, type ActionItem } from "@axe-os/ui";
import { useLayoutEffect, useRef } from "react";
import type { Activation, ProfilesState } from "../../shared/profiles";
import { useAxe } from "../api";
import styles from "./profile-switcher.module.css";

export function phaseText(a: Activation, name: (id: string) => string) {
  if (a.phase === "switching") return `Switching to ${name(a.target ?? a.activeId ?? "")}…`;
  if (a.phase === "failed") return "Needs attention";
  return null;
}

/** The pill's width as `--profile-pill-width` on the root: the banners
 * in the title bar row keep clear of it (activation-banner.module.css). */
function usePillWidth() {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const root = document.documentElement.style;
    const set = () => root.setProperty("--profile-pill-width", `${Math.ceil(el.getBoundingClientRect().width)}px`);
    set();
    const ro = new ResizeObserver(set);
    ro.observe(el);
    return () => {
      ro.disconnect();
      root.removeProperty("--profile-pill-width");
    };
  }, []);
  return ref;
}

export function ProfileSwitcher({ state, onNew, onSettings }: { state: ProfilesState; onNew: () => void; onSettings: () => void }) {
  const api = useAxe();
  const a = state.activation;
  const name = (id: string) => state.profiles.find((p) => p.id === id)?.name ?? id;
  const active = a.activeId ? name(a.activeId) : "No profile";
  const items: ActionItem[] = [
    ...state.profiles.map((p) => ({
      label: (
        <span className={styles.row} data-profile={p.id}>
          <span className={styles.dot} data-active={p.id === a.activeId || undefined} aria-hidden />
          <span className={styles.name}>{p.name}</span>
          <span className={styles.tag}>{p.id === a.activeId ? "Active" : "Idle"}</span>
        </span>
      ),
      onSelect: () => {
        if (p.id !== a.activeId || a.phase === "failed") void api.switchProfile(p.id);
      },
    })),
    "separator",
    { label: "+ New Profile", onSelect: onNew },
    { label: "Settings", onSelect: onSettings },
  ];
  const note = phaseText(a, name);
  const anchor = usePillWidth();
  return (
    <div className={styles.anchor} ref={anchor}>
      <ActionMenu
        label={`Profile: ${active}`}
        items={items}
        trigger={
          <button type="button" className={styles.pill} data-phase={a.phase}>
            <span className={styles.dot} data-active={a.phase === "ready" || undefined} data-phase={a.phase} aria-hidden />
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
