/**
 * A widget made of blocks (`@axe-os/client-core` widgets.ts) in a canvas
 * pane: reads the data its entry asks for, keeps its settings in the pane,
 * and draws what `describe()` returns (`blocks.tsx`).
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { same, WidgetReads, type Action, type DescribedWidget as Entry, type Managed, type Values, type WidgetData } from "@axe-os/client-core";
import type { ViewSpec } from "@axe-os/data-hub";
import type { CanvasBoxHost, LinkModifiers, PaneInstance } from "../../shared/canvas/contract";
import { requestNodes, requestRuntimes } from "../settings-request";
import { usePageFind } from "../find/find";
import { Blocks, type BlockContext } from "./blocks";
import { useConfigure, useRunPane, useTaskPane } from "./presets/overview-parts";
import styles from "./presets/overview-preset.module.css";

/** A node or runtime in Settings, where it can be changed. */
const manage = ({ node, runtime }: Managed) =>
  runtime === undefined ? requestNodes({ k: "detail", node }) : requestRuntimes({ k: "detail", name: runtime, node });

/** The pause after typing before the data is asked for. */
const TYPED_DEBOUNCE_MS = 200;

/** `Date.now()`, refreshed every `ms`; `null` leaves it. */
function useNow(ms: number | null): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (ms === null) return;
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

/** The latest data for each name `reads` asks for. */
function useWidgetData(host: CanvasBoxHost, entry: Entry, settings: Values): WidgetData {
  const [data, setData] = useState<WidgetData>({});
  const reads = useMemo(() => new WidgetReads((spec, got) => ({ off: host.hub.subscribe(spec, got) }), setData), [host]);
  const wanted = JSON.stringify(entry.reads(settings, data));
  useEffect(() => reads.want(JSON.parse(wanted) as Record<string, ViewSpec>), [reads, wanted]);
  useEffect(() => () => reads.close(), [reads]);
  return data;
}

/** What the pane keeps beside its settings: the open row, the typed words. */
type Kept = Record<string, unknown>;

/** `kept` as it is now, and as the blocks follow it: typed words after a pause, the rest at once. */
function useKept(pane: PaneInstance, host: CanvasBoxHost) {
  const [now, setNow] = useState<Kept>(() => host.getState<Kept>() ?? {});
  // Set from outside (remote control's `uiState`): the widget follows.
  const [saved, setSaved] = useState(pane.uiState);
  if (pane.uiState !== saved) {
    setSaved(pane.uiState);
    if (!same(pane.uiState ?? {}, now)) setNow(pane.uiState ?? {});
  }
  const [followed, setFollowed] = useState(now);
  useEffect(() => {
    const t = setTimeout(() => setFollowed(now), TYPED_DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [now]);
  const keep = useCallback(
    (patch: Kept, typed: boolean) => {
      const next = { ...(host.getState<Kept>() ?? {}), ...patch };
      setNow(next);
      if (!typed) setFollowed(next);
      host.setState<Kept>(next);
    },
    [host],
  );
  return { now, followed, keep };
}

export function DescribedWidget({ entry, pane, host }: { entry: Entry; pane: PaneInstance; host: CanvasBoxHost }) {
  usePageFind();
  const configure = useConfigure(pane, host);
  const { now: typed, followed, keep } = useKept(pane, host);
  const settings = useMemo<Values>(() => ({ ...followed, ...pane.config }), [followed, pane.config]);
  const data = useWidgetData(host, entry, settings);
  const now = useNow(entry.tick(data));
  const head = useMemo(() => entry.head(data, settings), [entry, data, settings]);
  const blocks = useMemo(() => entry.describe(data, settings, now), [entry, data, settings, now]);

  const { title, state, error } = head;
  const badge = head.badge?.text;
  const badgeTone = head.badge?.tone;
  useEffect(() => {
    if (error === undefined) host.setReadiness(state);
    else host.setReadiness(state, error);
    host.setTitle(title, badge === undefined ? undefined : { text: badge, tone: badgeTone });
  }, [host, state, error, title, badge, badgeTone]);

  // ⌘-click shows the item in the pane this view opened before, else beside it.
  const { openTask, shownTaskId } = useTaskPane(pane, host);
  const { openRun, shown } = useRunPane(pane, host);
  const act = useCallback(
    (action: Action, e: LinkModifiers) => {
      if ("reload" in action) return host.hub.touch(action.reload, { force: true });
      if ("set" in action) {
        const saved = Object.entries(action.set).filter(([k]) => k in (entry.settings.properties ?? {}));
        const kept = Object.entries(action.set).filter(([k]) => !(k in (entry.settings.properties ?? {})));
        if (kept.length > 0) keep(Object.fromEntries(kept), false);
        if (saved.length > 0) configure(Object.fromEntries(saved));
        return;
      }
      const [, kind, id] = /^(task|run):(.+)$/.exec(action.open) ?? [];
      const [source, runId] = (id ?? "").split("/");
      if (kind === "task") openTask(Number(id), e);
      else if (source === "task" || source === "bot") openRun({ source, runId: Number(runId) }, e);
    },
    [host, entry, keep, configure, openTask, openRun],
  );
  const type = useCallback((key: string, text: string) => keep({ [key]: text }, true), [keep]);

  const name = entry.id.slice("axe.".length);
  const ctx: BlockContext = {
    name,
    paneId: pane.paneId,
    shown: shownTaskId !== null ? `task:${shownTaskId}` : shown ? `run:${shown.source}/${shown.runId}` : null,
    typed,
    act,
    type,
    manage,
  };
  return (
    <div className={styles.root} data-testid={`${name}-preset-${pane.paneId}`}>
      <Blocks blocks={blocks} ctx={ctx} />
      {head.spoken !== undefined && (
        <span className={styles.srOnly} aria-live="polite">
          {head.spoken}
        </span>
      )}
    </div>
  );
}
