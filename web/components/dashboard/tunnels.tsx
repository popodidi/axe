"use client";
// Tunnels: a bot's or a task's local web app on its own host, opened to the
// owner's browser (crates/axe-core/src/tunnel.rs). Read-only: the bot page
// shows the bot's open tunnels, the node page every open tunnel. Hidden when
// the server has tunnels off (a Telegram-only install).
import { useEffect, useState } from "react";
import { Alert, EmptyState, Panel, PanelHead, Skeleton, Table, Td, Th } from "../ui";
import { getJson } from "../../lib/store";
import {
  accessText,
  bytesText,
  expiryText,
  isOff,
  label,
  openTunnels,
  ownerText,
  targetText,
  type TunnelView,
  type TunnelsState,
} from "../../lib/tunnels";
import styles from "./tunnels.module.css";

const REFRESH_MS = 10_000;

// Polls the server's open tunnels with one request in flight; keeps the
// last rows on errors. A 404 means tunnels are off on this server.
export function useTunnels(base: string): TunnelsState {
  const [state, setState] = useState<TunnelsState>({ rows: null, off: false, error: "", at: 0 });
  useEffect(() => {
    const c = new AbortController();
    let busy = false;
    const load = async () => {
      if (busy) return;
      busy = true;
      try {
        const rows = await getJson<TunnelView[]>(`${base}/api/tunnels`, { signal: c.signal });
        if (!c.signal.aborted) setState({ rows, off: false, error: "", at: Date.now() });
      } catch (e) {
        if (!c.signal.aborted)
          setState((s) =>
            isOff(e) ? { rows: null, off: true, error: "", at: Date.now() } : { ...s, error: String(e) },
          );
      } finally {
        busy = false;
      }
    };
    void load();
    const timer = setInterval(load, REFRESH_MS);
    return () => {
      c.abort();
      clearInterval(timer);
    };
  }, [base]);
  return state;
}

// The Tunnels section: `owner` (`bot:<name>`) narrows it to one bot's
// tunnels; without it every open tunnel shows with its owner. `now` (ms)
// defaults to when the rows loaded.
export function Tunnels({ base, owner, now }: { base: string; owner?: string; now?: number }) {
  const state = useTunnels(base);
  if (state.off) return null;
  const rows = state.rows && openTunnels(state.rows, owner);
  const secs = Math.floor((now ?? state.at) / 1000);
  return (
    <Panel aria-label="Tunnels">
      <PanelHead label="Tunnels" meta={rows ? `${rows.length} open · owner sign-in` : undefined} />
      {state.error && (
        <Alert>
          Unable to load tunnels: {state.error}. {rows ? "Showing the last list; retrying" : "Retrying"}{" "}
          automatically.
        </Alert>
      )}
      {!rows ? (
        !state.error && <Skeleton label="Loading tunnels…" lines={2} />
      ) : !rows.length ? (
        <EmptyState>No open tunnels</EmptyState>
      ) : (
        <Table>
          <thead>
            <tr>
              <Th>Tunnel</Th>
              <Th className={styles.optional}>Target</Th>
              {!owner && <Th>Owner</Th>}
              <Th>Closes</Th>
              <Th>Last day</Th>
            </tr>
          </thead>
          <tbody>
            {rows.map((t) => (
              <tr key={t.id} id={"tunnel-" + t.id}>
                <Td className={styles.name}>
                  <a href={t.url} target="_blank" rel="noreferrer">
                    {label(t)}
                  </a>
                  {t.service && (
                    <div className={styles.sub}>service {t.service.split("/").slice(1).join("/")}</div>
                  )}
                  <div className={`${styles.sub} ${styles.mono} ${styles.optional}`}>
                    {t.url.replace(/^https?:\/\//, "").replace(/\/$/, "")}
                  </div>
                </Td>
                <Td mono className={styles.optional}>
                  {targetText(t)}
                  {t.node && <div className={styles.sub}>node {t.node}</div>}
                </Td>
                {!owner && <Td>{ownerText(t.owner)}</Td>}
                <Td>{expiryText(t, secs)}</Td>
                <Td>
                  {accessText(t, secs)}
                  <div className={`${styles.sub} ${styles.optional}`}>{bytesText(t)}</div>
                </Td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
    </Panel>
  );
}
