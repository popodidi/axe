"use client";
// A read-only node order (store doc
// harvis/docs/decisions/axe-multi-node-affinity-dispatch.md §2.4, §6.2):
// Stage 1's candidates inline (`mac live · now → vm offline`) or a bot's
// allowed nodes as a numbered list. Shared by the Web Portal and Axe
// Desktop; display only, no controls. State is always text; colour only
// seconds it (offline and draining in the warning tone).
import type { NodeLink } from "../lib/placement";
import { cx } from "./cx";
import styles from "./node-chain.module.css";

export type ChainNode = {
  /** Its id (`mac`): the key, and `data-node`. */
  id: string;
  /** What people call it (a host name for a generated id). */
  title: string;
  /** Its state; none when unknown. */
  state?: NodeLink | null;
};

/**
 * Nodes in order. `chosen`: the one Stage 1 picks now, marked `now`.
 * `list`: one numbered row each (allowed nodes); else one line joined by →.
 */
export function NodeChain({
  nodes,
  label,
  chosen,
  list = false,
  className,
}: {
  nodes: ChainNode[];
  label: string;
  chosen?: string | null;
  list?: boolean;
  className?: string;
}) {
  if (!nodes.length) return <span className={styles.none}>none</span>;
  return (
    <ol className={cx(list ? styles.list : styles.chain, className)} aria-label={label}>
      {nodes.map((n) => (
        <li key={n.id} className={styles.node} data-node={n.id} data-state={n.state ?? undefined} aria-current={chosen === n.id || undefined}>
          <span className={styles.title}>{n.title}</span>
          {n.state && <span className={styles.state}>{n.state}</span>}
          {chosen === n.id && <span className={styles.now}>now</span>}
        </li>
      ))}
    </ol>
  );
}
