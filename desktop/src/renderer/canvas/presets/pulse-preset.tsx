/**
 * Bundled `axe.pulse` preset (`canvas.widget.v1`, Tier 1, read-only in v1).
 *
 * What is going on right now, on one page: the live runs as a moving graph
 * from bots to nodes with the work queued, held and just finished around them
 * (`pulse-graph.tsx`), then nodes and runtimes, two weeks of spend,
 * completions and attention, the task list, services and routines. One bot
 * can be picked out. A task opens by the click rule, as in the other
 * overviews (`useTaskPane`). No actions: chat stays the mutation surface.
 */
import { useCallback, useEffect, useMemo, useRef } from "react";
import type { CanvasBoxHost, LinkModifiers, PaneInstance } from "../../../shared/canvas/contract";
import { useConfigure, useTaskPane } from "./overview-parts";
import { loadOf, usePulseData } from "./pulse-data";
import { PulseGraph } from "./pulse-graph";
import { buildFlow, nameStrands, ownerKey, plural, runCount, workState } from "./pulse-model";
import { Empty } from "./pulse-parts";
import { NodeCard, RoutinesCard, RuntimesCard, ServerLine, ServicesCard, StatsSection, TasksCard, type TaskGroups } from "./pulse-sections";
import type { Lens } from "./pulse-stats";
import styles from "./pulse-preset.module.css";

