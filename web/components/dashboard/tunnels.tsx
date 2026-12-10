"use client";
// Tunnels: a bot's or a task's local web app on its own host, opened to the
// owner's browser (crates/axe-core/src/tunnel.rs). Read-only: the Tunnels
// view lists every open tunnel and opens one with its access log in the item
// pane; the bot page shows the bot's own. Hidden when the server has tunnels
// off (a Telegram-only install).
import { useEffect, useState } from "react";
import { Alert, EmptyState, Panel, PanelHead, Skeleton, Table, Td, Th } from "../ui";
import { formatBytes, getJson } from "../../lib/store";
import { span } from "../../lib/services";
import {
  accessText,
  bytesText,
  durationText,
  expiryText,
  hostText,
  isOff,
  label,
  openTunnels,
  ownerText,
  requestText,
  serviceName,
  targetText,
  type TunnelDetail,
  type TunnelView,
  type TunnelsState,
} from "../../lib/tunnels";
import { Facts, ItemPane, ListEmpty, PaneSection, StateBadge, type Fact } from "./side-pane";
import styles from "./tunnels.module.css";

const REFRESH_MS = 10_000;

// Polls the server's open tunnels with one request in flight; keeps the
// last rows on errors. A 404 means tunnels are off on this server. With
// `poll` false it loads once, which is enough to know whether they are on
// (the dashboard's nav; the portal reloads when the server restarts).
export function useTunnels(base: string, poll = true): TunnelsState {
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
    if (!poll) return () => c.abort();
    const timer = setInterval(load, REFRESH_MS);
    return () => {
      c.abort();
      clearInterval(timer);
    };
  }, [base, poll]);
  return state;
}

// The bot page's Tunnels section: the open tunnels of `owner`
// (`bot:<name>`). `now` (ms) defaults to when the rows loaded.
export function Tunnels({ base, owner, now }: { base: string; owner: string; now?: number }) {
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
                    <div className={styles.sub}>service {serviceName(t)}</div>
                  )}
                  <div className={`${styles.sub} ${styles.mono} ${styles.optional}`}>{hostText(t)}</div>
                </Td>
                <Td mono className={`${styles.wrap} ${styles.optional}`}>
                  {targetText(t)}
                  {t.node && <div className={styles.sub}>node {t.node}</div>}
                </Td>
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

// The Tunnels view's list: every open tunnel with its owner; selecting a row
// opens it in the item pane (`?tunnel=` / `/tunnels/<id>`).
export function TunnelList({
  state,
  params,
  now,
  onOpen,
  onClearFilters,
}: {
  state: TunnelsState;
  params: URLSearchParams;
  now: number;
  onOpen: (id: string, keyboard: boolean) => void;
  onClearFilters?: () => void;
}) {
  const selected = params.get("tunnel");
  const q = (params.get("q") || "").toLowerCase();
  const all = state.rows && openTunnels(state.rows);
  const rows = state.rows && openTunnels(state.rows, params.get("owner") || undefined, q);
  const secs = Math.floor(now / 1000);
  return (
    <div className={styles.stack}>
      {state.error && (
        <Alert>
          Unable to load tunnels: {state.error}. {rows ? "Showing the last list; retrying" : "Retrying"}{" "}
          automatically.
        </Alert>
      )}
      {!rows || !all ? (
        !state.error && <Skeleton label="Loading tunnels…" lines={4} />
      ) : (
        <Panel aria-label="Tunnels">
          <PanelHead label="Tunnels" meta={`${all.length} open · owner sign-in`} />
          {!rows.length ? (
            <ListEmpty total={all.length} noun="tunnels" empty="No open tunnels" onClear={onClearFilters} />
          ) : (
            <Table>
              <thead>
                <tr>
                  <Th>Tunnel</Th>
                  <Th>Owner</Th>
                  <Th className={styles.optional}>Target</Th>
                  <Th>Closes</Th>
                  <Th>Last day</Th>
                </tr>
              </thead>
              <tbody>
                {rows.map((t) => (
                  <tr
                    key={t.id}
                    id={"tunnel-" + t.id}
                    data-interactive=""
                    aria-selected={t.id === selected}
                    onClick={(e) => onOpen(t.id, e.detail === 0)}
                  >
                    <Td data-label="Tunnel">
                      {/* Keyboard target; clicks bubble to the row. */}
                      <button type="button" className={styles.rowButton}>
                        {label(t)}
                      </button>
                      {t.service && (
                        <div className={styles.sub}>service {serviceName(t)}</div>
                      )}
                      <div className={`${styles.sub} ${styles.mono} ${styles.optional}`}>{hostText(t)}</div>
                    </Td>
                    <Td data-label="Owner">{ownerText(t.owner)}</Td>
                    <Td data-label="Target" mono className={`${styles.wrap} ${styles.optional}`}>
                      {targetText(t)}
                      {t.node && <div className={styles.sub}>node {t.node}</div>}
                    </Td>
                    <Td data-label="Closes">{expiryText(t, secs)}</Td>
                    <Td data-label="Last day">
                      {accessText(t, secs)}
                      <div className={`${styles.sub} ${styles.optional}`}>{bytesText(t)}</div>
                    </Td>
                  </tr>
                ))}
              </tbody>
            </Table>
          )}
        </Panel>
      )}
    </div>
  );
}

