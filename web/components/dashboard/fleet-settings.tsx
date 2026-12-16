"use client";
// Settings' cross-node sections (multi-node phase 3, task 3644; store doc
// harvis/docs/decisions/axe-multi-node-ux.md and the signed-off Quiet
// mockup): the Runtimes matrix (nodes x harnesses, each node's admission,
// an add or login in place, Manage in the node's Runtimes tab) and Rules
// (each selection rule's match, what it selects, the bot and node it runs
// on and whether that node has a ready runtime for it).
import { useImperativeHandle, useState, type RefObject } from "react";
import { useLive } from "../../lib/live-load";
import { getJson } from "../../lib/store";
import {
  enrolled,
  matchText,
  matrixHarnesses,
  needsAttention,
  nodeStatus,
  platform,
  ready,
  ruleBot,
  ruleCheck,
  useText,
  type NodeView,
  type Rule,
  type RuleCheck,
} from "../../lib/nodes";
import type { RuntimeReport, RuntimesView } from "../../lib/runtimes";
import { Alert, Button, EmptyState, Panel, PanelHead, Skeleton, Table, Td, Th } from "../ui";
import { NodeChip, type Fleet } from "./nodes";
import { Runtimes, type RuntimesControls, type RuntimesRequest } from "./runtimes";
import styles from "./fleet-settings.module.css";

/** A runtime's state in a cell: `ready`, `needs login`. */
const word = (r: RuntimeReport) => (r.state === "ok" ? "ready" : r.state.replace(/_/g, " "));

/**
 * Settings → Runtimes with two nodes or more: one row per node, one column
 * per harness any node runs. A missing harness offers Add on that node, a
 * runtime that needs its login offers it, in the same dialogs as a node's
 * own Runtimes (a headless `Runtimes` on that node); Manage opens the
 * node's Runtimes tab in Nodes.
 */
