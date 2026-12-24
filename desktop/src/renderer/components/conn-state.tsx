/** The non-happy states inside the HUD: one calm message and its recovery
 * actions. Distinct: offline, rejected key (or none stored: sign in), Axe too old for the server
 * (update Axe), server too old for Axe (update the server or switch
 * profiles), Axe Edge on a stable server of another protocol (use Axe;
 * shared/desktop-compat.ts), still connecting. */
import { useState } from "react";
import { DOWNLOAD_STABLE, OPEN_STABLE, UPGRADE_GUIDE, refusalTitle } from "../../shared/desktop-compat";
import type { ConnState } from "../../shared/ipc";
import { useAxe } from "../api";
import { updateNow, useUpdates } from "./update-banner";
import styles from "./conn-state.module.css";

export const RELEASES = "https://github.com/popodidi/axe/releases";

export const blocking = (s: ConnState["status"]) =>
  s === "offline" || s === "unauthorized" || s === "client_too_old" || s === "server_too_old" || s === "use_stable";

export function ConnStateView({ state, onSettings }: { state: ConnState; onSettings?: () => void }) {
  const api = useAxe();
  const updates = useUpdates();
  const [note, setNote] = useState<string | null>(null);
  const host = state.host || "the server";
  const retry = (
    <button data-control="connection-retry" type="button" className={styles.action} onClick={() => void api.retry()}>
      Retry
    </button>
  );
  let title: string;
  let action = retry;
  switch (state.status) {
    case "offline":
      title = `Can't reach ${state.host || "the server"}`;
      break;
    case "unauthorized":
      title = state.keyless ? `Sign in to ${host}` : "The server rejected this API key";
      action = (
        <button type="button" className={styles.action} onClick={() => (onSettings ? onSettings() : void api.retry())}>
          {state.keyless ? "Add API Key" : "Update API Key"}
        </button>
      );
      break;
    case "client_too_old":
      title = refusalTitle("client_too_old", host);
      action = (
        <button
          type="button"
          className={styles.action}
          onClick={() => void (updates ? updateNow(api, updates).then(setNote) : api.openExternal(RELEASES))}
        >
          {updates?.phase === "ready" ? "Restart to install" : "Download update"}
        </button>
      );
      break;
    case "server_too_old":
      title = refusalTitle("server_too_old", host);
      action = (
        <span className={styles.actions}>
          <button type="button" className={styles.action} onClick={() => void api.openExternal(UPGRADE_GUIDE)}>
            Upgrade guide ↗
          </button>
          {onSettings && (
            <button type="button" className={styles.action} onClick={onSettings}>
              Switch profile
            </button>
          )}
        </span>
      );
      break;
    case "use_stable":
      title = refusalTitle("use_stable", host);
      action = (
        <span className={styles.actions}>
          <button
            type="button"
            className={styles.action}
            onClick={() => void api.openExternal(OPEN_STABLE).then((r) => (r.ok ? undefined : api.openExternal(DOWNLOAD_STABLE)))}
          >
            Open in Axe
          </button>
          <button type="button" className={styles.action} onClick={() => void api.openExternal(DOWNLOAD_STABLE)}>
            Download Axe ↗
          </button>
        </span>
      );
      break;
    default:
      title = `Connecting to ${state.host || "the server"}…`;
      action = <></>;
  }
  return (
    <div className={styles.state} role={blocking(state.status) ? "alert" : "status"} data-state={state.status}>
      <p className={styles.title}>{title}</p>
      {state.detail && <p className={styles.detail}>{state.detail}</p>}
      {note && <p className={styles.detail}>{note}</p>}
      {action}
    </div>
  );
}
