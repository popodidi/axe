/**
 * Small parts the read-only overviews share, the ones made of blocks
 * (`../blocks.tsx`) and the others (`axe.goals`): the summary stat, the filter pills, a
 * ticking clock and pane config patching. Styles live in
 * `overview-preset.module.css` with the other overviews.
 */
import { useCallback, useEffect, useState } from "react";
import type { Mark, Tone } from "@axe-os/client-core";
import type { RunKey } from "@axe-os/data-hub";
import type { CanvasBoxHost, LinkModifiers, PaneInstance } from "../../../shared/canvas/contract";
import { linkOptions } from "../../link-router";
import { useWorkspace, useWorkspaceStore } from "../../workspace-store";
import { useLinkDispatch } from "../link-context";
import styles from "./overview-preset.module.css";

export type { Tone };

/** `Date.now()`, refreshed every `intervalMs`. */
export function useNow(intervalMs = 60_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(t);
  }, [intervalMs]);
  return now;
}

/** Patches the pane's config (filters persist with the workspace). */
export function useConfigure(pane: PaneInstance, host: CanvasBoxHost) {
  const workspace = useWorkspaceStore();
  return useCallback(
    (config: Record<string, unknown>) => {
      const patch = { mode: "patch" as const, config };
      if (host.configurePane) host.configurePane(patch);
      else workspace.getState().configurePane(pane.paneId, patch);
    },
    [host, workspace, pane.paneId],
  );
}

type LinkedUiState = { linkedPaneId?: string };

/**
 * Opens an overview's tasks by the click rule (link-router.ts). ⌘-click opens
 * beside the overview: in the `axe.task` pane it opened before, while that is
 * still in the active tab, else in a new sibling. `shownTaskId` is the task that pane shows.
 */
export function useTaskPane(pane: PaneInstance, host: CanvasBoxHost) {
  const workspace = useWorkspaceStore();
  const links = useLinkDispatch();
  const linkedPaneId = useWorkspace((s) => {
    const id = (s.panes[pane.paneId]?.uiState as LinkedUiState | undefined)?.linkedPaneId;
    return id && s.panes[id]?.widgetId === "axe.task" ? id : null;
  });
  const shownTaskId = useWorkspace((s) => {
    const n = linkedPaneId ? Number(s.panes[linkedPaneId]?.bindings.taskId) : NaN;
    return Number.isSafeInteger(n) && n > 0 ? n : null;
  });
  const openTask = useCallback(
    (taskId: number, e: LinkModifiers) => {
      const place = linkOptions(e);
      if (place.pane && linkedPaneId) {
        workspace.getState().configurePane(linkedPaneId, { mode: "patch", bindings: { taskId } });
        return;
      }
      if (!links) return;
      void links.openLink(`task:${taskId}`, place).then((res) => {
        if (place.pane && res.ok && res.action === "pane") {
          host.setState<LinkedUiState>({ ...(host.getState<LinkedUiState>() ?? {}), linkedPaneId: res.paneId });
        }
      });
    },
    [workspace, links, linkedPaneId, host],
  );
  return { openTask, shownTaskId };
}

/**
 * Opens an overview's runs by the click rule, as `useTaskPane` does tasks:
 * ⌘-click reuses the `axe.run` pane opened before. `shown` is the run it shows.
 */
export function useRunPane(pane: PaneInstance, host: CanvasBoxHost) {
  const workspace = useWorkspaceStore();
  const links = useLinkDispatch();
  const linkedPaneId = useWorkspace((s) => {
    const id = (s.panes[pane.paneId]?.uiState as LinkedUiState | undefined)?.linkedPaneId;
    return id && s.panes[id]?.widgetId === "axe.run" ? id : null;
  });
  const shown = useWorkspace((s) => (linkedPaneId ? (s.panes[linkedPaneId]?.bindings as RunKey | undefined) : undefined));
  const openRun = useCallback(
    (run: RunKey, e: LinkModifiers) => {
      const place = linkOptions(e);
      if (place.pane && linkedPaneId) {
        workspace.getState().configurePane(linkedPaneId, { mode: "patch", bindings: run });
        return;
      }
      if (!links) return;
      void links.openLink(`run:${run.source}/${run.runId}`, place).then((res) => {
        if (place.pane && res.ok && res.action === "pane") {
          host.setState<LinkedUiState>({ ...(host.getState<LinkedUiState>() ?? {}), linkedPaneId: res.paneId });
        }
      });
    },
    [workspace, links, linkedPaneId, host],
  );
  return { openRun, shown };
}

/** A mark's data attribute, which the styles colour by. */
export const markData = (mark: Mark | undefined) => (!mark ? {} : "task" in mark ? { "data-task": mark.task } : { "data-tone": mark.tone });

/** One summary number with its label; zero reads quiet. */
export function StatTile({ label, value, mark }: { label: string; value: number | string | null; mark?: Mark }) {
  return (
    <div className={styles.stat} {...markData(mark)} data-zero={value === 0 || undefined}>
      <dt className={styles.statLabel}>
        {mark && <span className={styles.dot} {...markData(mark)} aria-hidden="true" />}
        {label}
      </dt>
      <dd className={styles.statValue}>{value ?? "–"}</dd>
    </div>
  );
}

/** A count by tone; a zero count needs no attention, so its dot goes quiet whatever it counts. */
export function Stat({ label, value, tone }: { label: string; value: number | string | undefined; tone?: Tone }) {
  return <StatTile label={label} value={value ?? null} mark={tone && { tone: value === 0 ? "idle" : tone }} />;
}

/** A single-choice pill row. */
export function Pills<T extends string>({
  label,
  options,
  value,
  onChange,
}: {
  label: string;
  options: readonly { id: T; label: string }[];
  value: T;
  onChange: (id: T) => void;
}) {
  return (
    <div className={styles.pills} role="radiogroup" aria-label={label}>
      {options.map((o) => (
        <button data-command="pane.settings"
          key={o.id}
          type="button"
          role="radio"
          aria-checked={value === o.id}
          className={styles.pill}
          data-active={value === o.id || undefined}
          onClick={() => onChange(o.id)}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

/** A small chevron that turns when its row is open. */
export function Chevron({ open }: { open: boolean }) {
  return (
    <svg className={styles.chevron} data-open={open || undefined} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
      <path d="M6 4l4 4-4 4" />
    </svg>
  );
}
