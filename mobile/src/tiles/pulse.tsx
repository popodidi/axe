/** Pulse on the phone, as a tile and in full: its rules are client-core's, shared with Desktop. */
import { pulseFilter, pulseGraph, pulseLists, pulseOf, pulsePageReads, pulseReads, pulseStats, plural, PULSE_DONE, syncAgo, tileParts, TILE_ROOM, type Action, type Pulse, type PulseData, type PulseEnd } from "@axe-os/client-core";
import { pulseRuntimes, pulseSchedules } from "@axe-os/client-core/pulse-lists";
import type { PinSize } from "@axe-os/api-types";
import type { TasksListSnapshot } from "@axe-os/data-hub";
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { StyleSheet, useWindowDimensions, View } from "react-native";
import { useAttended, useNow, useSession, useView } from "../hooks";
import { rowsOf, type BlockContext } from "../item/blocks";
import { Problem, Rows, Top, useSheet, type Row } from "../item/sheet";
import { useWidgetData } from "../item/widget";
import { Follow } from "../links";
import { session } from "../session";
import { GUTTER } from "../theme";
import { Mark } from "../ui/glyphs";
import { T } from "../ui/text";
import { Activity } from "./activity";
import { Graph, type End } from "./graph";
import { MOST } from "./layout";
import { Parts, Title, useTileScale, WORDS } from "./parts";

const NONE = {};
const reads = { reads: (_: unknown, d: unknown) => pulseReads(d as PulseData) };
const page = { reads: (_: unknown, d: unknown) => pulsePageReads(d as PulseData) };

const shared = (inside: number, count: number, i: number) => ((i + 0.5) / count) * inside;

function SmallGraph({ d, p, width, height, moving }: { d: PulseData; p: Pulse; width: number; height: number; moving: boolean }) {
  const g = useMemo(() => pulseGraph(d, p, { few: 4, most: 4, nodes: 3 }), [d, p]);
  const bots = g.bots.map((b, i): End => ({ key: b.key, x: 5, y: shared(height, g.bots.length, i), r: 3.2, quiet: b.quiet }));
  const nodes = g.nodes.map((n, i): End => ({ key: n.key, x: width - 6, y: shared(height, g.nodes.length, i), r: 4.2, quiet: false }));
  return <Graph width={width} height={height} bots={bots} nodes={nodes} strands={g.strands} moving={moving} />;
}

/** Each stays together when the line breaks. */
const says = (p: Pulse) => ({
  escalated: p.escalated ? `${p.escalated}\u00a0escalated` : "",
  queued: p.queued ? `${p.queued}\u00a0queued` : "",
});

/** `moving`: the tile itself is on the screen, not scrolled away. */
export function PulseTile({ size, width, inSight, moving, label }: { size: PinSize; width: number; inSight: boolean; moving: boolean; label: (words: string) => void }) {
  const { conn, sync } = useSession();
  const offline = sync.phase === "offline";
  const connected = !offline && conn.status === "connected";
  const d = useWidgetData(reads, NONE, inSight) as PulseData;
  const now = useNow(inSight ? 60_000 : null);
  const scale = useTileScale();
  const p = useMemo(() => pulseOf(d), [d]);
  const { escalated, queued } = says(p);
  const live = p.runs === null ? "–" : connected ? `${plural(p.runs, "run")} live` : plural(p.runs, "run");
  const age = offline && sync.updatedAt ? syncAgo(sync.updatedAt, now) : "";
  const words = p.state === "loading" ? "Loading…" : p.state === "error" ? "Couldn’t load" : [p.runs === null ? "" : live, escalated, queued, age].filter(Boolean).join(", ");
  useEffect(() => label(words), [label, words]);
  const parts = useMemo(() => {
    if (size !== "large" && size !== "2x2") return [];
    const list = pulseLists(d, p, now).find((b) => b.type === "section" && b.key === "now");
    return list?.type === "section" ? tileParts(list.blocks, size, TILE_ROOM[size] - TILE_ROOM.wide - 8) : [];
  }, [d, p, now, size]);

  const under =
    p.state !== "ready" ? (
      <T {...WORDS} color="textTertiary">
        {p.state === "loading" ? "Loading…" : "Couldn’t load"}
      </T>
    ) : size === "small" ? (
      <T {...WORDS} numberOfLines={1} color={escalated ? "statusDanger" : "textTertiary"}>
        {escalated || queued || "running"}
      </T>
    ) : (
      <T {...WORDS} numberOfLines={scale > 1.3 ? 2 : 1} color="textTertiary">
        {!!escalated && <T {...WORDS} color="statusDanger">{escalated}</T>}
        {escalated && queued ? " · " : ""}
        {queued || (escalated ? "" : "Nothing waits")}
      </T>
    );
  const room = 68 * scale;
  const wide = size === "small" ? 0 : scale > 1.3 ? Math.min(96, width * 0.26) : Math.min(118, width * 0.32);
  return (
    <>
      <View style={s.top}>
        <View style={s.fill}>
          <View style={s.name}>
            <Mark size={12.5} />
            <Title text="Pulse" />
            {!!age && (
              <T size="small" color="textTertiary" numberOfLines={1} maxFontSizeMultiplier={MOST}>
                {age}
              </T>
            )}
          </View>
          <T weight="700" maxFontSizeMultiplier={MOST} numberOfLines={1} color={p.runs ? "textPrimary" : "textTertiary"} style={s.number}>
            {size === "small" && connected ? (p.runs === null ? "–" : `${p.runs} live`) : live}
          </T>
          {under}
        </View>
        {wide > 0 && p.state === "ready" && !offline && <SmallGraph d={d} p={p} width={wide} height={room} moving={moving && connected} />}
      </View>
      {parts.length > 0 && (
        <View style={{ marginTop: 8 }}>
          <Parts parts={parts} size="large" />
        </View>
      )}
    </>
  );
}

