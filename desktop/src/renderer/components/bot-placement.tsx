/**
 * A multi-node bot's placement in the status line above the composer, read-
 * only (store doc harvis/docs/decisions/axe-multi-node-affinity-dispatch.md
 * §2.4, §6.2): the (node, runtime) tuple its next wake goes to now (the first
 * when none is chosen) with its status, and on hover or keyboard focus a
 * card with every tuple it tries in order (task 4334). From
 * `GET /api/runtime-config?bot=` (`getPlacement`), read again when
 * the server names a change it shows and when its pane is shown again. A bot on one node shows nothing (single-node parity).
 */
import { useCallback, useRef, useState } from "react";
import { NodeChain, nodeIdOf, placementFrom, Tooltip, type ChainNode, type PlacementView } from "@axe-os/ui";
import type { NodeSummary } from "../../shared/api-types";
import { useAxe } from "../api";
import { useHubActive, useHubBots, useHubNodes, useTopicRead } from "../hub-client";
import { nodeTitleOf } from "@axe-os/client-core";
import styles from "./bot-placement.module.css";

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
  // Only a multi-node bot reads the fleet (titles).
  const nodes = useHubNodes(multi).data;
  const [placement, setPlacement] = useState<{ bot: string; s: PlacementView | null } | null>(null);
  // The reads asked and the newest one shown: a late answer never replaces a newer one.
  const asked = useRef(0);
  const landed = useRef(0);
  const read = useCallback(() => {
    const n = ++asked.current;
    void api.getPlacement({ bot }).then((r) => {
      if (n < landed.current || !r.ok) return;
      landed.current = n;
      setPlacement({ bot, s: placementFrom(r.value) });
    });
  }, [api, bot]);
  useTopicRead(read, ["runtimes", "node", "bots", "bot", "tasks"], multi && shown);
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
