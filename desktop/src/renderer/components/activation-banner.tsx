/**
 * The active profile's own trouble, above the HUD: a switch that failed
 * (its server would not start, or the old one would not stop), a local
 * node that failed beside a working server, or no active profile at all
 * (the active one was deleted). One calm line and its recovery action.
 * With none of those, a stale `axe` link (one pointing at an Axe Desktop
 * that moved or is gone, found on launch) offers its one-click Repair.
 */
import { useState } from "react";
import type { CliStatus } from "../../shared/cli";
import type { ProfilesState } from "../../shared/profiles";
import { useAxe } from "../api";
import { repairable } from "../cli";
import styles from "./activation-banner.module.css";

export function ActivationBanner({
  state,
  onSettings,
  cli,
  onCli,
}: {
  state: ProfilesState;
  onSettings: () => void;
  cli?: CliStatus | null;
  onCli?: (s: CliStatus | null) => void;
}) {
  const api = useAxe();
  const [repairError, setRepairError] = useState<string | null>(null);
  const a = state.activation;
  if (!a.activeId && a.phase !== "switching") {
    return (
      <div className={styles.banner} role="status" data-testid="activation">
        <span>No active profile. Choose one:</span>
        {state.profiles.map((p) => (
          <button key={p.id} type="button" className={styles.action} onClick={() => void api.switchProfile(p.id)}>
            {p.name}
          </button>
        ))}
      </div>
    );
  }
  if (!a.error || a.phase === "switching") {
    if (!cli || cli.blocked || !repairable(cli)) return null;
    const stale = cli.entries.find((e) => e.kind === "stale");
    const repair = async () => {
      const r = await api.repairCli();
      if (r.ok) onCli?.(r.value.status);
      else setRepairError(r.error);
    };
    return (
      <div className={styles.banner} role="status" data-testid="cli-stale">
        <span>{repairError ?? `${stale?.path ?? "axe"} points to an Axe Desktop that is not this one`}</span>
        <button type="button" className={styles.action} onClick={() => void repair()}>
          Repair
        </button>
        <button type="button" className={styles.action} onClick={onSettings}>
          Settings
        </button>
      </div>
    );
  }
  const retry = a.activeId;
  return (
    <div className={styles.banner} role="alert" data-testid="activation" data-phase={a.phase}>
      <span>{a.error}</span>
      {retry && (
        <button type="button" className={styles.action} onClick={() => void api.switchProfile(retry)}>
          Retry
        </button>
      )}
      <button type="button" className={styles.action} onClick={onSettings}>
        Settings
      </button>
    </div>
  );
}