export function RuntimesMatrix({
  base,
  fleet,
  views,
  controls,
  onManage,
}: {
  base: string;
  fleet: Fleet;
  views: Record<string, RuntimesView | undefined>;
  controls?: RefObject<RuntimesControls | null>;
  onManage: (node: string) => void;
}) {
  const nodes = enrolled(fleet.nodes ?? []);
  const [target, setTarget] = useState<{ node: string; request: RuntimesRequest } | null>(null);
  const harnesses = matrixHarnesses(nodes.map((n) => views[n.name]));
  const live = nodes.filter((n) => n.connected && views[n.name]?.managed !== false);
  const ask = (node: string, request: RuntimesRequest) => setTarget({ node, request });
  useImperativeHandle(controls, () => ({
    add: () => {
      const n = live.find((x) => x.state === "active") ?? live[0];
      if (!n) return false;
      ask(n.name, { kind: "add" });
      return true;
    },
  }));
  const attention = nodes.flatMap((n) =>
    n.connected ? (views[n.name]?.runtimes ?? []).filter(needsAttention).map((r) => ({ node: n.name, r })) : [],
  );
  const first = attention[0];
  const addOn = live.find((x) => x.state === "active") ?? live[0];
  const cell = (n: NodeView, harness: string) => {
    const v = views[n.name];
    const mine = (v?.runtimes ?? []).filter((r) => r.harness === harness && !r.pending);
    if (!mine.length) {
      if (!n.connected || !v?.managed) return <span className={styles.none}>–</span>;
      return (
        <Button variant="ghost" size="sm" onClick={() => ask(n.name, { kind: "add", harness })}>
          Add
        </Button>
      );
    }
    return (
      <span className={styles.cell}>
        {mine.map((r) =>
          !n.connected ? (
            <span key={r.name} className={styles.bad}>
              {r.name} · offline
            </span>
          ) : ready(r) ? (
            <span key={r.name} className={styles.ok} data-runtime-cell={`${n.name}/${r.name}`}>
              {r.name} · ready
            </span>
          ) : r.state === "needs_login" ? (
            <Button
              key={r.name}
              size="sm"
              className={styles.warnButton}
              data-runtime-cell={`${n.name}/${r.name}`}
              onClick={() => ask(n.name, { kind: "login", runtime: r.name })}
            >
              {r.name} · needs login
            </Button>
          ) : (
            <span key={r.name} className={styles.warn} data-runtime-cell={`${n.name}/${r.name}`}>
              {r.name} · {word(r)}
            </span>
          ),
        )}
      </span>
    );
  };
  return (
    <Panel aria-label="Runtimes">
      <PanelHead
        label={
          <span id="settings-runtimes" tabIndex={-1}>
            Runtimes
          </span>
        }
        meta={`${nodes.length} nodes`}
      >
        {addOn && (
          <Button variant="primary" onClick={() => ask(addOn.name, { kind: "add" })}>
            Add runtime
          </Button>
        )}
      </PanelHead>
      <p className={styles.lede}>
        Each runtime (a tool and its login) lives on one node and serves the bots there. Secrets go through a sealed
        form encrypted to that node&apos;s key. Manage opens a node&apos;s own runtimes.
      </p>
      {first && (
        <div className={styles.banner} role="status" aria-label="Runtime attention">
          <p>
            <strong>
              {attention.length} runtime{attention.length === 1 ? " needs" : "s need"} attention
            </strong>{" "}
            — <code>{first.r.name}</code> on <code>{first.node}</code> {first.r.state === "needs_login" ? "needs its login" : `is ${word(first.r)}`}
            {attention.length > 1 ? ` (and ${attention.length - 1} more)` : ""}.
          </p>
          <Button
            onClick={() =>
              first.r.state === "needs_login"
                ? ask(first.node, { kind: "login", runtime: first.r.name })
                : onManage(first.node)
            }
          >
            Fix on {first.node}
          </Button>
        </div>
      )}
      {!fleet.nodes ? (
        <Skeleton label="Loading runtimes…" lines={3} />
      ) : (
        <div className={styles.scroll}>
          <Table>
            <thead>
              <tr>
                <Th>Node</Th>
                <Th>Admission</Th>
                {harnesses.map((h) => (
                  <Th key={h.harness}>{h.display}</Th>
                ))}
                <Th>Actions</Th>
              </tr>
            </thead>
            <tbody>
              {nodes.map((n) => {
                const s = nodeStatus(n);
                return (
                  <tr key={n.name} data-matrix-node={n.name}>
                    <Td>
                      <span className={styles.mono}>{n.name}</span>
                      {platform(n) && <span className={styles.sub}> ({platform(n)})</span>}
                    </Td>
                    <Td>
                      <span className={s.tone === "ok" ? undefined : s.tone === "warn" ? styles.warn : styles.bad}>{s.word}</span>
                    </Td>
                    {harnesses.map((h) => (
                      <Td key={h.harness}>{cell(n, h.harness)}</Td>
                    ))}
                    <Td>
                      <Button variant="ghost" size="sm" onClick={() => onManage(n.name)}>
                        Manage →
                      </Button>
                    </Td>
                  </tr>
                );
              })}
            </tbody>
          </Table>
          {!harnesses.length && <EmptyState>No runtime on any node yet. Add one to run tasks and bots.</EmptyState>}
        </div>
      )}
      {target && (
        <Runtimes
          key={target.node}
          base={base}
          node={target.node}
          headless
          request={target.request}
        />
      )}
    </Panel>
  );
}

function Check({ check }: { check: RuleCheck }) {
  return (
    <span className={check.tone === "ok" ? styles.ok : check.tone === "warn" ? styles.warn : check.tone === "bad" ? styles.bad : styles.sub}>
      {check.text}
    </span>
  );
}

/**
 * Settings → Rules: the selection rules (`GET /api/rules`) by priority, what
 * each matches and selects, the bot and node its runs land on (execution
 * stays on the owning bot's pinned node), and whether that node has a ready
 * runtime for it. Rules change with `axe rule add` and `axe rule rm`.
 */
