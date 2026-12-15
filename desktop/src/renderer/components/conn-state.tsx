/** The non-happy states inside the HUD: one calm message and one recovery
 * action each. Distinct: offline, rejected key, too-old Desktop, too-old
 * server, still connecting. */
import type { ConnState } from "../../shared/ipc";
import { useAxe } from "../api";
import styles from "./conn-state.module.css";

export const RELEASES = "https://github.com/popodidi/axe/releases";

export const blocking = (s: ConnState["status"]) =>
  s === "offline" || s === "unauthorized" || s === "client_too_old" || s === "server_too_old";

export function ConnStateView({ state, onSettings }: { state: ConnState; onSettings?: () => void }) {
  const api = useAxe();
  const retry = (
    <button type="button" className={styles.action} onClick={() => void api.retry()}>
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
      title = "The server rejected this API key";
      action = (
        <button type="button" className={styles.action} onClick={() => (onSettings ? onSettings() : void api.retry())}>
          Update API Key
        </button>
      );
      break;
    case "client_too_old":
      title = "This Desktop is too old for the server";
      action = (
        <button type="button" className={styles.action} onClick={() => void api.openExternal(RELEASES)}>
          Check for App Updates
        </button>
      );
      break;
    case "server_too_old":
      title = "The server is too old for this Desktop";
      break;
    default:
      title = `Connecting to ${state.host || "the server"}…`;
      action = <></>;
  }
  return (
    <div className={styles.state} role={blocking(state.status) ? "alert" : "status"} data-state={state.status}>
      <p className={styles.title}>{title}</p>
      {state.detail && <p className={styles.detail}>{state.detail}</p>}
      {action}
    </div>
  );
}
