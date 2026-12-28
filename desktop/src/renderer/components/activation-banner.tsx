/**
 * The active profile's own trouble, above the HUD: a switch that failed
 * (its server would not start, or the old one would not stop), a local
 * node that failed beside a working server, or no active profile at all
 * (the active one was deleted), or a core update waiting for the local
 * node's runs to finish. One calm line and its recovery action (a long
 * one is cut, whole on hover: activation-banner.module.css); a failure's
 * text has Copy (the strip drags the window, so it cannot be selected).
 */
import type { ProfilesState } from "../../shared/profiles";
import { useAxe } from "../api";
import { usePrivacyActions } from "../privacy";
import styles from "./activation-banner.module.css";

export function ActivationBanner({ state, onSettings }: { state: ProfilesState; onSettings: () => void }) {
  const api = useAxe();
  const { report, canReport } = usePrivacyActions();
  const a = state.activation;
  if (!a.activeId && a.phase !== "switching") {
    return (
      <div className={styles.banner} role="status" data-testid="activation">
        <span>No active profile. Choose one:</span>
        {state.profiles.map((p) => (
          <button data-control="profile-switch" key={p.id} type="button" className={styles.action} onClick={() => void api.switchProfile(p.id)}>
            {p.name}
          </button>
        ))}
      </div>
    );
  }
  if (a.core && a.phase === "ready" && !a.error) {
    const n = a.core.runs;
    const core = `Core update ready — will restart when ${n} active run${n === 1 ? " finishes" : "s finish"}`;
    return (
      <div className={styles.banner} role="status" data-testid="core-update">
        <span title={core}>{core}</span>
        <button data-control="daemons-restart" type="button" className={styles.action} onClick={() => void api.restartDaemons()}>
          Restart now
        </button>
      </div>
    );
  }
  if (!a.error || a.phase === "switching") return null;
  const retry = a.activeId;
  return (
    <div className={styles.banner} role="alert" data-testid="activation" data-phase={a.phase}>
      <span title={a.error}>{a.error}</span>
      {/* In the window's drag strip the text cannot be selected: Copy. */}
      <button type="button" className={styles.action} onClick={() => void api.copyText(a.error!)}>
        Copy
      </button>
      {canReport && (
        <button data-control="report-problem" type="button" className={styles.action} onClick={() => report(null)}>
          Report…
        </button>
      )}
      {retry && (
        <button data-control="profile-switch" type="button" className={styles.action} onClick={() => void api.switchProfile(retry)}>
          Retry
        </button>
      )}
      <button type="button" className={styles.action} onClick={onSettings}>
        Settings
      </button>
    </div>
  );
}
