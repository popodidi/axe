/**
 * Bundled `axe.service` preset (`canvas.widget.v1`, Tier 1, read-only):
 * state, what happened, a link to its bot's chat, and the last 100 log lines
 * rendered via the Services widget's shared words and `Blocks`.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Alert, fullDate, PaneSection, Skeleton } from "@axe-os/ui";
import type { InboxListSnapshot, NodesListSnapshot, ServiceLogsSnapshot, ServicesListSnapshot } from "@axe-os/data-hub";
import {
  type CanvasBoxHost,
  describeServiceView,
  type PaneInstance,
  SERVICE_LOG_LINES,
  serviceLogBlocks,
} from "@axe-os/client-core";
import { usePageFind } from "../../find/find";
import { linkOptions } from "../../link-router";
import { Blocks, type BlockContext } from "../blocks";
import { useLinkDispatch } from "../link-context";
import styles from "./item-preview.module.css";

const NOOP_VALUES = {};

export function ServicePreset({ pane, host }: { pane: PaneInstance; host: CanvasBoxHost }) {
  usePageFind();
  const links = useLinkDispatch();
  const name = String(pane.bindings.name ?? "").trim();

  const [servicesSnap, setServicesSnap] = useState<ServicesListSnapshot | null>(null);
  const [nodesSnap, setNodesSnap] = useState<NodesListSnapshot | null>(null);
  const [logSnap, setLogSnap] = useState<ServiceLogsSnapshot | null>(null);
  const [inboxSnap, setInboxSnap] = useState<InboxListSnapshot | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, []);

  useEffect(() => {
    if (!name) return;
    const unsubServices = host.hub.subscribe({ kind: "services.list" }, (s) => setServicesSnap(s));
    const unsubNodes = host.hub.subscribe({ kind: "nodes.list" }, (s) => setNodesSnap(s));
    const unsubInbox = host.hub.subscribe({ kind: "inbox.list" }, (s) => setInboxSnap(s));
    return () => {
      unsubServices();
      unsubNodes();
      unsubInbox();
    };
  }, [host, name]);

  const service = useMemo(() => {
    const list = servicesSnap?.services ?? [];
    return list.find((s) => s.name === name) ?? null;
  }, [servicesSnap, name]);

  const servicesReady = servicesSnap?.status === "ready";
  const shouldReadLog = Boolean(name) && (!servicesReady || service !== null);

  useEffect(() => {
    if (!shouldReadLog) return;
    return host.hub.subscribe({ kind: "service.logs", name, lines: SERVICE_LOG_LINES }, (s) => setLogSnap(s));
  }, [host, name, shouldReadLog]);

  const inboxEvents = useMemo(() => {
    const group = inboxSnap?.groups?.find((g) => g.group === `service:${name}`);
    return group?.events ?? [];
  }, [inboxSnap, name]);

  const model = useMemo(
    () =>
      describeServiceView({
        name,
        service,
        nodes: nodesSnap?.nodes ?? [],
        nodesReady: nodesSnap?.status === "ready",
        events: inboxEvents,
        nowMs,
      }),
    [name, service, nodesSnap, inboxEvents, nowMs],
  );

  useEffect(() => {
    if (!servicesSnap || servicesSnap.status === "loading" || servicesSnap.status === "idle") {
      host.setReadiness("loading");
      host.setTitle(name || "Service");
    } else if (servicesSnap.status === "error") {
      host.setReadiness("error", servicesSnap.error ?? "Failed to load service");
      host.setTitle(name || "Service", { text: "Error", tone: "danger" });
    } else {
      host.setReadiness("ready");
      host.setTitle("Service", model.badge);
    }
  }, [host, name, servicesSnap, model.title, model.badge]);

  const openBotChat = useCallback(
    (bot: string, e: React.MouseEvent) => {
      void links?.openLink(`bot:${bot}`, linkOptions(e));
    },
    [links],
  );

  const blockCtx = useMemo<BlockContext>(
    () => ({
      name: "service",
      paneId: pane.paneId,
      shown: null,
      typed: NOOP_VALUES,
      act: () => {},
      type: () => {},
      manage: () => {},
    }),
    [pane.paneId],
  );

  const highlightEventId = typeof pane.config.highlightEventId === "number" ? pane.config.highlightEventId : null;
  const highlightNeedle = typeof pane.config.highlight === "string" ? pane.config.highlight.trim().toLowerCase() : null;
  const highlightedEventId = useMemo(() => {
    if (highlightEventId !== null && model.recentEvents.some((ev) => ev.id === highlightEventId)) {
      return highlightEventId;
    }
    if (highlightNeedle) {
      const hit = model.recentEvents.find(
        (ev) => ev.body.toLowerCase().includes(highlightNeedle) || ev.title.toLowerCase().includes(highlightNeedle),
      );
      if (hit) return hit.id;
    }
    return null;
  }, [highlightEventId, highlightNeedle, model.recentEvents]);

  const highlightedEventRef = useRef<HTMLLIElement | null>(null);
  useEffect(() => {
    if (highlightedEventId !== null) {
      highlightedEventRef.current?.scrollIntoView?.({ block: "center" });
    }
  }, [highlightedEventId]);

  if (!servicesSnap || servicesSnap.status === "loading" || servicesSnap.status === "idle") {
    return (
      <div className={styles.stateBox}>
        <Skeleton label={`Loading service ${name}…`} lines={3} />
      </div>
    );
  }

  if (servicesSnap.status === "error") {
    return (
      <div className={styles.stateBox}>
        <Alert>
          Unable to open service {name}: {servicesSnap.error ?? "Unknown error"}
        </Alert>
      </div>
    );
  }

  const activeLogSnap = shouldReadLog && logSnap?.name === name ? logSnap : undefined;
  const logBlocks = service ? serviceLogBlocks(service.name, activeLogSnap) : null;

  return (
    <div className={styles.root} data-testid={`service-preset-${pane.paneId}`}>
      <div className={styles.headBlock}>
        <div className={styles.titleRow}>
          <h2 className={styles.title}>{model.title}</h2>
          {model.botName && (
            <button
              data-command="link.open"
              type="button"
              className={styles.chatAction}
              data-testid={`service-bot-chat-${pane.paneId}`}
              data-link={`bot:${model.botName}`}
              onClick={(e) => openBotChat(model.botName!, e)}
            >
              Open {model.botName} chat
            </button>
          )}
        </div>
      </div>

      <div className={styles.summary}>
        {model.whatHappened && (
          <div
            className={styles.callout}
            role="note"
            data-tone={model.whatHappened.tone}
            data-testid={`service-what-happened-${pane.paneId}`}
          >
            <span className={styles.calloutHeading}>{model.whatHappened.heading}</span>
            <span className={styles.calloutDetail}>{model.whatHappened.detail}</span>
          </div>
        )}

        {model.found && (
          <dl className={styles.meta} aria-label="Service metadata">
            <div className={styles.metaRow}>
              {model.botName && (
                <div className={styles.metaItem}>
                  <dt className={styles.metaLabel}>Bot</dt>
                  <dd className={styles.metaValue}>
                    <button
                      data-command="link.open"
                      type="button"
                      className={styles.botLink}
                      data-link={`bot:${model.botName}`}
                      onClick={(e) => openBotChat(model.botName!, e)}
                    >
                      {model.botName}
                    </button>
                  </dd>
                </div>
              )}
              {model.kindLabel && (
                <div className={styles.metaItem}>
                  <dt className={styles.metaLabel}>Kind</dt>
                  <dd className={styles.metaValue}>{model.kindLabel}</dd>
                </div>
              )}
              {model.schedule && (
                <div className={styles.metaItem}>
                  <dt className={styles.metaLabel}>Schedule</dt>
                  <dd className={`${styles.metaValue} ${styles.metaMono}`}>{model.schedule}</dd>
                </div>
              )}
              {model.nodeLabel && (
                <div className={styles.metaItem}>
                  <dt className={styles.metaLabel}>Node</dt>
                  <dd className={styles.metaValue}>{model.nodeLabel}</dd>
                </div>
              )}
              {model.timeText && (
                <div className={styles.metaItem}>
                  <dt className={styles.metaLabel}>Timing</dt>
                  <dd className={styles.metaValue}>{model.timeText}</dd>
                </div>
              )}
              {model.restarts > 0 && (
                <div className={styles.metaItem}>
                  <dt className={styles.metaLabel}>Restarts</dt>
                  <dd className={styles.metaValue}>{String(model.restarts)}</dd>
                </div>
              )}
              {model.lastExit && (
                <div className={styles.metaItem}>
                  <dt className={styles.metaLabel}>Last exit</dt>
                  <dd className={`${styles.metaValue} ${styles.metaMono}`}>{model.lastExit}</dd>
                </div>
              )}
            </div>
            {model.labels.length > 0 && (
              <div className={styles.metaLabelsRow}>
                <dt className={styles.metaLabel}>Labels</dt>
                <dd className={styles.metaLabelsValue}>
                  <span className={styles.labelChips}>
                    {model.labels.map((label) => (
                      <span key={label} className={styles.labelChip}>
                        {label}
                      </span>
                    ))}
                  </span>
                </dd>
              </div>
            )}
          </dl>
        )}
      </div>

      {logBlocks && (
        <PaneSection title="Log">
          <div className={styles.logSection} data-testid={`service-log-${pane.paneId}`}>
            <Blocks blocks={logBlocks} ctx={blockCtx} />
          </div>
        </PaneSection>
      )}

      {model.recentEvents.length > 0 && (
        <PaneSection title="Recent events">
          <ul className={styles.list} data-testid={`service-events-${pane.paneId}`}>
            {model.recentEvents.map((ev) => {
              const isHighlighted = ev.id === highlightedEventId;
              return (
                <li
                  key={ev.id}
                  ref={isHighlighted ? highlightedEventRef : undefined}
                  className={styles.eventRow}
                  data-highlighted={isHighlighted || undefined}
                >
                  <div className={styles.eventHead}>
                    <span className={styles.eventTitle}>{ev.title}</span>
                    {ev.createdAt && <span className={styles.eventTime}>{fullDate(ev.createdAt)}</span>}
                  </div>
                  {ev.body && <p className={styles.eventBody}>{ev.body}</p>}
                </li>
              );
            })}
          </ul>
        </PaneSection>
      )}
    </div>
  );
}
