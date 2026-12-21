"use client";
// Placement, read-only (the portal displays, it has no placement controls
// or CLI hints): a bot's ordered allowed nodes, a task's pinned or requested
// node, and its rule's (node, runtime) tuples in order with the one chosen
// now, from `GET /api/runtime-config?task=|?bot=` (`plan`, `tuples`;
// crates/axe-core/src/placement.rs).
import { useEffect } from "react";
import { chosenNode, nodeIdOf, placementFrom, taskNodeOf, waitingFor, type PlacementView } from "@axe-os/ui";
import { useLive } from "../../lib/live-load";
import { getJson } from "../../lib/store";
import type { BotContext } from "../../lib/bots";
import { contextName } from "../../lib/wake-summary";
import { linkOf, titleOf, type NodeView } from "../../lib/nodes";
import { NodeChain, type ChainNode } from "../ui";
import { StateBadge } from "./side-pane";
import styles from "./placement.module.css";

/** Tuple states move with the fleet, not only with server changes. */
const REFRESH_MS = 15000;

/** The placement of a task (`task=<id>`) or bot (`bot=<name>`); null value from servers without tuples. */
export function usePlacement(base: string, query: string, revision: number, enabled = true) {
  const live = useLive(
    (signal) => getJson<unknown>(`${base}/api/runtime-config?${query}`, { signal }).then(placementFrom),
    `${base} ${query}`,
    revision,
    enabled,
  );
  const { refresh } = live;
  useEffect(() => {
    if (!enabled) return;
    const t = setInterval(refresh, REFRESH_MS);
    return () => clearInterval(t);
  }, [enabled, refresh]);
  return live;
}

/** The tuples in walk order as the chain shows them (`node/runtime`, by node title). */
export function tupleChain(s: PlacementView, nodes: NodeView[] | null | undefined): ChainNode[] {
  return s.tuples.map((t) => {
    const id = nodeIdOf(t.node);
    const runtime = t.runtime ?? t.entry;
    return {
      id: t.tuple,
      title: id ? `${titleOf(id, nodes)}/${runtime}` : t.tuple,
      state: t.draining && t.status !== "filtered" ? "draining" : t.status,
      why: t.why,
    };
  });
}

/** Node principals (`node:<id>`) with their titles and fleet state. */
export function nodesChain(principals: string[], nodes: NodeView[] | null | undefined): ChainNode[] {
  return principals.flatMap((p) => {
    const id = nodeIdOf(p);
    return id ? [{ id, title: titleOf(id, nodes), state: linkOf(id, nodes) }] : [];
  });
}

/** Where the list comes from: its rule or use layer, narrowed to a pinned or requested node. */
function orderSource(s: PlacementView): string {
  if (s.pinned) return "pinned by its first run; it waits there and never moves";
  if (s.requested) return "requested before its first run";
  return s.source ? s.source.replace(/^rule:(\d+)/, "rule $1") : "no rule";
}

/** The node of the tuple chosen now, or why none. */
function NextNode({ s, nodes }: { s: PlacementView; nodes: NodeView[] | null | undefined }) {
  const wait = waitingFor(s);
  if (wait) return <StateBadge tone="warn">waiting for {titleOf(wait, nodes)}</StateBadge>;
  const chosen = nodeIdOf(chosenNode(s));
  if (chosen) return <span className={styles.value}>{titleOf(chosen, nodes)}</span>;
  return <StateBadge tone="warn">no node ready: it waits</StateBadge>;
}

/**
 * The task pane's Node fact: `pinned_node ?? requested_node ?? auto`, a
 * `waiting for <node>` badge while its node is not live, and (for work not
 * done) its tuples in order with the one chosen now.
 */
export function TaskPlacement({
  base,
  task,
  revision,
  nodes,
}: {
  base: string;
  task: { id: number; state: string; pinned_node?: string; requested_node?: string };
  revision: number;
  nodes: NodeView[] | null | undefined;
}) {
  const own = taskNodeOf(task);
  const open = task.state !== "done";
  const live = usePlacement(base, `task=${task.id}`, revision, open);
  const s = open ? live.value : null;
  const wait = waitingFor(s);
  return (
    <div className={styles.task} data-placement={own.how}>
      <span className={styles.line}>
        <span className={styles.value}>{own.node ? titleOf(own.node, nodes) : "auto"}</span>
        <span className={styles.how}>
          {own.how === "pinned" ? "pinned" : own.how === "requested" ? "requested" : "picked at dispatch"}
        </span>
        {wait && <StateBadge tone="warn">waiting for {titleOf(wait, nodes)}</StateBadge>}
      </span>
      {s && s.tuples.length > 0 && !own.node && (
        <span className={styles.line}>
          <span className={styles.how}>Tries</span>
          <NodeChain label="Tuples in order" nodes={tupleChain(s, nodes)} chosen={s.chosen} />
        </span>
      )}
    </div>
  );
}

/**
 * A bot's placement, read-only: its allowed nodes in order (numbered, with
 * each node's state), the tuples its next wake tries in order and the node
 * that wake goes to now, and the node each context last ran on.
 */
export function BotPlacement({
  base,
  bot,
  allowed,
  revision,
  nodes,
}: {
  base: string;
  bot: string;
  allowed: string[];
  revision: number;
  nodes: NodeView[] | null | undefined;
}) {
  const { value: s, error } = usePlacement(base, `bot=${encodeURIComponent(bot)}`, revision);
  const contexts = useLive(
    (signal) =>
      getJson<unknown>(`${base}/api/bots/${encodeURIComponent(bot)}/contexts`, { signal }).then((v) =>
        Array.isArray(v) ? (v as BotContext[]) : [],
      ),
    `${base} ${bot}`,
    revision,
  ).value;
  const last = (contexts ?? []).flatMap((c) => {
    const id = nodeIdOf(c.last_node);
    return id ? [{ key: c.context_key, name: contextName(c.context_key, contexts ?? []), node: id }] : [];
  });
  return (
    <dl className={styles.facts} aria-label="Node placement">
      <div className={styles.fact}>
        <dt>Allowed nodes</dt>
        <dd>
          <NodeChain list label="Allowed nodes" nodes={nodesChain(allowed, nodes)} />
        </dd>
      </div>
      <div className={styles.fact}>
        <dt>Next wake tries</dt>
        <dd>
          {s ? (
            <>
              <NodeChain label="Next wake tries" nodes={tupleChain(s, nodes)} chosen={s.chosen} />
              <span className={styles.source}>{orderSource(s)}</span>
            </>
          ) : (
            <span className={styles.how}>{error ? `Not available: ${error}` : "Checking…"}</span>
          )}
        </dd>
      </div>
      <div className={styles.fact}>
        <dt>Runs now on</dt>
        <dd>{s ? <NextNode s={s} nodes={nodes} /> : <span className={styles.how}>–</span>}</dd>
      </div>
      {last.length > 0 && (
        <div className={styles.fact}>
          <dt>Last ran on</dt>
          <dd>
            <ul className={styles.contexts} aria-label="Last node by context">
              {last.map((c) => (
                <li key={c.key} data-context={c.key}>
                  <span className={styles.how}>{c.name}</span> <span className={styles.value}>{titleOf(c.node, nodes)}</span>
                </li>
              ))}
            </ul>
          </dd>
        </div>
      )}
    </dl>
  );
}