export function PulsePreset({ pane, host }: { pane: PaneInstance; host: CanvasBoxHost }) {
  const configure = useConfigure(pane, host);
  const bot = typeof pane.config.bot === "string" ? pane.config.bot : "";
  const lens: Lens = pane.config.lens === "runs" ? "runs" : "you";
  const data = usePulseData(host, bot);
  const { now, active, nodes, taskList, nodeList, botList, samples, done, metrics, services } = data;

  const taskPane = useTaskPane(pane, host);
  // One identity for as long as the pane lives, so the graph and the rows keep still.
  const latestOpen = useRef(taskPane.openTask);
  useEffect(() => {
    latestOpen.current = taskPane.openTask;
  });
  const openTask = useCallback((id: number, e: LinkModifiers) => latestOpen.current(id, e), []);

  const nodesReady = nodes?.status === "ready";
  const all = useMemo(() => buildFlow({ nodes: nodeList, nodesReady, samples, bots: botList, tasks: taskList, done }), [nodeList, nodesReady, samples, botList, taskList, done]);
  const flow = useMemo(
    () => (bot ? buildFlow({ nodes: nodeList, nodesReady, samples, bots: botList, tasks: taskList, done, only: bot }) : all),
    [all, bot, nodeList, nodesReady, samples, botList, taskList, done],
  );
  const strands = useMemo(
    () => nameStrands(flow, { nodes: nodeList, bots: botList, tasks: taskList, services: services?.services ?? [] }),
    [flow, nodeList, botList, taskList, services],
  );
  const everyone = useMemo(() => groupTasks(taskList, ""), [taskList]);
  const mine = useMemo(() => (bot ? groupTasks(taskList, bot) : everyone), [everyone, taskList, bot]);
  const myDone = useMemo(() => (bot ? done.filter((d) => ownerKey(d.task.owner) === bot) : done), [done, bot]);

  const tasksLoad = loadOf(active, taskList.length > 0);
  const nodesLoad = loadOf(nodes, nodeList.length > 0);
  const escalated = everyone.escalated.length;
  useEffect(() => {
    if (tasksLoad === "failed" && nodesLoad === "failed") host.setReadiness("error", active?.error ?? nodes?.error ?? "Failed to load the instance");
    else host.setReadiness(tasksLoad === "loading" || nodesLoad === "loading" ? "loading" : "ready");
    host.setTitle(bot || "All bots", escalated > 0 ? { text: `${escalated} escalated`, tone: "danger" } : undefined);
  }, [host, tasksLoad, nodesLoad, active?.error, nodes?.error, bot, escalated]);

  const grouped = data.runtimes.length > 1;
  const bots = botList.filter((b) => !b.archived);
  const runs = runCount(all.edges);
  const shownRuns = runCount(flow.edges);
  const server = nodeList.map((n) => metrics[n.name]?.series?.server_version).find(Boolean);
  const busy = flow.agents.filter((a) => a.total > 0).length;
  return (
    <div className={styles.root} data-testid={`pulse-preset-${pane.paneId}`}>
      <div className={styles.page}>
        <header className={styles.hero}>
          <div>
            <div className={styles.eyebrow}>
              <span className={styles.beat} data-live={runs > 0 || undefined} aria-hidden="true" />
              {nodesLoad === "loading" ? "Connecting" : nodesLoad === "failed" ? "Nodes unavailable" : runs > 0 ? "Live" : "Idle"}
            </div>
            <div className={styles.headline}>
              {nodesLoad === "ready" ? (
                <>
                  {plural(runs, "run")} live <span>on {plural(nodeList.filter((n) => n.connected).length, "node")}</span>
                </>
              ) : nodesLoad === "failed" && tasksLoad === "ready" ? (
                `${plural(everyone.running.length, "task")} in progress`
              ) : (
                "\u00a0"
              )}
            </div>
            <div className={styles.subline}>
              {tasksLoad === "ready" ? (
                <>
                  <b>{everyone.running.length}</b> {everyone.running.length === 1 ? "task" : "tasks"} in progress · <b>{bots.filter((b) => b.live_run !== null).length}</b> of {bots.length} bots awake ·{" "}
                  <b>{everyone.queued.length}</b> queued · <b>{everyone.blocked.length}</b> blocked
                </>
              ) : tasksLoad === "failed" ? (
                "Tasks unavailable"
              ) : (
                "\u00a0"
              )}
            </div>
          </div>
          <div className={styles.heroMeta}>
            <BotPicker data-command="pane.settings" bot={bot} names={bots.map((b) => b.name)} onPick={(name) => configure({ bot: name })} />
            <span>
              <span className={styles.clock}>{new Date(now).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })}</span>
              {escalated > 0 && ` · ${escalated} escalated`}
            </span>
          </div>
        </header>

        <section className={styles.card} aria-label="Live work">
          <h3>
            Live work{" "}
            <span>
              {[plural(shownRuns, "run"), bot || `${busy} of ${flow.agents.length} agents busy`, myDone.length > 0 && `${myDone.length} done in 3 h`].filter(Boolean).join(" · ")}
            </span>
          </h3>
          <PulseGraph
            host={host}
            flow={flow}
            strands={strands}
            nodes={nodeList}
            samples={samples}
            note={nodesLoad === "loading" || shownRuns > 0 ? "" : nodesLoad === "failed" ? "Nodes unavailable" : "Nothing running"}
            onOpen={openTask}
          />
        </section>

        <h2 className={styles.section}>
          Nodes
          <ServerLine data={data} />
        </h2>
        <div className={styles.opsRows}>
          <div className={styles.ops}>
            {nodeList.map((n) => (
              <NodeCard key={n.name} node={n} snap={metrics[n.name]} server={server} />
            ))}
            {nodeList.length === 0 && (
              <div className={styles.card}>
                <h3 className={styles.cardHead}>Nodes</h3>
                <Empty>{nodesLoad === "loading" ? "Loading…" : nodesLoad === "failed" ? "Nodes unavailable" : "No nodes yet"}</Empty>
              </div>
            )}
            {!grouped && <RuntimesCard groups={data.runtimes} now={now} />}
          </div>
          {grouped && (
            <div className={styles.ops}>
              <RuntimesCard groups={data.runtimes} now={now} />
            </div>
          )}
        </div>

        <h2 className={styles.section}>Stats</h2>
        <StatsSection
          data={data}
          bot={bot}
          lens={lens}
          onLens={(l) => configure({ lens: l })}
          queue={{ queued: mine.queued.length, blocked: mine.blocked.length, escalated: mine.escalated.length }}
        />

        <h2 className={styles.section}>Tasks</h2>
        <section className={styles.card} aria-label="Active and just done" data-testid="pulse-tasks">
          <h3>
            Active and just done{" "}
            <span>
              {tasksLoad === "ready" &&
                [bot, `${mine.running.length} in progress`, `${mine.queued.length} queued`, `${mine.blocked.length} blocked`].filter(Boolean).join(" · ")}
            </span>
          </h3>
          {tasksLoad === "ready" ? (
            <TasksCard groups={mine} done={myDone} now={now} shown={taskPane.shownTaskId} onOpen={openTask} />
          ) : (
            <Empty>{tasksLoad === "failed" ? "Tasks unavailable" : "Loading…"}</Empty>
          )}
        </section>

        <h2 className={styles.section}>Services and routines</h2>
        <ServicesCard snap={services} bot={bot} nodes={nodeList} nodesReady={nodesReady} now={now} />
        <RoutinesCard snap={data.routines} bot={bot} now={now} onOpen={openTask} />
      </div>
    </div>
  );
}

function groupTasks(tasks: PulseTasks, bot: string): TaskGroups {
  const out: TaskGroups = { running: [], queued: [], blocked: [], escalated: [] };
  for (const t of tasks) {
    const state = workState(t);
    if (state !== "done" && (!bot || ownerKey(t.owner) === bot)) out[state].push(t);
  }
  return out;
}
type PulseTasks = Parameters<typeof buildFlow>[0]["tasks"];

function BotPicker({ bot, names, onPick }: { bot: string; names: string[]; onPick: (bot: string) => void }) {
  // A picked bot that is gone stays listed until another is picked.
  const list = [...new Set([...names, ...(bot ? [bot] : [])])].sort((a, b) => a.localeCompare(b));
  return (
    <span className={styles.picker} data-active={bot ? true : undefined}>
      <select data-command="pane.settings" aria-label="Bot" title="Show one bot" value={bot} onChange={(e) => onPick(e.target.value)}>
        <option value="">All bots</option>
        {list.map((name) => (
          <option key={name} value={name}>
            {name}
          </option>
        ))}
      </select>
    </span>
  );
}