const time = (at?: string | null) => (at ? new Date(at).toLocaleString() : "—");

// One tunnel in the item pane: where it leads, who owns it, when it closes,
// its use, and its recent access log (`GET /api/tunnels/<id>`, refreshed).
// The list row gives the last day's use; a tunnel no longer open still shows
// from its own record.
export function TunnelPane({
  base,
  id,
  state,
  now,
  onClose,
}: {
  base: string;
  id: string;
  state: TunnelsState;
  now: number;
  onClose: () => void;
}) {
  const [detail, setDetail] = useState<TunnelDetail | null>(null);
  const [error, setError] = useState<{ text: string; missing: boolean } | null>(null);
  useEffect(() => {
    const c = new AbortController();
    let busy = false;
    const load = async () => {
      if (busy) return;
      busy = true;
      try {
        const d = await getJson<TunnelDetail>(`${base}/api/tunnels/${encodeURIComponent(id)}`, {
          signal: c.signal,
        });
        if (!c.signal.aborted) {
          setDetail(d);
          setError(null);
        }
      } catch (e) {
        if (!c.signal.aborted) setError({ text: String(e), missing: isOff(e) });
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
  }, [base, id]);
  const row = state.rows?.find((t) => t.id === id);
  const t: TunnelView | null = detail ? { ...detail, access: row?.access } : (row ?? null);
  const secs = Math.floor(now / 1000);
  return (
    <ItemPane
      id="tunnel-detail"
      label="Tunnel detail"
      kind="Tunnel"
      badge={t && <StateBadge tone={t.state === "open" ? "ok" : "neutral"}>{t.state}</StateBadge>}
      title={t ? label(t) : id}
      onClose={onClose}
    >
      {error?.missing && !detail ? (
        <Alert>Tunnel {id} not found</Alert>
      ) : !t ? (
        error ? (
          <Alert>Unable to load the tunnel: {error.text}. Retrying automatically.</Alert>
        ) : (
          <Skeleton label="Loading tunnel…" lines={4} />
        )
      ) : (
        <>
          {error && <Alert>Unable to refresh the tunnel: {error.text}. Retrying automatically.</Alert>}
          <Facts items={tunnelFacts(t, secs)} />
          <AccessLog detail={detail} now={secs} />
        </>
      )}
    </ItemPane>
  );
}

function tunnelFacts(t: TunnelView, now: number): (Fact | false)[] {
  return [
    {
      label: "Address",
      value: t.state === "open" ? (
        <a className={styles.link} href={t.url} target="_blank" rel="noreferrer">
          {hostText(t)}
        </a>
      ) : (
        hostText(t)
      ),
      wide: true,
      mono: true,
    },
    { label: "Owner", value: ownerText(t.owner) },
    !!t.service && { label: "Service", value: serviceName(t) },
    { label: "Target", value: targetText(t), mono: true },
    { label: "Node", value: t.node || "—", mono: true },
    { label: "Host header", value: t.host_header === "preserve" ? "browser's host" : "target's host" },
    { label: "Opened", value: time(t.created_at) },
    { label: "Opened by", value: t.created_by },
    t.state === "open"
      ? { label: "Closes", value: expiryText(t, now) }
      : { label: "Closed", value: time(t.closed_at || t.expires_at) },
    !!t.access && { label: "Last day", value: accessText(t, now) },
    { label: "Traffic", value: bytesText(t) },
    { label: "ID", value: t.id, mono: true },
  ];
}

// The last requests through the tunnel, newest first.
function AccessLog({ detail, now }: { detail: TunnelDetail | null; now: number }) {
  const rows = detail ? [...detail.requests].reverse() : null;
  return (
    <PaneSection title="Recent access" note="Latest requests through the tunnel, newest first">
      {!rows ? (
        <Skeleton label="Loading access log…" lines={3} />
      ) : !rows.length ? (
        <EmptyState>No requests yet</EmptyState>
      ) : (
        <Table>
          <thead>
            <tr>
              <Th>When</Th>
              <Th>Request</Th>
              <Th numeric>Status</Th>
              <Th numeric className={styles.optional}>
                Out
              </Th>
              <Th numeric className={styles.optional}>
                Time
              </Th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r, i) => {
              const at = Date.parse(r.at);
              return (
                <tr key={i}>
                  <Td data-label="When" title={time(r.at)}>
                    {Number.isFinite(at) ? ago(now - Math.floor(at / 1000)) : r.at}
                  </Td>
                  <Td data-label="Request" mono className={styles.wrap}>
                    {requestText(r)}
                    <div className={styles.sub}>
                      {r.who} · {r.client_ip}
                    </div>
                  </Td>
                  <Td data-label="Status" numeric className={r.status >= 400 ? styles.bad : undefined}>
                    {r.status}
                  </Td>
                  <Td data-label="Out" numeric className={styles.optional}>
                    {formatBytes(r.bytes_out)}
                  </Td>
                  <Td data-label="Time" numeric className={styles.optional}>
                    {durationText(r.duration_ms)}
                  </Td>
                </tr>
              );
            })}
          </tbody>
        </Table>
      )}
    </PaneSection>
  );
}

const ago = (secs: number) => (secs < 5 ? "just now" : `${span(secs)} ago`);
