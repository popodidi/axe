"use client";
// Settings' cross-node sections (multi-node phase 3, task 3644; store doc
// harvis/docs/decisions/axe-multi-node-ux.md): Runtimes grouped by node
// (task 3724, replacing the nodes x harnesses matrix) and Rules
// (each selection rule's match, what it selects, the bot and node it runs
// on and whether that node has a ready runtime for it).
import { useImperativeHandle, useRef, useState, type RefObject } from "react";
import { useLive } from "../../lib/live-load";
import { getJson } from "../../lib/store";
import {
  byOwnFirst,
  enrolled,
  matchText,
  nodeStatus,
  nodeTitle,
  ready,
  ruleBot,
  ruleCheck,
  useText,
  type NodeView,
  type Rule,
  type RuleCheck,
} from "../../lib/nodes";
import type { RuntimesView } from "../../lib/runtimes";
import { Alert, Button, Dialog, EmptyState, Panel, PanelHead, Skeleton, Table, Td, Th } from "../ui";
import { NodeChip, type Fleet } from "./nodes";
import { Runtimes, useOwnNode, type RuntimesControls } from "./runtimes";
import styles from "./fleet-settings.module.css";
import choice from "./runtimes.module.css";

/**
 * Settings → Runtimes (task 3724, owner #219): the runtimes grouped by the
 * node they live on (a runtime belongs to exactly one node, so the groups
 * partition them), the server's own node first. Each group is headed by the
 * node's name, state and key fingerprint and manages that node's runtimes
 * in place (`Runtimes` with `group`: every read and change names the node).
 * Add runtime asks which node when more than one can take it, the server's
 * own by default. One node: the same layout, one group.
 */
export function RuntimesByNode({
  base,
  fleet,
  controls,
}: {
  base: string;
  fleet: Fleet;
  controls?: RefObject<RuntimesControls | null>;
}) {
  const own = useOwnNode(base);
  const nodes = byOwnFirst(enrolled(fleet.nodes ?? []), own);
  // Each group's add control, set by its callback ref (outside render).
  const [groups] = useState(() => new Map<string, RuntimesControls | null>());
  const addable = nodes.filter((n) => n.connected);
  const fallback = addable.find((n) => n.name === own) ?? addable.find((n) => n.state === "active") ?? addable[0];
  const [asking, setAsking] = useState(false);
  const [pick, setPick] = useState("");
  const chosen = useRef<string | null>(null);
  const addOn = (name: string) => groups.get(name)?.add() ?? false;
  const startAdd = () => {
    if (!fallback) return false;
    if (addable.length === 1) return addOn(fallback.name);
    setPick(fallback.name);
    setAsking(true);
    return true;
  };
  useImperativeHandle(controls, () => ({ add: startAdd }));
  return (
    <Panel aria-label="Runtimes">
      <PanelHead
        label={
          <span id="settings-runtimes" tabIndex={-1}>
            Runtimes
          </span>
        }
        meta={nodes.length > 1 ? `${nodes.length} nodes` : undefined}
      >
        {fallback && (
          <Button variant="primary" onClick={startAdd}>
            Add runtime
          </Button>
        )}
      </PanelHead>
      <p className={styles.lede}>
        Each node has its own runtimes (a tool and its login) for the tasks and bots it runs. Secrets go through a
        sealed form encrypted to each node&apos;s key; the server never sees them.
      </p>
      {!fleet.nodes && <Skeleton label="Loading runtimes…" lines={2} />}
      {nodes.map((n) => (
        <Runtimes
          key={n.name}
          base={base}
          node={n.name}
          group={{ node: n, own: n.name === own }}
          controls={(c) => {
            groups.set(n.name, c);
          }}
        />
      ))}
      <Dialog
        open={asking}
        onOpenChange={setAsking}
        title="Add runtime"
        description="Which node runs it? Its login stays on that node."
        onClosed={() => {
          // The node's own Add runtime dialog opens once this one is gone.
          const name = chosen.current;
          chosen.current = null;
          if (name) requestAnimationFrame(() => addOn(name));
        }}
        footer={
          <>
            <Button size="md" onClick={() => setAsking(false)}>
              Cancel
            </Button>
            <Button
              size="md"
              variant="primary"
              disabled={!pick}
              onClick={() => {
                chosen.current = pick;
                setAsking(false);
              }}
            >
              Continue
            </Button>
          </>
        }
      >
        <div className={choice.choices} role="radiogroup" aria-label="Node">
          {addable.map((n) => (
            <label key={n.name} className={choice.choice} data-checked={pick === n.name || undefined}>
              <input type="radio" name="runtime-node" value={n.name} checked={pick === n.name} onChange={() => setPick(n.name)} />
              <span className={choice.choiceName}>{nodeTitle(n)}</span>
              <span className={choice.choiceNote}>
                {nodeStatus(n).word}
                {n.name === own ? " · this server's node" : ""}
              </span>
            </label>
          ))}
        </div>
      </Dialog>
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
