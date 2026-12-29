/**
 * Every node's runtimes for `axe.pulse`, grouped as `axe.fleet` groups them:
 * one `runtimes.list` view per connected node, so a node that fails or
 * answers late holds up only its own group.
 */
import { useEffect, useMemo, useState } from "react";
import type { NodeSummary } from "@axe-os/api-types";
import { runtimeGroups, runtimeNodes, type NodeRuntimes } from "@axe-os/client-core";
import type { NodesListSnapshot, RuntimesListSnapshot } from "@axe-os/data-hub";
import type { CanvasBoxHost } from "../../../shared/canvas/contract";

/**
 * A group per node, in the order of `list` (the nodes of `nodes`). With no
 * node to name (none yet, or the list failed) it is the default node's alone.
 */
export function useNodeRuntimes(host: CanvasBoxHost, nodes: NodesListSnapshot | null, list: readonly NodeSummary[]): readonly NodeRuntimes[] {
  const [snaps, setSnaps] = useState<Readonly<Record<string, RuntimesListSnapshot>>>({});
  const settled = nodes?.status === "ready" || nodes?.status === "error";
  const asked = JSON.stringify(runtimeNodes(list, settled));
  useEffect(() => {
    const offs = (JSON.parse(asked) as string[]).map((node) =>
      host.hub.subscribe({ kind: "runtimes.list", ...(node ? { node } : {}) }, (s) => setSnaps((m) => ({ ...m, [node]: s }))),
    );
    return () => offs.forEach((off) => off());
  }, [host, asked]);
  return useMemo(() => runtimeGroups(list, (node) => snaps[node]), [list, snaps]);
}
