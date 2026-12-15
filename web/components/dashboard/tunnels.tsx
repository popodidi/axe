"use client";
// Tunnels: a bot's or a task's local web app on its own host, opened to the
// owner's browser (crates/axe-core/src/tunnel.rs). Read-only: the Tunnels
// view charts requests over a range and lists every open tunnel, opening one
// with its access log in the item pane; the bot page shows the bot's own.
// Hidden when the server has tunnels off (a Telegram-only install).
import { useEffect, useState } from "react";
import { Alert, EmptyState, Panel, PanelHead, Select, Skeleton, Table, Td, Th, Tooltip, cx } from "../ui";
import { readError } from "../../lib/portal-write";
import { CopyMenu, itemLink } from "./copy-actions";
import { formatBytes, getJson } from "../../lib/store";
import { NODE_RANGES, nodeRangeOptions, type NodeRange } from "../../lib/node";
import {
  partialNote,
  rateSeries,
  requestAxis,
  stackMax,
  stepText,
  tunnelStatsPath,
  type TunnelStats,
} from "../../lib/node-tunnels";
import { TimeChart } from "./node-chart";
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
/** The stats refetch, as the Node view's: the grid's finest step is 15 s. */
const STATS_REFRESH_MS = 15_000;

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
            isOff(e) ? { rows: null, off: true, error: "", at: Date.now() } : { ...s, error: readError(e) },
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
          Unable to load tunnels. {state.error}; {rows ? "showing the last list and retrying" : "retrying"}{" "}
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

/** `GET /api/node/tunnels` for `range`; `off` when the server has tunnels turned off (404). */
export function useTunnelStats(base: string, range: NodeRange) {
  const [state, setState] = useState<{ range: NodeRange; data?: TunnelStats; off?: boolean; error?: string } | null>(
    null,
  );
  useEffect(() => {
    const c = new AbortController();
    const load = () =>
      getJson<TunnelStats>(base + tunnelStatsPath(range), { signal: c.signal })
        .then((data) => setState({ range, data }))
        .catch((e) => {
          if (c.signal.aborted) return;
          if (isOff(e)) setState({ range, off: true });
          else setState((s) => ({ range, data: s?.data, error: readError(e) }));
        });
    void load();
    const timer = setInterval(load, STATS_REFRESH_MS);
    return () => {
      c.abort();
      clearInterval(timer);
    };
  }, [base, range]);
  return state;
}

/** The requests chart's range (`?range=`): the Node view's ranges, the last 24 hours by default. */
export const tunnelRange = (p: URLSearchParams): NodeRange =>
  (NODE_RANGES as readonly string[]).includes(p.get("range") || "") ? (p.get("range") as NodeRange) : "24h";

/**
 * Requests per second through every tunnel over `range`, stacked by the
 * busiest tunnels (the Node view's grid, `GET /api/node/tunnels`). All
 * tunnels, whatever the list's filters.
 */
function Requests({
  base,
  range,
  onRange,
}: {
  base: string;
  range: NodeRange;
  onRange: (range: NodeRange) => void;
}) {
  const state = useTunnelStats(base, range);
  if (state?.off) return null;
  const s = state?.data;
  const loading = state?.range !== range;
  const series = s ? rateSeries(s, "requests") : [];
  const axis = requestAxis(stackMax(series));
  const note = s ? partialNote(s) : null;
  return (
    <Panel aria-label="Tunnel use">
      <PanelHead label="Use">
        <Select
          label="Range"
          ariaLabel="Time range"
          value={range}
          onChange={(v) => onRange(v as NodeRange)}
          options={nodeRangeOptions}
        />
      </PanelHead>
      {state?.error && !s ? (
        <Alert>Unable to load tunnel requests. {state.error}; retrying automatically.</Alert>
      ) : !s ? (
        <Skeleton label="Loading tunnel requests…" lines={3} />
      ) : (
        <div className={cx(styles.chart, loading && styles.loading)} aria-busy={loading}>
          {state?.error && <Alert>Unable to refresh the chart. {state.error}; showing the last one and retrying.</Alert>}
          <TimeChart
            title="Requests"
            subtitle={`All tunnels, averaged per ${stepText(s.step_seconds)}${series.length > 1 ? "; stacked by tunnel" : ""}. A WebSocket counts once, when it starts.${note ? ` ${note}` : ""}`}
            points={s.points}
            step={s.step_seconds}
            from={s.from}
            to={s.to}
            bars
            series={series}
            yMax={axis.top}
            format={axis.format}
            tick={axis.tick}
            yLabel={axis.label}
          />
        </div>
      )}
    </Panel>
  );
}

