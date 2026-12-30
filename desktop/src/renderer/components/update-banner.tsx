/**
 * The app's own update, a pill in the chrome strip (`UpdateBanner`):
 *
 * - unsigned build: "Update available (vX) — Download DMG ↗" (Main opens
 *   the `.dmg` in the browser; the user drags the new app over the old);
 * - signed build: "Update ready (vX) — Restart to install", or "Update
 *   download failed (vX) — Retry", which shows "Downloading…" while it
 *   tries again.
 *
 * When the server paused the local node below its `min_node_protocol` (HTTP
 * 426, `nodeSkew`), the update is required: a card above the panes
 * (`UpdateRequired`) instead of the pill, "Update Axe required (426)" with
 * "Update Axe", which installs a ready update, downloads an offered one, or
 * checks first. The bundled node never upgrades itself inside the app.
 *
 * Otherwise nothing shows while checking, downloading the first time, up to date or after a failed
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
  if (state?.nodeSkew) return null; // UpdateRequired says it
  const r = state?.release;
  const phase = state?.phase;
  const again = phase === "downloading" && !!state?.failure;
  if (!r || (phase !== "available" && phase !== "failed" && phase !== "ready" && !again)) return null;
  const act = () =>
    void (phase === "ready" ? api.installUpdate() : phase === "failed" ? api.checkUpdates() : api.downloadUpdate()).then((res) => setError(res.ok ? null : res.error));
  return (
    <div className={styles.banner} role="status" data-testid="update-banner" data-phase={phase}>
      {error ? (
        <span title={error}>{error}</span>
      ) : (
        // One line in the chrome strip: the version is cut first (whole on
        // hover); a narrow window drops the words to "Update vX".
        <span className={styles.release} title={phase === "failed" ? `v${r.version}: ${state?.failure?.reason}` : `v${r.version}`}>
          <span>Update</span>
          <span className={styles.wide}>{phase === "ready" ? " ready (" : phase === "failed" ? " download failed (" : again ? " (" : " available ("}</span>
          <span className={styles.version} data-testid="update-version">
            v{r.version}
          </span>
          <span className={styles.wide}>)</span>
        </span>
      )}
      <span className={styles.wide} aria-hidden="true">
        —
      </span>
      {again ? (
        <span className={styles.progress}>Downloading…</span>
      ) : (
        <button data-control="update-act" type="button" className={styles.action} onClick={act}>
          {phase === "ready" ? "Restart to install" : phase === "failed" ? "Retry" : "Download DMG ↗"}
        </button>
      )}
    </div>
  );
}

/** Installs a ready update, opens an offered DMG, or checks first (which
 * also retries a failed download);
 * what to say when none of these could start (null: it did). */
export async function updateNow(api: ReturnType<typeof useAxe>, state: UpdateState): Promise<string | null> {
  let s: UpdateState = state;
  if (s.phase !== "ready" && s.phase !== "available") {
    const r = await api.checkUpdates();
    if (!r.ok) return r.error;
    s = r.value;
  }
  if (s.phase === "ready") {
    const r = await api.installUpdate();
    return r.ok ? null : r.error;
  }
  if (s.phase === "available") {
    const r = await api.downloadUpdate();
    return r.ok ? null : r.error;
  }
  if (s.phase === "downloading") return "Downloading the update…";
  if (s.phase === "failed") return `The update did not download. ${s.failure?.reason}`;
  return s.error ?? `No newer Axe on the ${s.channel} channel yet`;
}

/** The local node paused by its server's protocol (426): update Desktop.
 * A card in the workspace, not a pill in the chrome strip. */
export function UpdateRequired({ state }: { state: UpdateState | null }) {
  return state?.nodeSkew ? <SkewBanner state={state} /> : null;
}

function SkewBanner({ state }: { state: UpdateState }) {
  const api = useAxe();
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const skew = state.nodeSkew!;
  const act = async () => {
    setBusy(true);
    setNote(null);
    try {
      setNote(await updateNow(api, state));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className={styles.notice} role="alert" data-testid="update-banner" data-phase="node_skew">
      <strong className={styles.title}>Update Axe required (426)</strong>
      <span className={styles.detail}>
        {note ?? (
          <>
            <code>{skew.host}</code> needs protocol v{skew.need}; this Mac&apos;s local node (<code>{skew.version}</code>, v{skew.have}) is paused until Axe updates.
          </>
        )}
      </span>
      <div className={styles.foot}>
        <span>
          The node never upgrades itself inside the app; Axe updates it.
        </span>
        <button data-control="update-act" type="button" className={styles.primary} onClick={() => void act()} disabled={busy}>
          Update Axe
        </button>
      </div>
    </div>
  );
}
