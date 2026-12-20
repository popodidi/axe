"use client";
// Two-stage placement, read-only (multi-node phase 3, task 4143; store doc
// harvis/docs/decisions/axe-multi-node-affinity-dispatch.md §2.4, §6.2;
// owner msg #5412: the portal displays, it has no placement controls or CLI
// hints): a bot's ordered allowed nodes, a task's pinned or requested node,
// and Stage 1's candidate chain with the node it picks now, from
// `GET /api/runtime-config?task=|?bot=` (`stage1`).
import { useEffect } from "react";
import { nodeIdOf, stage1From, taskNodeOf, waitingFor, type Stage1View } from "@axe-os/ui";
import { useLive } from "../../lib/live-load";
import { getJson } from "../../lib/store";
import type { BotContext } from "../../lib/bots";
import { contextName } from "../../lib/wake-summary";
import { linkOf, onText, titleOf, type NodeView } from "../../lib/nodes";
import { NodeChain, type ChainNode } from "../ui";
import { StateBadge } from "./side-pane";
import styles from "./placement.module.css";

/** Candidate states move with the fleet, not only with server changes. */
const REFRESH_MS = 15000;

/** Stage 1 of a task (`task=<id>`) or bot (`bot=<name>`); null value before v60 servers. */
export function useStage1(base: string, query: string, revision: number, enabled = true) {
  const live = useLive(
    (signal) => getJson<unknown>(`${base}/api/runtime-config?${query}`, { signal }).then(stage1From),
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

/** Stage 1's candidates in order as the chain shows them. */
export function candidateChain(s: Stage1View, nodes: NodeView[] | null | undefined): ChainNode[] {
  return s.candidates.flatMap((c) => {
    const id = nodeIdOf(c.node);
    return id ? [{ id, title: titleOf(id, nodes), state: c.state }] : [];
  });
}

/** Node principals (`node:<id>`) with their titles and fleet state. */
export function nodesChain(principals: string[], nodes: NodeView[] | null | undefined): ChainNode[] {
  return principals.flatMap((p) => {
    const id = nodeIdOf(p);
    return id ? [{ id, title: titleOf(id, nodes), state: linkOf(id, nodes) }] : [];
  });
}

/** Where the order comes from: the winning `--on` rule, else the allowed order. */
function orderSource(s: Stage1View, nodes: NodeView[] | null | undefined): string {
  if (s.pinned) return "pinned by its first run; it waits there and never moves";
  if (s.requested) return "requested before its first run";
  if (!s.rule) return "allowed-node order";
  const targets = onText(s.on, (id) => titleOf(id, nodes));
  return `${s.rule.replace(/^rule:(\d+)/, "rule $1")}${targets.length ? ` · on ${targets.join(", ")}` : ""}`;
}

/** The node Stage 1 picks now, or why none. */
function NextNode({ s, nodes }: { s: Stage1View; nodes: NodeView[] | null | undefined }) {
  const wait = waitingFor(s);
  if (wait) return <StateBadge tone="warn">waiting for {titleOf(wait, nodes)}</StateBadge>;
  const chosen = nodeIdOf(s.chosen);
  if (chosen) return <span className={styles.value}>{titleOf(chosen, nodes)}</span>;
  return <StateBadge tone="warn">no node ready: it waits</StateBadge>;
}

/**
 * The task pane's Node fact: `pinned_node ?? requested_node ?? auto`, a
 * `waiting for <node>` badge while its node is not live, and (for work not
 * done) Stage 1's candidates with the one it picks now.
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
  const live = useStage1(base, `task=${task.id}`, revision, open);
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
      {s && s.candidates.length > 0 && !own.node && (
        <span className={styles.line}>
          <span className={styles.how}>Candidates</span>
          <NodeChain label="Candidate nodes" nodes={candidateChain(s, nodes)} chosen={nodeIdOf(s.chosen)} />
        </span>
      )}
    </div>
  );
}

/**
 * A bot's placement, read-only: its allowed nodes in order (numbered, with
 * each node's state), Stage 1's candidate chain for its next wake and the
 * node that wake goes to now, and the node each context last ran on.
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
  const { value: s, error } = useStage1(base, `bot=${encodeURIComponent(bot)}`, revision);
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
              <NodeChain label="Next wake tries" nodes={candidateChain(s, nodes)} chosen={nodeIdOf(s.chosen)} />
              <span className={styles.source}>{orderSource(s, nodes)}</span>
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