/** How long the count of finished tasks may be old: one read brings all of them. */
const DONE_AGAIN = 60_000;
const DONE_LATEST = 600_000;

/** The finished tasks, read when the view opens and again once a task has left the open ones. */
function useDone(active: TasksListSnapshot | undefined, inSight: boolean) {
  const [ask, setAsk] = useState(true);
  const view = useView(PULSE_DONE, inSight && ask) ?? undefined;
  // The history also covers every task. Let both reads finish before pausing them.
  const history = useView({ kind: "stats.history" }, inSight && ask);
  const at = useRef(0);
  const open = useRef<Set<number>>(undefined);
  const [left, setLeft] = useState(0);
  useEffect(() => {
    if (view?.status !== "ready" && view?.status !== "error") return;
    if (history?.status !== "ready" && history?.status !== "error") return;
    at.current = Date.now();
    setAsk(false);
  }, [view, history]);
  useEffect(() => {
    if (active?.status !== "ready") return;
    const now = new Set(active.tasks.map((t) => t.id));
    if (open.current && [...open.current].some((id) => !now.has(id))) setLeft((n) => n + 1);
    open.current = now;
  }, [active]);
  useEffect(() => {
    if (!inSight || ask) return;
    const t = setTimeout(() => setAsk(true), Math.max(0, at.current + (left ? DONE_AGAIN : DONE_LATEST) - Date.now()));
    return () => clearTimeout(t);
  }, [ask, inSight, left]);
  useEffect(() => {
    if (ask && left) setLeft(0);
  }, [ask, left]);
  return { done: view, history };
}

function EndWords({ end, side, width }: { end: PulseEnd; side: "left" | "right"; width: number }) {
  return (
    <View accessible accessibilityLabel={[end.title, end.detail].filter(Boolean).join(", ")} style={{ width, alignItems: side === "left" ? "flex-end" : "flex-start" }}>
      <T size="row" weight="600" numberOfLines={1} maxFontSizeMultiplier={MOST} color={end.quiet && side === "left" ? "textSecondary" : "textPrimary"}>
        {end.title}
      </T>
      {!!end.detail && (
        <T size="sub" numberOfLines={1} maxFontSizeMultiplier={MOST} color={end.tone === "failed" ? "statusDanger" : "textTertiary"}>
          {end.detail}
        </T>
      )}
    </View>
  );
}

