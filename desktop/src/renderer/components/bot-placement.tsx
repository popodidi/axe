/**
 * A multi-node bot's placement in the status line above the composer, read-
 * only (store doc harvis/docs/decisions/axe-multi-node-affinity-dispatch.md
 * §2.4, §6.2; task 4143): the nodes its next wake tries in order with each
 * one's state, the one it goes to now marked `now`. From
 * `GET /api/runtime-config?bot=` (`getPlacement`), read again when the
 * fleet's states change. A bot on one node shows nothing (single-node parity).
 */
import { useEffect, useState } from "react";
import { NodeChain, nodeIdOf, stage1From, type ChainNode, type Stage1View } from "@axe-os/ui";
import type { NodeSummary } from "../../shared/api-types";
import { useAxe } from "../api";
import { useHubBots, useHubNodes } from "../hub-client";
import { nodeTitleOf } from "../node-title";
import styles from "./bot-placement.module.css";

/** How often the placement is read again while shown. */
const REFRESH_MS = 30000;

/** Stage 1's candidates as the chain shows them. */
export function chainOf(s: Stage1View, nodes: NodeSummary[] | undefined): ChainNode[] {
  return s.candidates.flatMap((c) => {
    const id = nodeIdOf(c.node);
    return id ? [{ id, title: nodeTitleOf(id, nodes), state: c.state }] : [];
  });
}

export function BotPlacement({ bot }: { bot: string }) {
  const api = useAxe();
  const bots = useHubBots().data;
  const allowed = bots?.find((b) => b.name === bot)?.allowed_nodes ?? [];
  const multi = allowed.length > 1;
  // Only a multi-node bot reads the fleet (titles, and states to read again on).
  const nodes = useHubNodes(multi, false).data;
  const fleetKey = (nodes ?? []).map((n) => `${n.name}:${n.state}:${n.connected}`).join(",");
  const [placement, setPlacement] = useState<{ bot: string; s: Stage1View | null } | null>(null);
  useEffect(() => {
    if (!multi) return;
    let live = true;
    const load = () =>
      void api.getPlacement({ bot }).then((r) => {
        if (live && r.ok) setPlacement({ bot, s: stage1From(r.value) });
      });
    load();
    const t = setInterval(load, REFRESH_MS);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [api, bot, multi, fleetKey]);
  const s = placement?.bot === bot ? placement.s : null;
  if (!multi || !s || !s.candidates.length) return null;
  return (
    <span className={styles.placement} data-testid="bot-placement">
      <span className={styles.on}>on</span>
      <NodeChain className={styles.chain} label={`${bot}'s next wake tries`} nodes={chainOf(s, nodes)} chosen={nodeIdOf(s.chosen)} />
    </span>
  );
}
