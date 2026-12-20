"use client";
// Settings' cross-node sections (multi-node phase 3, task 3644; store doc
// harvis/docs/decisions/axe-multi-node-ux.md): Runtimes grouped by node
// (task 3724, replacing the nodes x harnesses matrix) and Rules
// (each selection rule's match, the nodes it orders (`--on`, task 4143),
// what it selects, the bot and nodes it runs on and whether a node has a
// ready runtime for it). Read-only.
import { useImperativeHandle, useRef, useState, type RefObject } from "react";
import { useLive } from "../../lib/live-load";
import { getJson } from "../../lib/store";
import {
  byOwnFirst,
  enrolled,
  matchText,
  nodeStatus,
  nodeTitle,
  onText,
  ready,
  ruleBot,
  ruleCheck,
  ruleNode,
  titleOf,
  useText,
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
 * each matches, the nodes it tries in order (Stage 1, `--on`) and the
 * runtimes it selects (Stage 2), the bot and nodes its runs land on, and
 * whether one of them has a ready runtime for it (store doc
 * harvis/docs/decisions/axe-multi-node-affinity-dispatch.md §2.2, §6.2).
 * Display only (owner msg #5412).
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
  botNodes: Map<string, string[]> | null;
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
        Which nodes work tries first (On nodes) and which tool, model and effort runs it there (Selects). Work only
        runs on its bot&apos;s allowed nodes, so each rule is checked against those nodes&apos; runtimes.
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
                <Th>On nodes</Th>
                <Th>Selects</Th>
                <Th>Target bot / nodes</Th>
                <Th>Runtime check</Th>
              </tr>
            </thead>
            <tbody>
              {rules.map((r) => {
                const bot = ruleBot(r);
                const title = (id: string) => titleOf(id, nodes);
                const on = onText(r.on, title);
                // A `node=` rule runs on that node; a bot's rule on its allowed nodes.
                const pinned = ruleNode(r);
                const names = pinned ? [pinned] : bot ? (botNodes?.get(bot) ?? []) : [];
                const targets = names.map((n) => nodes.find((x) => x.name === n));
                const checks = targets.map((n) => ruleCheck(r, n, n ? views[n.name] : undefined));
                const check: RuleCheck = !r.use.length
                  ? { tone: "neutral", text: "Orders nodes only" }
                  : !bot && !pinned
                    ? anyCheck(r)
                    : !botNodes && !pinned
                      ? { tone: "neutral", text: "Checking…" }
                      : (checks.find((c) => c.tone === "ok") ?? checks[0] ?? ruleCheck(r, undefined, undefined));
                return (
                  <tr key={r.id} data-rule={r.id}>
                    <Td numeric>{r.priority}</Td>
                    <Td mono className={styles.wrap}>
                      {matchText(r, title)}
                      {r.owner && <div className={styles.sub}>{r.owner}&apos;s rule</div>}
                    </Td>
                    <Td mono className={styles.wrap} data-label="On nodes">
                      {on.length ? (
                        <ol className={styles.onList} aria-label={`Rule ${r.id} nodes in order`}>
                          {on.map((t, i) => (
                            <li key={`${i} ${t}`}>{t}</li>
                          ))}
                        </ol>
                      ) : (
                        <span className={styles.sub}>–</span>
                      )}
                    </Td>
                    <Td mono className={styles.wrap}>
                      {r.use.length ? r.use.map(useText).join(" → ") : <span className={styles.sub}>–</span>}
                    </Td>
                    <Td>
                      {bot || pinned ? (
                        <span className={styles.target}>
                          {bot && <span className={styles.mono}>{bot}</span>}
                          {names.length ? (
                            names.map((n) => <NodeChip key={n} name={n} title={title(n)} />)
                          ) : (
                            <span className={styles.sub}>no node</span>
                          )}
                        </span>
                      ) : (
                        <span className={styles.sub}>Any bot&apos;s nodes</span>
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
