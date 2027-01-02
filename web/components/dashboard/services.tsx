"use client";
// Services: long-running (and, later, scheduled) processes bots declare and
// the axe node (dispatcher) runs, per node. Read-only. Routines, server-side
// schedules that create tasks, have their own page; the two link to each other only.
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  Alert,
  Button,
  CodeBlock,
  EmptyState,
  OneLine,
  Panel,
  PanelHead,
  Skeleton,
  Table,
  Td,
  Th,
  Tooltip,
} from "../ui";
import { useLive } from "../../lib/live-load";
import { readError } from "../../lib/portal-write";
import { CopyMenu, itemLink } from "./copy-actions";
import { getJson, useStoreSession } from "../../lib/store";
import {
  byNode,
  lastRun,
  scheduleText,
  serviceKey,
  isService,
  serviceOwner,
  serviceFolder,
  serviceKind,
  serviceState,
  serviceTime,
  span,
  staleFor,
  stateTone,
  type Service,
  serviceScope,
} from "../../lib/services";
import { matchesScope } from "../../lib/scope";
import { nodePills } from "../../lib/nodes";
import { NodePills } from "./nodes";
import { StoreUnlock } from "./store-viewer";
import { Facts, ItemPane, ListEmpty, PaneSection, StateBadge, type Fact } from "./side-pane";
import styles from "./services.module.css";

/** `at`: when the rows were read (epoch seconds). */
export type ServicesState = { rows: Service[] | null; at: number; error: string };

// Every service, read again when one changes or a node comes or goes; keeps
// the last rows on errors.
export function useServices(base: string, enabled: boolean): ServicesState {
  const { value, error } = useLive<Pick<ServicesState, "at"> & { rows: Service[] }>(
    async (signal) => ({
      rows: await getJson<Service[]>(base + "/api/services", { signal }),
      at: Math.floor(Date.now() / 1000),
    }),
    base,
    ["services", "node"],
    enabled,
  );
  return { rows: value?.rows ?? null, at: value?.at ?? 0, error };
}

function StateLabel({ s }: { s: Service }) {
  const state = serviceState(s);
  const tone = stateTone(state);
  return (
    <StateBadge tone={tone === "idle" ? "neutral" : tone}>
      {state}
      {!s.enabled && state !== "stopped" && " · off"}
    </StateBadge>
  );
}

export function ServiceList({
  state: { rows, at, error },
  params,
  now,
  onOpen,
  onOpenRoutines,
  onClearFilters,
  onNodeFilter,
}: {
  state: ServicesState;
  params: URLSearchParams;
  now: number;
  onOpen: (key: string, keyboard: boolean) => void;
  onOpenRoutines: () => void;
  onClearFilters?: () => void;
  onNodeFilter?: (node: string | null) => void;
}) {
  const selected = params.get("service");
  const q = (params.get("q") || "").toLowerCase();
  const wanted = params.get("sstate");
  const secs = Math.floor(now / 1000);
  // Node pills once the services span two nodes (task 3724; the node pane links here).
  const pills = nodePills((rows ?? []).map((s) => s.status.dispatcher || null));
  const node = pills.length ? params.get("node") || "" : "";
  const filtered = rows?.filter(
    (s) =>
      (!wanted || serviceState(s) === wanted) &&
      (!node || s.status.dispatcher === node) &&
      matchesScope(serviceScope(s), params) &&
      `${serviceOwner(s)} ${s.name} ${s.command} ${s.status.dispatcher || ""}`
        .toLowerCase()
        .includes(q),
  );
  return (
    <div className={styles.stack}>
      {error && (
        <Alert>
          Unable to load services. {error}; {rows ? "showing the last list and retrying" : "retrying"} automatically.
        </Alert>
      )}
      {!rows ? (
        <Skeleton label="Loading services…" lines={4} />
      ) : (
        <Panel aria-label="Services">
          <PanelHead
            label="Services"
            meta={
              <>
                Task schedules are{" "}
                <Button variant="link" onClick={onOpenRoutines}>
                  Routines
                </Button>
              </>
            }
          />
          <NodePills pills={pills} value={node} onChange={(v) => onNodeFilter?.(v || null)} />
          {!filtered?.length && (
            <ListEmpty
              total={rows.length}
              noun="services"
              empty="No services yet"
              onClear={onClearFilters}
            />
          )}
          {byNode(filtered || []).map(({ node, services }) => {
            const stale = Math.max(...services.map((s) => staleFor(s, secs, at) ?? 0));
            return (
              <section
                key={node ?? ""}
                className={styles.node}
                aria-label={node ? `Node ${node}` : "Not reported by a node"}
              >
                <h4 className={styles.nodeHead}>
                  {node ? (
                    <>
                      Node <span className={styles.mono}>{node}</span>
                    </>
                  ) : (
                    "Not reported by a node yet"
                  )}
                  {stale > 0 && (
                    <Tooltip
                      content={`The node has not reported for ${span(stale)}: these states may be out of date.`}
                    >
                      <span className={styles.stale} tabIndex={0}>
                        no report for {span(stale)}
                      </span>
                    </Tooltip>
                  )}
                </h4>
                <Table className={styles.table}>
                  <thead>
                    <tr>
                      <Th>Service</Th>
                      <Th className={styles.optional}>Kind</Th>
                      <Th>State</Th>
                      <Th numeric className={styles.optional}>
                        Restarts
                      </Th>
                      <Th>Uptime / next</Th>
                      <Th className={styles.optional}>Last exit</Th>
                    </tr>
                  </thead>
                  <tbody>
                    {services.map((s) => (
                      <tr
                        key={serviceKey(s)}
                        id={"service-" + serviceKey(s)}
                        data-interactive=""
                        aria-selected={isService(s, selected)}
                        onClick={(e) => onOpen(serviceKey(s), e.detail === 0)}
                      >
                        <Td data-label="Service">
                          {/* Keyboard target; clicks bubble to the row. */}
                          <button type="button" className={styles.rowButton}>
                            {s.name}
                          </button>
                          {/* Who owns it, then what it runs (in full in a Tooltip). */}
                          <div className={`${styles.sub} ${styles.owner}`}>
                            <span>{s.bot ? `bot ${s.bot}` : `owner ${serviceOwner(s)}`}</span>
                            <OneLine className={styles.command}>{s.command}</OneLine>
                          </div>
                        </Td>
                        <Td data-label="Kind" className={styles.optional}>
                          {serviceKind(s)}
                          {s.schedule && <div className={styles.sub}>{scheduleText(s)}</div>}
                        </Td>
                        <Td data-label="State">
                          <StateLabel s={s} />
                        </Td>
                        <Td data-label="Restarts" numeric zero={!s.status.restarts} className={styles.optional}>
                          {s.schedule ? "—" : s.status.restarts}
                        </Td>
                        <Td data-label="Uptime / next">{serviceTime(s, secs)}</Td>
                        <Td data-label="Last exit" mono className={styles.optional}>
                          {lastRun(s, secs)}
                        </Td>
                      </tr>
                    ))}
                  </tbody>
                </Table>
              </section>
            );
          })}
        </Panel>
      )}
    </div>
  );
}

