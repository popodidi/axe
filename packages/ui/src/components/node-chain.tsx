"use client";
// A read-only order: a rule's (node, runtime) tuples inline
// (`mac/claude-1 out → vm/claude-1 live now`, crates/axe-core/src/placement.rs)
// or a bot's allowed nodes as a numbered list. Shared by the Web Portal and Axe
// Desktop; display only, no controls. State is always text; colour only
// seconds it (offline and draining in the warning tone).
import type { NodeLink, TupleStatus } from "../lib/placement";
import { cx } from "./cx";
import styles from "./node-chain.module.css";

export type ChainNode = {
  /** Its id (`mac`, or a tuple's `mac/claude-1`): the key, and `data-node`. */
  id: string;
  /** What people call it (a host name for a generated id). */
  title: string;
  /** Its state; none when unknown. */
  state?: NodeLink | TupleStatus | null;
  /** Why it has that state (a tuple out or filtered), shown after it. */
  why?: string | null;
};

/**
 * Nodes or tuples in order. `chosen`: the one picked now, marked `now`.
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
          {n.state && <span className={styles.state}>{n.why ? `${n.state}: ${n.why}` : n.state}</span>}
          {chosen === n.id && <span className={styles.now}>now</span>}
        </li>
      ))}
    </ol>
  );
}
