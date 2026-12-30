/**
 * Bundled `axe.run` preset (`canvas.widget.v1`, Tier 1, read only): one run of
 * a task or a bot, by the bindings `{source, runId}` (the ref `run:task/12` or
 * `run:bot/34`). The run view itself is `run-view.tsx`.
 *
 * A bot's run in a chat has arrows to that chat's older and newer runs. With
 * the config `follow` (opened from the chat) a pane goes on to the chat's next
 * run when one starts; the preview (`overlay`) stays on its run.
 */
import { useCallback, useEffect, useState } from "react";
import type { RefsBatchSnapshot, RunsListSnapshot } from "@axe-os/data-hub";
import { usePageFind } from "../../find/find";
import type { CanvasBoxHost, PaneInstance } from "../../../shared/canvas/contract";
import { useWorkspaceStore } from "../../workspace-store";
import { PaneHeaderSlot } from "../pane-header-slot";
import { asItem, contextLabel, OUTCOME_LABEL, runChatId, runNotice, runOutcome } from "@axe-os/client-core";
import { RunStatus, RunView, useRun } from "./run-view";
import styles from "./run-view.module.css";

/** How many of a chat's runs the arrows reach. */
const CHAT_RUNS = 100;

type ChatRuns = { bot: string; context: string };

function Arrow({ to, onGo }: { to: "older" | "newer"; onGo?: () => void }) {
  const label = to === "older" ? "Older run" : "Newer run";
  return (
    <button
      data-command="pane.press"
      data-control="run-arrow"
      type="button"
      className={styles.arrow}
      aria-label={label}
      title={label}
      // Not `disabled`, which would drop the keyboard focus at the last run.
      aria-disabled={!onGo || undefined}
      onClick={onGo}
    >
      <svg className={styles.icon} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d={to === "older" ? "m9.8 4-4 4 4 4" : "m6.2 4 4 4-4 4"} />
      </svg>
    </button>
  );
}

export function RunPreset({ pane, host, overlay = false }: { pane: PaneInstance; host: CanvasBoxHost; overlay?: boolean }) {
  usePageFind();
  const workspace = useWorkspaceStore();
  const source = pane.bindings.source === "bot" ? "bot" : "task";
  const runId = Number(pane.bindings.runId ?? 0);
  const follow = pane.config.follow;

  // The runs of the bot in the chat of the run last shown, newest first.
  const [chat, setChat] = useState<ChatRuns | null>(null);
  const [list, setList] = useState<RunsListSnapshot | null>(null);
  useEffect(() => {
    if (!chat) return;
    return host.hub.subscribe({ kind: "runs.list", source: "bot", ...chat, limit: CHAT_RUNS }, (s) => setList(s));
  }, [host, chat]);
  const runs = source === "bot" && chat && list?.bot === chat.bot && list.context === chat.context ? list.runs : [];
  const at = runs.findIndex((r) => r.id === runId);
  const known = runs[at];
  const latest = runs[0]?.id;

  const data = useRun(host, { source, runId }, known);
  const { run, meta, log } = data;
  if (run && "bot" in run && run.context && runChatId(run.context) !== null && (chat?.bot !== run.bot || chat.context !== run.context)) {
    setChat({ bot: run.bot, context: run.context });
  }

  const configure = useCallback(
    (patch: { bindings?: Record<string, unknown>; config?: Record<string, unknown> }) => {
      const input = { mode: "patch" as const, ...patch };
      if (host.configurePane) host.configurePane(input);
      else workspace.getState().configurePane(pane.paneId, input);
    },
    [host, workspace, pane.paneId],
  );
  useEffect(() => {
    if (follow !== true || latest === undefined || latest <= runId) return;
    // A preview left behind by the chat is one the reader keeps: its pane stays there too.
    configure(overlay ? { config: { follow: false } } : { bindings: { source: "bot", runId: latest } });
  }, [follow, latest, runId, overlay, configure]);
  const go = (to: number | undefined) =>
    to === undefined
      ? undefined
      : () => configure({ bindings: { source: "bot", runId: to }, ...(follow === undefined ? {} : { config: { follow: to === latest } }) });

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
      <PaneHeaderSlot
        primary={header}
        extraActions={
          source === "bot" && chat ? (
            <>
              <Arrow to="older" onGo={go(at < 0 ? undefined : runs[at + 1]?.id)} />
              <Arrow to="newer" onGo={go(at < 1 ? undefined : runs[at - 1]?.id)} />
            </>
          ) : null
        }
      />
      {/* A pane given another run starts afresh: filter, open steps and scroll. */}
      <RunView key={`${source}:${runId}`} data={data} host={host} />
    </div>
  );
}