// The Tunnels view's list: every open tunnel with its owner; selecting a row
// opens it in the item pane (`?tunnel=` / `/tunnels/<id>`).
export function TunnelList({
  base,
  state,
  params,
  now,
  onOpen,
  onRange,
  onClearFilters,
}: {
  base: string;
  state: TunnelsState;
  params: URLSearchParams;
  now: number;
  onOpen: (id: string, keyboard: boolean) => void;
  onRange: (range: NodeRange) => void;
  onClearFilters?: () => void;
}) {
  const selected = params.get("tunnel");
  const q = (params.get("q") || "").toLowerCase();
  const all = state.rows && openTunnels(state.rows);
  const rows = state.rows && openTunnels(state.rows, params.get("owner") || undefined, q);
  const secs = Math.floor(now / 1000);
  return (
    <div className={styles.stack}>
      <Requests base={base} range={tunnelRange(params)} onRange={onRange} />
      {state.error && (
        <Alert>
          Unable to load tunnels. {state.error}; {rows ? "showing the last list and retrying" : "retrying"}{" "}
          automatically.
        </Alert>
      )}
      {!rows || !all ? (
        !state.error && <Skeleton label="Loading tunnels…" lines={4} />
      ) : (
        <Panel aria-label="Tunnels">
          <PanelHead label="Tunnels" meta={signInMeta(all)} />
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
                      {t.visibility === "public" && <PublicBadge />}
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

// A public tunnel needs no sign-in: anyone with its address reaches the app.
// The badge says so in a Tooltip (keyboard focus too), never in `title`.
function PublicBadge() {
  return (
    <Tooltip content="Public: anyone with the address reaches the app, no sign-in">
      <span className={styles.badge} tabIndex={0}>
        <StateBadge tone="warn">public</StateBadge>
      </span>
    </Tooltip>
  );
}

const visibilityText = (t: TunnelView) =>
  t.visibility === "public" ? "public: anyone with the address, no sign-in" : "private: owner sign-in";

// The list's sign-in note: how many are public, if any.
function signInMeta(all: TunnelView[]) {
  const pub = all.filter((t) => t.visibility === "public").length;
  return `${all.length} open · ${pub ? `${pub} public, the rest owner sign-in` : "owner sign-in"}`;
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
        if (!c.signal.aborted) setError({ text: readError(e), missing: isOff(e) });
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
      badge={
        t && (
          <>
            <StateBadge tone={t.state === "open" ? "ok" : "neutral"}>{t.state}</StateBadge>
            {t.visibility === "public" && <PublicBadge />}
          </>
        )
      }
      title={t ? label(t) : id}
      actions={
        t && (
          <CopyMenu
            label="Tunnel actions"
            items={[
              ...(t.state === "open" ? [{ label: "Copy address", text: () => t.url }] : []),
              { label: "Copy link", text: () => itemLink("tunnels", "tunnel", t.id) },
              { label: "Copy ID", text: () => t.id },
            ]}
          />
        )
      }
      onClose={onClose}
    >
      {error?.missing && !detail ? (
        <Alert>No tunnel {id} on this server. It may have closed and been cleaned up; pick one from the list.</Alert>
      ) : !t ? (
        error ? (
          <Alert>Unable to load the tunnel. {error.text}; retrying automatically.</Alert>
        ) : (
          <Skeleton label="Loading tunnel…" lines={4} />
        )
      ) : (
        <>
          {error && <Alert>Unable to refresh the tunnel. {error.text}; showing the last details and retrying.</Alert>}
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
    { label: "Visibility", value: visibilityText(t) },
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
                  <Td data-label="When">
                    {Number.isFinite(at) ? (
                      <Tooltip content={time(r.at)}>
                        <time dateTime={r.at}>{ago(now - Math.floor(at / 1000))}</time>
                      </Tooltip>
                    ) : (
                      r.at
                    )}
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