function FullGraph({ d, p, moving }: { d: PulseData; p: Pulse; moving: boolean }) {
  const inner = useWindowDimensions().width - 2 * GUTTER;
  const scale = useTileScale();
  const g = useMemo(() => pulseGraph(d, p, { few: 4, most: 8, nodes: 5 }), [d, p]);
  if (!g.bots.length && !g.nodes.length) return null;
  const height = Math.max(g.bots.length, g.nodes.length) * 48 * scale;
  const words = inner * (scale > 1.3 ? 0.4 : 0.31);
  const middle = inner - 2 * words - 20;
  const at = (list: PulseEnd[], x: number, r: number) => list.map((e, i): End => ({ key: e.key, x, y: shared(height, list.length, i), r, quiet: e.quiet && x < middle / 2 }));
  const side = (list: PulseEnd[], which: "left" | "right") => (
    <View style={{ height }}>
      {list.map((e) => (
        <View key={e.key} style={s.end}>
          <EndWords end={e} side={which} width={words} />
        </View>
      ))}
    </View>
  );
  return (
    <View style={s.graph}>
      <View style={s.ends}>
        {side(g.bots, "left")}
        <Graph width={middle} height={height} bots={at(g.bots, 7, 4.5)} nodes={at(g.nodes, middle - 8, 5.5)} strands={g.strands} moving={moving} dot={4.6} line={1.8} />
        {side(g.nodes, "right")}
      </View>
      {g.more > 0 && (
        <T size="sub" color="textTertiary" style={s.more}>
          {plural(g.more, "more bot")} at work
        </T>
      )}
    </View>
  );
}

export function PulseView() {
  const { shown } = useSheet();
  const inSight = useAttended() && shown;
  const follow = useContext(Follow);
  const connected = useSession().conn.status === "connected";
  const [bot, setBot] = useState("");
  const [visible, setVisible] = useState(true);
  const onViewableItemsChanged = useCallback(({ viewableItems }: { viewableItems: { key: string }[] }) => {
    setVisible(viewableItems.some((v) => v.key === "graph"));
  }, []);
  const read = useWidgetData(page, NONE, inSight) as PulseData;
  const { done, history } = useDone(read.active, inSight);
  const d = useMemo<PulseData>(() => ({ ...read, done }), [read, done]);
  const p = useMemo(() => pulseOf(d, bot), [d, bot]);
  const beat = useNow(inSight ? 30_000 : null);
  const now = useMemo(() => Math.max(beat, Date.now()), [beat, d]);
  const act = useCallback((a: Action) => ("reload" in a ? session.hub.touch(a.reload, { force: true }) : "open" in a ? follow(a.open) : setBot(a.set.bot ?? "")), [follow]);
  const ctx = useMemo<BlockContext>(() => ({ typed: NONE, act, type: () => {} }), [act]);
  const rows = useMemo<Row[]>(
    () => [
      ...rowsOf([pulseFilter(d, bot), pulseStats(p, connected)], ctx, "top-"),
      ...(p.state === "ready" ? [{ key: "graph", el: () => <FullGraph d={d} p={p} moving={inSight && connected && visible} /> }] : []),
      ...rowsOf([...pulseLists(d, p, now), pulseRuntimes(d, now)], ctx),
      { key: "activity", el: () => <Activity d={d} history={history} bot={bot} now={now} inSight={inSight} /> },
      ...rowsOf(pulseSchedules(d, bot, now), ctx, "auto-"),
    ],
    [d, p, now, ctx, inSight, visible, connected, bot, history],
  );
  return (
    <>
      <Top item={{ kind: "pulse" }} icon={<Mark size={19} />} title="Pulse" subtitle={connected ? p.line : "Last known work"} />
      {p.state === "error" ? <Problem text={`Couldn’t load Pulse: ${p.error ?? "unknown error"}`} onRetry={() => (session.hub.touch("tasks", { force: true }), session.hub.touch("nodes", { force: true }))} /> : <Rows testID="pulse" onViewableItemsChanged={onViewableItemsChanged} rows={rows} windowSize={9} />}
    </>
  );
}

const s = StyleSheet.create({
  fill: { flex: 1 },
  top: { flexDirection: "row", alignItems: "center", gap: 10 },
  name: { flexDirection: "row", alignItems: "center", gap: 7 },
  number: { fontSize: 22, lineHeight: 26, fontVariant: ["tabular-nums"] },
  graph: { paddingTop: 18, paddingBottom: 6 },
  ends: { flexDirection: "row", gap: 10 },
  end: { flex: 1, justifyContent: "center" },
  more: { textAlign: "center", paddingTop: 6 },
});
