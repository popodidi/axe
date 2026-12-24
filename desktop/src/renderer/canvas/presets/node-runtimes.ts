/**
 * Every node's runtimes for the overviews that group them (`axe.pulse`,
 * `axe.fleet`): one `runtimes.list` view per connected node, so a node that
 * fails or answers late holds up only its own group.
 */
import { useEffect, useMemo, useState } from "react";
import type { NodeSummary, RuntimeReport } from "@axe-os/api-types";
import type { NodesListSnapshot, RuntimesListSnapshot } from "@axe-os/data-hub";
import type { CanvasBoxHost } from "../../../shared/canvas/contract";

export type NodeRuntimes = {
  /** The node's id; empty for the server's default node (no node listed). */
  key: string;
  node: NodeSummary | null;
  state: "loading" | "ready" | "failed" | "offline";
  /** None unless `ready`. */
  runtimes: readonly RuntimeReport[];
  /** Display names by harness. */
  harnesses: Readonly<Record<string, string>>;
  error: string | null;
};

/** What a group without rows reads. */
export const GROUP_NOTE = { loading: "Loading…", ready: "No runtimes yet", failed: "Unavailable", offline: "Offline" } as const;

function groupOf(node: NodeSummary | null, snap: RuntimesListSnapshot | undefined, only: boolean): NodeRuntimes {
  // An offline node's list is its last report, not what it can run now.
  const offline = !only && node?.connected === false;
  const failed = snap?.status === "error" && (!only || !snap.view);
  const state = offline ? "offline" : failed ? "failed" : snap?.view ? "ready" : "loading";
  const view = state === "ready" ? snap?.view : null;
  return {
    key: node?.name ?? "",
    node,
    state,
    runtimes: view?.runtimes ?? [],
    harnesses: Object.fromEntries((view?.harnesses ?? []).map((h) => [h.harness, h.display])),
    error: snap?.error ?? null,
  };
}

/**
 * A group per node, in the order of `list` (the nodes of `nodes`). With no
 * node to name (none yet, or the list failed) it is the default node's alone.
 */
export function useNodeRuntimes(host: CanvasBoxHost, nodes: NodesListSnapshot | null, list: readonly NodeSummary[]): readonly NodeRuntimes[] {
  const [snaps, setSnaps] = useState<Readonly<Record<string, RuntimesListSnapshot>>>({});
  const settled = nodes?.status === "ready" || nodes?.status === "error";
  const only = list.length <= 1;
  const asked = JSON.stringify(list.length > 0 ? list.filter((n) => only || n.connected).map((n) => n.name).sort() : settled ? [""] : []);
  useEffect(() => {
    const offs = (JSON.parse(asked) as string[]).map((node) =>
      host.hub.subscribe({ kind: "runtimes.list", ...(node ? { node } : {}) }, (s) => setSnaps((m) => ({ ...m, [node]: s }))),
    );
    return () => offs.forEach((off) => off());
  }, [host, asked]);
  return useMemo(
    () => (list.length > 0 ? list.map((n) => groupOf(n, snaps[n.name], only)) : [groupOf(null, snaps[""], true)]),
    [list, snaps, only],
  );
}
