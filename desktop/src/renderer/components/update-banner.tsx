/**
 * Desktop's own update, above the HUD (axe-desktop-app.md §3.7):
 *
 * - unsigned build: "Update available (vX) — Download DMG ↗" (Main opens
 *   the `.dmg` in the browser; the user drags the new app over the old);
 * - signed build: "Update ready (vX) — Restart to install".
 *
 * Nothing shows while checking, downloading, up to date or after a failed
 * check (Settings → Updates says why). `useUpdates` follows Main's state.
 */
import { useEffect, useState } from "react";
import type { UpdateState } from "../../shared/updates";
import { useAxe } from "../api";
import styles from "./activation-banner.module.css";

export function useUpdates(): UpdateState | null {
  const api = useAxe();
  const [state, setState] = useState<UpdateState | null>(null);
  useEffect(() => {
    let live = true;
    const off = api.onUpdates((s) => setState(s));
    void api.getUpdates().then((s) => live && setState((cur) => cur ?? s));
    return () => {
      live = false;
      off();
    };
  }, [api]);
  return state;
}

export function UpdateBanner({ state }: { state: UpdateState | null }) {
  const api = useAxe();
  const [error, setError] = useState<string | null>(null);
  const r = state?.release;
  if (!state || !r || (state.phase !== "available" && state.phase !== "ready")) return null;
  const ready = state.phase === "ready";
  const act = () =>
    void (ready ? api.installUpdate() : api.downloadUpdate()).then((res) => setError(res.ok ? null : res.error));
  return (
    <div className={styles.banner} role="status" data-testid="update-banner" data-phase={state.phase}>
      <span>{error ?? (ready ? `Update ready (v${r.version})` : `Update available (v${r.version})`)}</span>
      <span aria-hidden="true">—</span>
      <button type="button" className={styles.action} onClick={act}>
        {ready ? "Restart to install" : "Download DMG ↗"}
      </button>
    </div>
  );
}