type Logs = { text?: string; unavailable?: string };

// One service in the side pane: what it runs, its state and its recent log
// (a private read: the store's read session unlocks it). The facts stay
// generic (kind, timing, last result) so scheduled services fit too.
export function ServicePane({
  base,
  id,
  state: { rows, at },
  now,
  onClose,
}: {
  base: string;
  id: string;
  state: ServicesState;
  now: number;
  onClose: () => void;
}) {
  const s = rows?.find((x) => isService(x, id));
  const secs = Math.floor(now / 1000);
  return (
    <ItemPane
      id="service-detail"
      label="Service detail"
      kind="Service"
      badge={s && <StateLabel s={s} />}
      title={s?.name ?? id}
      actions={
        s && (
          <CopyMenu
            label="Service actions"
            items={[
              { label: "Copy link", text: () => itemLink("services", "service", serviceKey(s)) },
              { label: "Copy name", text: () => s.name },
              { label: "Copy command", text: () => s.command },
            ]}
          />
        )
      }
      onClose={onClose}
    >
      {!rows ? (
        <Skeleton label="Loading service…" lines={4} />
      ) : !s ? (
        <Alert>No service {id} on this server. It may have been removed; pick one from the list.</Alert>
      ) : (
        <>
          <Trouble s={s} />
          <Facts items={serviceFacts(s, secs, at)} />
          <ServiceLogs base={base} s={s} />
        </>
      )}
    </ItemPane>
  );
}

// What is wrong with the service, first in its pane: another node may still
// run it, a crash loop (the node
// restarts it with backoff) or the node's error, rather than one more fact.
function Trouble({ s }: { s: Service }) {
  const since = s.status.crash_loop_since;
  if (!since && !s.status.error && !s.waiting) return null;
  return (
    <Alert>
      {s.waiting && `It does not start here yet: ${s.waiting}`}
      {s.waiting && (since || s.status.error) && ". "}
      {since && `In a crash loop since ${new Date(since).toLocaleString()}: the node keeps restarting it with backoff. Its recent logs below show why.`}
      {since && s.status.error && " "}
      {s.status.error && `The node reports: ${s.status.error}`}
    </Alert>
  );
}

