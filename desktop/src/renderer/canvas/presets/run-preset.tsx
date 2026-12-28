/**
 * Bundled `axe.run` preset (`canvas.widget.v1`, Tier 1, read only): one run of
 * a task or a bot, by the bindings `{source, runId}` (the ref `run:task/12` or
 * `run:bot/34`). The run view itself is `run-view.tsx`.
 */
import { useEffect, useState } from "react";
import type { RefsBatchSnapshot } from "@axe-os/data-hub";
import type { CanvasBoxHost, PaneInstance } from "../../../shared/canvas/contract";
import { PaneHeaderSlot } from "../pane-header-slot";
import { asItem, contextLabel, OUTCOME_LABEL, runChatId, runNotice, runOutcome } from "./run-text";
import { RunStatus, RunView, useRun } from "./run-view";
import styles from "./run-view.module.css";

export function RunPreset({ pane, host }: { pane: PaneInstance; host: CanvasBoxHost }) {
  const source = pane.bindings.source === "bot" ? "bot" : "task";
  const runId = Number(pane.bindings.runId ?? 0);
  const data = useRun(host, { source, runId });
  const { run, meta, log } = data;

  // The chat a bot run answers in, by its title.
  const context = run && "context" in run ? run.context : undefined;
  const chatId = runChatId(context);
  const [chats, setChats] = useState<RefsBatchSnapshot | null>(null);
  useEffect(() => {
    if (chatId === null) return;
    return host.hub.subscribe({ kind: "refs.batch", refs: [`chat:${chatId}`] }, (s) => setChats(s));
  }, [host, chatId]);
  const chatTitle = chatId === null ? undefined : chats?.refs[`chat:${chatId}`]?.title;

  const who = run ? ("bot" in run ? run.bot : `#${run.task_id}`) : "";
  const where = source === "task" ? (meta?.task?.title ?? "") : typeof chatTitle === "string" && chatTitle ? chatTitle : contextLabel(context);
  // A direct chat has its bot's name: once is enough.
  const about = where === who ? "" : where;
  const name = who ? `${who} · run #${runId}` : `Run #${runId}`;
  const outcome = run ? runOutcome(asItem(source, run)) : null;
  const notice = runNotice(log, data.machine);
  const failed = !run && notice ? notice.title : null;

  useEffect(() => {
    if (failed) {
      host.setReadiness("error", failed);
      host.setTitle(name, { text: failed, tone: "danger" });
    } else if (!run || !outcome) {
      host.setReadiness("loading");
      host.setTitle(name);
    } else {
      host.setReadiness("ready");
      host.setTitle(name, { text: OUTCOME_LABEL[outcome], tone: outcome === "failed" ? "danger" : outcome === "running" ? "info" : "neutral" });
    }
  }, [host, name, run, outcome, failed]);

  const header = (
    <span className={styles.header} title={name}>
      <svg className={styles.icon} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M1.75 8h2.5l1.5-4 3 8 1.75-4h3.75" />
      </svg>
      <strong>{who || `Run #${runId}`}</strong>
      {about && <span className={styles.about}>{about}</span>}
      <RunStatus data={data} />
    </span>
  );

  return (
    <div className={styles.preset} data-testid={`run-preset-${pane.paneId}`}>
      <PaneHeaderSlot primary={header} />
      {/* A pane given another run starts afresh: filter, open steps and scroll. */}
      <RunView key={`${source}:${runId}`} data={data} host={host} />
    </div>
  );
}
