/**
 * What Settings → Runtimes shows: every node's runtimes with who runs on
 * them, what is wrong on top, and the one thing that fixes it. The last data
 * of each profile is kept in memory with its time, so it stays readable while
 * the server is away.
 */
import { runtimeNodes } from "@axe-os/client-core";
import { runtimeNode, type RuntimeNode } from "@axe-os/client-core/runtime-rows";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useAxe } from "./api";
import { hubClientFor, useHubNodes } from "./hub-client";

export { fixOf, menuOf, rowsOf, toneOf, when, type Fix, type RuntimeNode, type RuntimeRow } from "@axe-os/client-core/runtime-rows";

export type RuntimesData = {
  nodes: RuntimeNode[];
  /** The first answers are not in yet. */
  loading: boolean;
  /** Which nodes there are is known. */
  settled: boolean;
  /** Why the nodes could not be read. */
  error: string | null;
  /** When this was last true (ms); null while connected. */
  since: number | null;
};

type Kept = { nodes: RuntimeNode[]; at: number };
const kept = new Map<string, Kept>();
/** Forgets what is kept (tests). */
export const forgetRuntimes = () => kept.clear();

/** Every node's runtimes of `profile`'s server; `connected`: the app reaches it. */
export function useRuntimes(profile: string, connected: boolean, enabled = true): RuntimesData {
  const api = useAxe();
  const listed = useHubNodes(enabled);
  const list = useMemo(() => listed.data ?? [], [listed.data]);
  const settled = !listed.isPending;
  // Also a node that is offline: its last report says what is on it.
  const names = list.length > 0 ? list.map((n) => n.name).sort() : enabled ? runtimeNodes(list, settled) : [];
  const asked = JSON.stringify(names);
  const subscribe = useCallback(
    (changed: () => void) => {
      const offs = (JSON.parse(asked) as string[]).map((node) => hubClientFor(api).subscribe({ kind: "runtimes.list", ...(node ? { node } : {}) }, changed));
      return () => offs.forEach((off) => off());
    },
    [api, asked],
  );
  const [version, setVersion] = useState(0);
  useEffect(() => {
    // The view may have answered before this effect ran.
    const off = subscribe(() => setVersion((n) => n + 1));
    void Promise.resolve().then(() => setVersion((n) => n + 1));
    return off;
  }, [subscribe]);
  const live = useMemo(() => {
    void version;
    const snap = (node: string) => hubClientFor(api).getSnapshot({ kind: "runtimes.list", ...(node ? { node } : {}) });
    return list.length > 0 ? list.map((n) => runtimeNode(n, snap(n.name))) : (JSON.parse(asked) as string[]).map((node) => runtimeNode(null, snap(node)));
  }, [api, list, asked, version]);
  const has = live.some((n) => n.view);
  const [lost, setLost] = useState<Kept | null>(null);
  const last = useRef<Kept | null>(null);
  useEffect(() => {
    if (!enabled) return;
    if (!connected) return void Promise.resolve().then(() => setLost(last.current ?? kept.get(profile) ?? null));
    void Promise.resolve().then(() => setLost(null));
    if (!has) return;
    const keep = () => {
      last.current = { nodes: live, at: Date.now() };
      kept.set(profile, last.current);
    };
    keep();
    // Connected, what is shown is current: the time it was last true is when that ends.
    return keep;
  }, [profile, connected, enabled, has, live]);
  const old = connected ? null : lost;
  const shown = old && !has ? old.nodes : live;
  const nodes = useMemo(() => (connected ? shown : shown.map((n) => ({ ...n, old: true as const }))), [connected, shown]);
  return {
    nodes,
    loading: connected && !has && !live.some((n) => n.error) && (!settled || live.length > 0),
    settled,
    error: listed.error?.message ?? null,
    since: connected ? null : (old?.at ?? null),
  };
}
