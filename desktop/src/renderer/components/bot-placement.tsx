/**
 * A multi-node bot's placement in the status line above the composer, read-
 * only (store doc harvis/docs/decisions/axe-multi-node-affinity-dispatch.md
 * §2.4, §6.2): the (node, runtime) tuple its next wake goes to now (the first
 * when none is chosen) with its status, and on hover or keyboard focus a
 * card with every tuple it tries in order (task 4334). From
 * `GET /api/runtime-config?bot=` (`getPlacement`), read again when the
 * fleet's states change and when its pane is shown again. A bot on one node shows nothing (single-node parity).
 */
import { useEffect, useState } from "react";
import { NodeChain, nodeIdOf, placementFrom, Tooltip, type ChainNode, type PlacementView } from "@axe-os/ui";
import type { NodeSummary } from "../../shared/api-types";
import { useAxe } from "../api";
import { useHubActive, useHubBots, useHubNodes } from "../hub-client";
import { nodeTitleOf } from "../node-title";
import styles from "./bot-placement.module.css";

/** How often the placement is read again while shown. */
const REFRESH_MS = 30000;

/** The tuples in walk order as the chain shows them (`node/runtime`, by node title). */
export function chainOf(s: PlacementView, nodes: NodeSummary[] | undefined): ChainNode[] {
  return s.tuples.map((t) => {
    const id = nodeIdOf(t.node);
    const runtime = t.runtime ?? t.entry;
    return {
      id: t.tuple,
      title: id ? `${nodeTitleOf(id, nodes)}/${runtime}` : t.tuple,
      state: t.draining && t.status !== "filtered" ? "draining" : t.status,
      why: t.why,
    };
  });
}

export function BotPlacement({ bot }: { bot: string }) {
  const api = useAxe();
  const shown = useHubActive();
  const bots = useHubBots().data;
  const allowed = bots?.find((b) => b.name === bot)?.allowed_nodes ?? [];
  const multi = allowed.length > 1;
  // Only a multi-node bot reads the fleet (titles, and states to read again on).
  const nodes = useHubNodes(multi, false).data;
  const fleetKey = (nodes ?? []).map((n) => `${n.name}:${n.state}:${n.connected}`).join(",");
  const [placement, setPlacement] = useState<{ bot: string; s: PlacementView | null } | null>(null);
  useEffect(() => {
    if (!multi || !shown) return;
    let live = true;
    const load = () =>
      void api.getPlacement({ bot }).then((r) => {
        if (live && r.ok) setPlacement({ bot, s: placementFrom(r.value) });
      });
    load();
    const t = setInterval(load, REFRESH_MS);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [api, bot, multi, shown, fleetKey]);
  const s = placement?.bot === bot ? placement.s : null;
  if (!multi || !s || !s.tuples.length) return null;
  const chain = chainOf(s, nodes);
  const now = chain.find((n) => n.id === s.chosen) ?? chain[0];
  const card = (
    <span className={styles.card}>
      <span className={styles.cardTitle}>Next wake tries</span>
      <NodeChain list className={styles.cardChain} label={`${bot}'s next wake tries`} nodes={chain} chosen={s.chosen} />
    </span>
  );
  // One wrapping row one line tall: when the tuple does not fit it drops out
  // of view whole, never clipped mid-word.
  return (
    <span className={styles.placement} data-testid="bot-placement">
      <Tooltip content={card}>
        <span className={styles.tuple} tabIndex={0} data-testid="bot-placement-now">
          <span className={styles.on}>on</span>
          <NodeChain className={styles.chain} label={`${bot}'s next wake`} nodes={[now]} chosen={s.chosen} />
        </span>
      </Tooltip>
    </span>
  );
}