export function Rules({
  base,
  revision,
  fleet,
  views,
  botNodes,
}: {
  base: string;
  revision: number;
  fleet: Fleet;
  views: Record<string, RuntimesView | undefined>;
  botNodes: Map<string, string> | null;
}) {
  const live = useLive(
    (signal) => getJson<unknown>(`${base}/api/rules`, { signal }).then((v) => (Array.isArray(v) ? (v as Rule[]) : [])),
    base,
    revision,
  );
  const nodes = enrolled(fleet.nodes ?? []);
  const rules = [...(live.value ?? [])].sort((a, b) => a.priority - b.priority || a.id - b.id);
  const anyCheck = (r: Rule): RuleCheck => {
    const usable = nodes.filter((n) => n.connected && n.state === "active");
    const ok = usable.filter((n) =>
      (views[n.name]?.runtimes ?? []).some((x) => ready(x) && r.use.some((u) => u.harness === x.harness)),
    ).length;
    if (!nodes.length) return { tone: "neutral", text: "Checked per node" };
    return {
      tone: ok === usable.length && ok > 0 ? "ok" : ok ? "warn" : "bad",
      text: `Checked per node · ready on ${ok} of ${nodes.length}`,
    };
  };
  return (
    <Panel aria-label="Rules">
      <PanelHead
        label={
          <span id="settings-rules" tabIndex={-1}>
            Rules
          </span>
        }
        meta={live.value ? `${rules.length} rule${rules.length === 1 ? "" : "s"}` : undefined}
      />
      <p className={styles.lede}>
        Which tool, model and effort runs work. Execution always stays on the owning bot&apos;s pinned node, so each rule
        is checked against that node&apos;s runtimes. Change rules with <code>axe rule add</code> and{" "}
        <code>axe rule rm</code>.
      </p>
      {live.error && !live.value ? (
        <Alert>Could not load rules: {live.error}</Alert>
      ) : !live.value ? (
        <Skeleton label="Loading rules…" lines={3} />
      ) : !rules.length ? (
        <EmptyState>No rules: each run uses its bot&apos;s runtime, else the default.</EmptyState>
      ) : (
        <div className={styles.scroll}>
          <Table>
            <thead>
              <tr>
                <Th numeric>Priority</Th>
                <Th>Match</Th>
                <Th>Selects</Th>
                <Th>Target bot / node</Th>
                <Th>Runtime check</Th>
              </tr>
            </thead>
            <tbody>
              {rules.map((r) => {
                const bot = ruleBot(r);
                const nodeName = bot ? botNodes?.get(bot) : undefined;
                // null: any bot's node; undefined: its bot has no node.
                const node: NodeView | null | undefined = !bot ? null : nodeName ? nodes.find((n) => n.name === nodeName) : undefined;
                const check =
                  node === null
                    ? anyCheck(r)
                    : !botNodes
                      ? { tone: "neutral" as const, text: "Checking…" }
                      : ruleCheck(r, node, node ? views[node.name] : undefined);
                return (
                  <tr key={r.id} data-rule={r.id}>
                    <Td numeric>{r.priority}</Td>
                    <Td mono className={styles.wrap}>
                      {matchText(r)}
                      {r.owner && <div className={styles.sub}>{r.owner}&apos;s rule</div>}
                    </Td>
                    <Td mono className={styles.wrap}>
                      {r.use.map(useText).join(" → ")}
                    </Td>
                    <Td>
                      {bot ? (
                        <span className={styles.target}>
                          <span className={styles.mono}>{bot}</span>
                          {nodeName ? <NodeChip name={nodeName} /> : <span className={styles.sub}>no node</span>}
                        </span>
                      ) : (
                        <span className={styles.sub}>Any bot&apos;s pinned node</span>
                      )}
                    </Td>
                    <Td>
                      <Check check={check} />
                    </Td>
                  </tr>
                );
              })}
            </tbody>
          </Table>
        </div>
      )}
    </Panel>
  );
}
