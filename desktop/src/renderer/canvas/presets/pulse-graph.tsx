/**
 * The `axe.pulse` live graph: bots with their waiting work on the left, nodes
 * with escalated and finished work on the right, and the canvas between them
 * (`pulse-canvas.ts`). Every label is a React text node.
 */
import { memo, useEffect, useRef } from "react";
import { TaskDot, taskTone, type RefTone } from "@axe-os/ui";
import type { NodeSummary } from "@axe-os/api-types";
import type { CanvasBoxHost } from "../../../shared/canvas/contract";
import { reducedMotion } from "../../components/dot-canvas";
import { nodeRuns, pctText } from "./fleet-preset";
import { PulseCanvas, type Palette } from "./pulse-canvas";
import { agentDetail, nodeName, plural, type Flow, type Samples, type Strand } from "./pulse-model";
import styles from "./pulse-preset.module.css";

/** One state per tone: the canvas takes its colors from these dots, so a task reads the same here and in chat. */
const PROBES = ["in_progress", "pending", "waiting", "escalated", "done"];

export const PulseGraph = memo(function PulseGraph({
  host,
  flow,
  strands,
  nodes,
  samples,
  note,
  onOpen,
}: {
  host: CanvasBoxHost;
  flow: Flow;
  strands: Strand[];
  nodes: readonly NodeSummary[];
  samples: Samples;
  /** Said in the middle when nothing runs. */
  note: string;
  onOpen: (taskId: number, e: Pick<MouseEvent, "metaKey" | "ctrlKey">) => void;
}) {
  const flowRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const tipRef = useRef<HTMLDivElement>(null);
  const probesRef = useRef<HTMLSpanElement>(null);
  const engine = useRef<PulseCanvas | null>(null);
  const open = useRef(onOpen);
  useEffect(() => {
    open.current = onOpen;
  }, [onOpen]);

  useEffect(() => {
    const palette = (): Palette => {
      const probes = [...probesRef.current!.children].map((el) => getComputedStyle(el).backgroundColor);
      return {
        tones: Object.fromEntries(PROBES.map((state, i) => [taskTone(state), probes[i]!])) as Record<RefTone, string>,
        line: probes[PROBES.length]!,
        card: probes[PROBES.length + 1]!,
      };
    };
    const canvas = new PulseCanvas({
      flow: flowRef.current!,
      canvas: canvasRef.current!,
      tip: tipRef.current!,
      palette,
      reduced: () => host.reducedMotion || reducedMotion(),
      visible: () => host.visible && document.visibilityState !== "hidden",
      onOpen: (id, e) => open.current(id, e),
    });
    engine.current = canvas;
    const off = host.onVisibilityChange(() => canvas.wake());
    return () => {
      off();
      canvas.destroy();
      engine.current = null;
    };
  }, [host]);

  useEffect(() => {
    engine.current?.update({ flow, strands, nodeName: (id) => nodeName(nodes, id) });
  }, [flow, strands, nodes, samples]);

  // Escalated work on a node that is gone still needs its place on the right.
  const gone = [...flow.escalated.keys()].filter((k) => !nodes.some((n) => n.name === k));
  return (
    <>
      <div className={styles.flow} ref={flowRef} data-testid="pulse-graph">
        <canvas className={styles.canvas} ref={canvasRef} />
        <div className={styles.column}>
          {flow.agents.map((a) => {
            const awake = a.total > 0 || a.bot?.live_run != null;
            return (
              <div key={a.key} className={styles.agent} data-idle={!awake || undefined}>
                <div
                  className={styles.lane}
                  data-part="agent-lane"
                  data-key={a.key}
                  role="img"
                  aria-label={`${a.queued.length} queued, ${a.blocked.length} blocked`}
                />
                <div className={styles.label}>
                  <div className={styles.labelName}>{a.key}</div>
                  <div className={styles.labelDetail}>{agentDetail(a)}</div>
                </div>
                <span className={styles.anchor} data-part="agent" data-key={a.key} data-tone={a.total ? "on" : awake ? undefined : "dim"} />
              </div>
            );
          })}
        </div>
        <div />
        <div className={styles.column}>
          {nodes.map((n) => {
            const sample = samples[n.name];
            const runs = nodeRuns(sample);
            const count = runs.task + runs.bot + runs.service;
            const detail = !n.connected ? "offline" : sample ? `CPU ${pctText(sample.cpu_percent)} · ${plural(count, "run")}` : "no sample yet";
            return (
              <NodeRow key={n.name} id={n.name} name={nodeName(nodes, n.name)} detail={detail} tone={!n.connected ? "down" : count ? "on" : undefined} flow={flow} />
            );
          })}
          {gone.map((id) => (
            <NodeRow key={id} id={id} name={nodeName(nodes, id)} detail={id ? "removed" : "never placed"} tone="dim" flow={flow} />
          ))}
        </div>
        {note && <div className={styles.flowNote}>{note}</div>}
        <div className={styles.flowTip} ref={tipRef} aria-hidden="true">
          <b />
          <span />
        </div>
      </div>
      <span ref={probesRef} hidden>
        {PROBES.map((s) => (
          <TaskDot key={s} state={s} />
        ))}
        <span className={styles.probeLine} />
        <span className={styles.probeCard} />
      </span>
      <Legend />
    </>
  );
});

function NodeRow({ id, name, detail, tone, flow }: { id: string; name: string; detail: string; tone: "on" | "down" | "dim" | undefined; flow: Flow }) {
  return (
    <div className={styles.node} data-idle={tone === "dim" || undefined}>
      <span className={styles.anchor} data-part="node" data-key={id} data-tone={tone} />
      <div className={styles.label}>
        <div className={styles.labelName} data-part="node-label">
          {name}
        </div>
        <div className={styles.labelDetail} data-part="node-label">
          {detail}
        </div>
      </div>
      <div
        className={styles.lane}
        data-part="node-lane"
        data-key={id}
        role="img"
        aria-label={`${flow.escalated.get(id)?.length ?? 0} escalated, ${flow.done.get(id)?.length ?? 0} done in the last 3 hours`}
      />
    </div>
  );
}

const Legend = memo(function Legend() {
  return (
    <div className={styles.legend}>
      <span>
        <TaskDot state="blocked" className={styles.taskDot} />
        Blocked
      </span>
      <span>
        <TaskDot state="pending" className={styles.waitDot} />
        Waits on a task
      </span>
      <span>
        <TaskDot state="pending" className={styles.taskDot} />
        Queued
      </span>
      <span>
        <TaskDot state="in_progress" className={styles.runDot} />
        Running
      </span>
      <span>
        <TaskDot state="escalated" className={styles.heldDot} />
        Escalated
      </span>
      <span>
        <TaskDot state="done" className={styles.taskDot} />
        Done, last 3 h
      </span>
      <span className={styles.legendHint}>One dot is one run or task · hover for its name</span>
    </div>
  );
});
