/** A widget made of blocks, in the sheet: reads what its entry in client-core asks for while it is in sight, keeps its filters, and draws what `describe()` returns. */
import { WidgetReads, type Action, type DescribedWidget, type DescribedWidgetId, type ReadView, type Values, type WidgetData } from "@axe-os/client-core";
import type { ViewSnapshot, ViewSpec } from "@axe-os/data-hub";
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { AccessibilityInfo } from "react-native";
import { useAttended, useNow, useSession } from "../hooks";
import { Follow } from "../links";
import { session } from "../session";
import { Glyph } from "../ui/glyphs";
import { rowsOf, type BlockContext } from "./blocks";
import { Rows, Top, useSheet } from "./sheet";

/** The last good answer before one that failed. */
const before = new WeakMap<ViewSnapshot, ViewSnapshot>();

const readHub: ReadView = (spec, got) => {
  let good: ViewSnapshot | undefined;
  const take = (snap: ViewSnapshot) => {
    if (snap.status === "ready") good = snap;
    else if (good) before.set(snap, good);
    got(snap);
  };
  const sub = session.hub.subscribe(spec, take);
  take(sub.snapshot);
  return { off: sub.unsubscribe, pause: sub.setPaused };
};

/** The data `reads` asks for. Without a connection what was there stays, and the line in the header says why it is old. */
export function useWidgetData(entry: Pick<DescribedWidget, "reads">, settings: Values, inSight: boolean): WidgetData {
  const [got, setGot] = useState<WidgetData>({});
  const connected = useSession().conn.status === "connected";
  const data = useMemo<WidgetData>(
    () => (connected ? got : Object.fromEntries(Object.entries(got).map(([name, snap]) => [name, snap?.status === "error" ? (before.get(snap) ?? snap) : snap]))),
    [connected, got],
  );
  const reads = useMemo(() => new WidgetReads(readHub, setGot), []);
  const wanted = JSON.stringify(entry.reads(settings, data));
  useEffect(() => reads.pause(!inSight), [reads, inSight]);
  useEffect(() => reads.want(JSON.parse(wanted) as Record<string, ViewSpec>), [reads, wanted]);
  useEffect(() => () => reads.close(), [reads]);
  return data;
}

/** The pause after typing before the data is asked for. */
const TYPING_MS = 200;

/** The filters while the sheet is open: as they are, and as the blocks follow them (typed words after a pause). */
function useFilters() {
  const latest = useRef<Values>({});
  const [typed, setTyped] = useState<Values>({});
  const [followed, setFollowed] = useState<Values>({});
  useEffect(() => {
    const t = setTimeout(() => setFollowed(typed), TYPING_MS);
    return () => clearTimeout(t);
  }, [typed]);
  const set = useCallback((patch: Values, typing: boolean) => {
    latest.current = { ...latest.current, ...patch };
    setTyped(latest.current);
    if (!typing) setFollowed(latest.current);
  }, []);
  return { typed, followed, set };
}

export function WidgetView({ entry }: { entry: DescribedWidget }) {
  const { shown } = useSheet();
  const inSight = useAttended() && shown;
  const follow = useContext(Follow);
  const { typed, followed, set } = useFilters();
  const settings = useMemo<Values>(() => ({ ...entry.defaults, ...followed }), [entry, followed]);
  const data = useWidgetData(entry, settings, inSight);
  const beat = useNow(inSight ? entry.tick(data) : null);
  // New data is never older than the clock it is read with.
  const now = useMemo(() => Math.max(beat, Date.now()), [beat, data]);

  const act = useCallback(
    (action: Action) => {
      if ("reload" in action) session.hub.touch(action.reload, { force: true });
      else if ("set" in action) set(action.set, false);
      else follow(action.open);
    },
    [follow, set],
  );
  const type = useCallback((key: string, text: string) => set({ [key]: text }, true), [set]);
  const ctx = useMemo<BlockContext>(() => ({ typed, act, type }), [typed, act, type]);
  const rows = useMemo(() => rowsOf(entry.describe(data, settings, now), ctx), [entry, data, settings, now, ctx]);

  const { title, spoken } = entry.head(data, settings);
  useEffect(() => {
    if (spoken && inSight) AccessibilityInfo.announceForAccessibility(spoken);
  }, [spoken, inSight]);

  return (
    <>
      <Top item={{ kind: "widget", id: entry.id as DescribedWidgetId }} icon={<Glyph icon={entry.icon} size={20} color="textSecondary" />} title={entry.title} subtitle={title} />
      <Rows testID="widget" rows={rows} windowSize={9} keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag" />
    </>
  );
}