function serviceFacts(s: Service, now: number, at: number): Fact[] {
  const stale = staleFor(s, now, at);
  const time = (at?: string) => (at ? new Date(at).toLocaleString() : "—");
  const facts: Fact[] = [
    { label: "Owner", value: serviceOwner(s) },
    { label: "Node", value: s.status.dispatcher || "—", mono: true },
    { label: "Kind", value: serviceKind(s) },
    ...(s.schedule
      ? [
          { label: "Schedule", value: scheduleText(s) || "", wide: true },
          { label: "Timeout", value: span(s.schedule.timeout_seconds) },
          { label: "Catch-up", value: s.schedule.catch_up ? "one run after node downtime" : "off" },
          { label: "Next run", value: serviceTime(s, now) },
        ]
      : [
          { label: "Restart policy", value: s.restart },
          { label: "Restarts", value: String(s.status.restarts) },
          { label: "Uptime / next", value: serviceTime(s, now) },
        ]),
    { label: "Last exit", value: lastRun(s, now), mono: true },
    { label: "PID", value: s.status.pid ? String(s.status.pid) : "—" },
    { label: s.schedule ? "Last run" : "Started", value: time(s.status.started_at) },
    ...(s.schedule && s.status.finished_at
      ? [{ label: "Ended", value: time(s.status.finished_at) }]
      : []),
    {
      label: "Last report",
      value: s.status.reported_at
        ? `${time(s.status.reported_at)}${stale ? ` (${span(stale)} ago)` : ""}`
        : "—",
    },
    { label: "Command", value: s.command, wide: true, mono: true },
    { label: "Working directory", value: serviceFolder(s), wide: true },
  ];
  if (s.env && Object.keys(s.env).length)
    facts.push({ label: "Env", value: Object.keys(s.env).join(", "), wide: true, mono: true });
  return facts;
}

function ServiceLogs({ base, s }: { base: string; s: Service }) {
  const session = useStoreSession(base);
  const [logs, setLogs] = useState<Logs | null>(null);
  const [error, setError] = useState("");
  const url = `${base}/api/services/${encodeURIComponent(s.name)}/logs?lines=100`;
  useEffect(() => {
    if (!session.read) return;
    const c = new AbortController();
    let busy = false;
    const load = async () => {
      if (busy) return;
      busy = true;
      try {
        const v = await getJson<Logs>(url, { signal: c.signal });
        if (!c.signal.aborted) {
          setLogs(v);
          setError("");
        }
      } catch (e) {
        if (!c.signal.aborted) setError(readError(e));
      } finally {
        busy = false;
      }
    };
    void load();
    const timer = setInterval(load, 5000);
    return () => {
      c.abort();
      clearInterval(timer);
    };
  }, [url, session.read]);
  // The log scrolls inside the pane and follows its tail while the reader
  // is at it; scrolling up holds the position across refreshes.
  const log = useRef<HTMLPreElement>(null);
  const highlightEl = useRef<HTMLSpanElement>(null);
  const atTail = useRef(true);
  const highlightNeedle =
    typeof window !== "undefined" ? (new URLSearchParams(window.location.search).get("highlight")?.trim() ?? "") : "";
  const lines = logs?.text ? logs.text.split("\n") : [];
  let highlightIdx = -1;
  if (highlightNeedle && lines.length > 0) {
    const lower = highlightNeedle.toLowerCase();
    for (let i = lines.length - 1; i >= 0; i--) {
      if (lines[i]!.toLowerCase().includes(lower)) {
        highlightIdx = i;
        break;
      }
    }
  }
  useLayoutEffect(() => {
    const el = log.current;
    if (!el) return;
    if (highlightIdx >= 0 && highlightEl.current) {
      atTail.current = false;
      highlightEl.current.scrollIntoView?.({ block: "center" });
      return;
    }
    if (atTail.current) el.scrollTop = el.scrollHeight;
  }, [logs?.text, highlightIdx]);
  return (
    <PaneSection
      title="Recent logs"
      note="Last 100 lines from the node"
    >
      {session.read === null ? (
        <Skeleton label="Checking the read session…" lines={2} />
      ) : !session.read ? (
        <StoreUnlock
          base={base}
          reason="A service's log is its program's own output, a private read. Unlock with an owner API key to read it."
        />
      ) : error ? (
        <Alert>Unable to load logs. {error}; retrying automatically.</Alert>
      ) : !logs ? (
        <Skeleton label="Loading logs…" lines={4} />
      ) : logs.text !== undefined ? (
        logs.text.trim() ? (
          <CodeBlock
            ref={log}
            className={styles.log}
            tabIndex={0}
            aria-label="Log output"
            onScroll={(e) => {
              const el = e.currentTarget;
              atTail.current = el.scrollHeight - el.scrollTop - el.clientHeight < 4;
            }}
          >
            {highlightIdx >= 0
              ? lines.map((line, i) => (
                  <span
                    key={i}
                    ref={i === highlightIdx ? highlightEl : undefined}
                    className={styles.logLine}
                    data-highlighted={i === highlightIdx || undefined}
                  >
                    {line}
                    {i < lines.length - 1 ? "\n" : ""}
                  </span>
                ))
              : logs.text}
          </CodeBlock>
        ) : (
          <EmptyState>No output yet</EmptyState>
        )
      ) : (
        <Alert>Logs unavailable: {logs.unavailable || "no answer from the node"}</Alert>
      )}
    </PaneSection>
  );
}
