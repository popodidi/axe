/**
 * One run of a bot or a task, live or finished: Desktop's run view
 * (run-view.tsx) with its words. While it works the newest step stays at the
 * bottom, unless the reader scrolled up.
 */
import type { BotRun, TaskRun } from "@axe-os/api-types";
import {
  asItem,
  buildTranscript,
  contextLabel,
  count,
  duration,
  epochMs,
  nodeTitleOf,
  nothingText,
  OUTCOME_LABEL,
  RUN_FILTERS,
  RUN_KEEPS,
  runChatId,
  runningSteps,
  runNotice,
  runOutcome,
  runStart,
  runtimeOf,
  size,
  stepOf,
  stepTime,
  usageTotals,
  type RunFilter,
  type RunMeta,
  type RunNotice,
  type TranscriptEntry,
} from "@axe-os/client-core";
import { controlHeight, kindIcons, radius, stepIcons } from "@axe-os/tokens";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { FlatList, Pressable, StyleSheet, View, type NativeScrollEvent, type NativeSyntheticEvent } from "react-native";
import { act, useAttended, useNow, useView } from "../hooks";
import type { Item } from "../links";
import { session } from "../session";
import { useTheme } from "../theme";
import { Glyph, Mark, stopIcon } from "../ui/glyphs";
import { Markdown } from "../ui/markdown";
import { clock } from "../ui/message";
import { Soft, Tabs } from "../ui/parts";
import { T } from "../ui/text";
import { Fact, Fold, Foot, Loading, Output, Rows, Top, useSheet, type Row } from "./sheet";

const TABS = [...RUN_FILTERS, { id: "details", label: "Details" }] as const;
type Tab = RunFilter | "details";

/** How near the end still counts as at the end. */
const END_SLACK = 40;

function Elapsed({ from, words = duration }: { from: number; words?: (ms: number) => string }) {
  return words(Math.max(0, useNow(1000) - from));
}

function Card({ small, children }: { small: string; children?: React.ReactNode }) {
  const theme = useTheme();
  return (
    <View style={[s.card, { backgroundColor: theme.surface2 }]}>
      <T size="small" color="textTertiary">
        {small}
      </T>
      {children}
    </View>
  );
}

/** A record's time; not one to three lines tall when the text is large. */
const Stamp = ({ at }: { at?: number }) =>
  at === undefined ? null : (
    <T size="small" color="textTertiary" style={s.stamp}>
      {clock(new Date(at).toISOString())}
    </T>
  );

const Step = memo(
  function Step({ e, live, onToggle }: { e: TranscriptEntry; live: boolean; onToggle: () => void }) {
    // Steps seen in one read have the same time: how long they took is not known.
    const took = e.at !== undefined && e.endAt !== undefined && e.endAt > e.at ? stepTime(e.endAt - e.at) : "";
    if (e.kind === "message")
      return e.label === "User" ? (
        <Card small="Sent to the agent">
          <Markdown text={e.body} />
        </Card>
      ) : (
        <View style={s.say}>
          <View style={s.fill}>
            <Markdown text={e.body} />
          </View>
          <Stamp at={e.at} />
        </View>
      );
    if (e.kind === "system")
      return (
        <T size="sub" color="textTertiary">
          {e.label}
          {e.body ? ` · ${e.body}` : ""}
        </T>
      );
    if (e.kind === "thinking")
      return (
        <Fold lead={<Glyph icon={stepIcons.thinking} />} label="Thinking" end={took} onToggle={onToggle}>
          {() => <Markdown text={e.body} />}
        </Fold>
      );
    if (e.kind === "tool") {
      const step = stepOf(e);
      return (
        <Fold
          lead={live ? <Mark working size={17} color="textPrimary" /> : <Glyph icon={stepIcons[step.icon]} color={e.error ? "statusDanger" : undefined} />}
          label={[step.label, step.code].filter(Boolean).join(" ")}
          strong={live}
          failed={e.error}
          end={
            live && e.at !== undefined ? (
              <T size="small" color="textTertiary">
                <Elapsed from={e.at} words={stepTime} />
              </T>
            ) : e.error ? (
              `Failed${took ? ` · ${took}` : ""}`
            ) : (
              took
            )
          }
          onToggle={onToggle}
        >
          {() =>
            step.input.startsWith("$ ") ? (
              <Output text={step.input + (e.body ? `\n${e.body}` : "")} />
            ) : (
              <>
                {!!step.input && <Output label="Input" text={step.input} />}
                {e.body ? <Output label="Output" text={e.body} /> : <T color="textTertiary">{live ? "No output yet." : "No output recorded."}</T>}
              </>
            )
          }
        </Fold>
      );
    }
    if (e.error)
      return (
        <View>
          <T weight="600" color="statusDanger">
            {e.label}
          </T>
          <T color="textSecondary" selectable>
            {e.body}
          </T>
        </View>
      );
    return (
      <Fold lead={<Glyph icon={stepIcons.tool} />} label={e.label} onToggle={onToggle}>
        {() => <Output text={e.body} />}
      </Fold>
    );
  },
  (a, b) => a.live === b.live && a.onToggle === b.onToggle && (["key", "kind", "label", "body", "input", "status", "error", "at", "endAt"] as const).every((k) => a.e[k] === b.e[k]),
);

function NoticeCard({ notice, onRetry }: { notice: RunNotice; onRetry: () => void }) {
  return (
    <View style={s.notice} accessibilityRole={notice.kind === "error" ? "alert" : undefined}>
      {(notice.kind === "starting" || notice.kind === "busy") && <Mark working />}
      <T weight="600">{notice.title}</T>
      <T color="textSecondary">{notice.text}</T>
      {notice.retry && <Soft label="Retry" onPress={onRetry} />}
    </View>
  );
}

const capital = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);

/** The facts of Desktop's Details, one list; empty ones are left out. */
function details(source: "task" | "bot", runId: number, run: TaskRun | BotRun | null, meta: RunMeta | null, machine: string): Row[] {
  const rt = runtimeOf(meta ?? undefined, run?.agent);
  const from = epochMs(run?.started_at);
  const to = epochMs(run?.ended_at);
  const reason = run ? ("end_reason" in run ? run.end_reason : "stop_reason" in run ? run.stop_reason : null) : null;
  const usage = usageTotals(meta ?? undefined);
  // Usage is only recorded at the end.
  const none = !run || !meta ? "" : run.ended_at ? "Not recorded" : "When it ends";
  const facts: [string, string][] = [
    ["Started", run ? clock(run.started_at) : ""],
    ["Started by", runStart(source, run, meta)?.by ?? ""],
    ["Context", run?.mode ? (run.mode === "fresh" ? "Fresh session" : "Resumed session") : ""],
    ["Took", from !== undefined && to !== undefined ? duration(to - from) : ""],
    ["Ended", run?.ended_at && reason && reason !== "exit" ? capital(reason.replace(/_/g, " ")) : ""],
    ["Exit code", run?.ended_at && run.exit_code ? String(run.exit_code) : ""],
    ["Number", `#${runId}`],
    ["Runtime", rt.runtime],
    ["Model", rt.model],
    ["Effort", rt.effort],
    ["Machine", machine],
    ["Cost", usage ? `$${usage.cost.toFixed(2)}` : none],
    ["Tokens in", usage ? count(usage.input) : none],
    ["Tokens out", usage ? count(usage.output) : none],
    ["Cache read", usage ? count(usage.cache_read) : ""],
    ["Cache written", usage ? count(usage.cache_write) : ""],
  ];
  const files = meta?.files;
  const prompts = (
    [
      ["System prompt", files?.system_prompt],
      ["User prompt", files?.prompt],
    ] as const
  ).filter(([, f]) => typeof f?.text === "string");
  return [
    ...facts.filter(([, v]) => v).map(([k, v]) => ({ key: k, el: () => <Fact name={k} value={v} /> })),
    ...prompts.map(([k, f]) => ({
      key: k,
      el: () => (
        <Fold label={k} end={size(f!.bytes ?? f!.text!.length)}>
          {() => <Output text={f!.text!} />}
        </Fold>
      ),
    })),
  ];
}

/** Stops the bot's run in this chat, as `/cancel` does. */
function Stop({ chatId, runId }: { chatId: number; runId: number }) {
  const [asked, setAsked] = useState(false);
  const [said, setSaid] = useState("");
  const stop = async () => {
    setAsked(true);
    setSaid("");
    const r = await act({ type: "stopRun", chatId });
    if (r.ok && r.value.stopped) return session.hub.touch({ kind: "run.log", source: "bot", runId }, { force: true });
    setAsked(false);
    setSaid(r.ok ? "Nothing is running here" : r.error);
  };
  return (
    <Foot>
      {!!said && (
        <T size="sub" color="textSecondary" accessibilityRole="alert">
          {said}
        </T>
      )}
      <Soft label={asked ? "Stopping…" : "Stop run"} icon={stopIcon} danger disabled={asked} onPress={() => void stop()} />
    </Foot>
  );
}

export function RunView({ item, source, runId }: { item: Item; source: "task" | "bot"; runId: number }) {
  const { shown } = useSheet();
  const attended = useAttended();
  const inSight = shown && attended;
  const theme = useTheme();
  const log = useView({ kind: "run.log", source, runId }, inSight);
  const metaView = useView({ kind: "run.meta", source, runId }, inSight);
  const nodes = useView({ kind: "nodes.list" }, inSight)?.nodes;
  const [tab, setTab] = useState<Tab>("all");
  const run = log?.run ?? null;
  const meta = metaView?.meta ?? null;
  const live = !!run && !run.ended_at;

  const recorded = run && "dispatcher" in run ? run.dispatcher : meta?.run?.dispatcher;
  const node = typeof recorded === "string" ? recorded.replace(/^node:/, "") : "";
  const machine = node && nodeTitleOf(node, nodes);
  const context = run && "context" in run ? run.context : undefined;
  const chatId = runChatId(context);
  const chatRef = `chat:${chatId}`;
  const chat = useView(chatId === null ? null : { kind: "refs.batch", refs: [chatRef] }, inSight)?.refs[chatRef];
  const who = run ? ("bot" in run ? run.bot : `#${run.task_id}`) : "";
  const about = source === "task" ? (meta?.task?.title ?? "") : typeof chat?.title === "string" && chat.title ? chat.title : contextLabel(context);
  // A direct chat has its bot's name: once is enough.
  const title = (about !== who && about) || who || `Run #${runId}`;

  const outcome = run && OUTCOME_LABEL[runOutcome(asItem(source, run))].toLowerCase();
  const from = epochMs(run?.started_at);
  const to = epochMs(run?.ended_at);
  const now = useNow(live ? 1000 : undefined);
  const took = from === undefined ? "" : duration(Math.max(0, (to ?? now) - from));
  const subtitle = [title === who ? `run #${runId}` : who, outcome && `${outcome} ${took}`].filter(Boolean).join(" · ");

  const lines = log?.lines;
  const harness = runtimeOf(meta ?? undefined, run?.agent).harness;
  const entries = useMemo(() => buildTranscript(lines ?? [], harness), [lines, harness]);
  const running = useMemo(() => (live && !log?.detached ? runningSteps(entries) : new Set<string>()), [entries, live, log?.detached]);
  const notice = runNotice(log, machine);
  const loading = !log || log.status === "idle" || (log.status === "loading" && !log.lines.length);
  const start = runStart(source, run, meta);
  const lastAt = entries.at(-1)?.endAt ?? entries.at(-1)?.at ?? from;

  // Follows the end like Desktop: only the reader's own scroll stops it.
  const list = useRef<FlatList<Row>>(null);
  const follows = useRef(true);
  const toggled = useRef(false);
  const [atEnd, setAtEnd] = useState(true);
  const settle = useCallback(() => {
    if (toggled.current) toggled.current = false;
    else if (follows.current) list.current?.scrollToEnd({ animated: false });
  }, []);
  const onToggle = useCallback(() => void (toggled.current = true), []);
  const dragged = useRef(false);
  const onScroll = ({ nativeEvent: n }: NativeSyntheticEvent<NativeScrollEvent>) => {
    const end = n.contentSize.height - n.contentOffset.y - n.layoutMeasurement.height < END_SLACK;
    if (end) follows.current = true;
    else if (dragged.current) follows.current = false;
    setAtEnd(end || follows.current);
  };
  useEffect(() => {
    follows.current = tab !== "details";
  }, [tab]);
  const reload = () => {
    void act({ type: "resetRunLog", source, runId });
    session.hub.touch({ kind: "run.meta", source, runId }, { force: true });
  };
  const toLatest = () => {
    follows.current = true;
    if (log?.detached) void act({ type: "resetRunLog", source, runId });
    list.current?.scrollToEnd({ animated: false });
    setAtEnd(true);
  };

  const rows = useMemo<Row[]>(() => {
    if (tab === "details") return details(source, runId, run, meta, machine);
    const kept = tab === "all" ? entries : entries.filter(RUN_KEEPS[tab]);
    return kept.map((e) => ({ key: e.key, el: () => <Step e={e} live={running.has(e.key)} onToggle={onToggle} /> }));
  }, [entries, machine, meta, onToggle, run, runId, running, source, tab]);
  const gone = notice?.kind === "missing" || notice?.kind === "denied";
  const steps = tab !== "details";
  const working = live && !running.size && !notice && !log?.detached && tab === "all" && !loading;

  return (
    <>
      <Top item={item} icon={live ? <Mark working size={20} color="textPrimary" /> : <Glyph icon={kindIcons.runs} size={20} color="textSecondary" />} title={title} subtitle={subtitle} />
      {!gone && (
        <View style={s.tabs}>
          <Tabs tabs={TABS} value={tab} onChange={setTab} />
        </View>
      )}
      <View style={s.fill}>
        <Rows
          key={steps ? "steps" : "details"}
          ref={list}
          testID="run"
          rows={rows}
          onContentSizeChange={steps ? settle : undefined}
          onLayout={steps ? settle : undefined}
          onScroll={steps ? onScroll : undefined}
          onScrollBeginDrag={() => void (dragged.current = true)}
          onMomentumScrollEnd={() => void (dragged.current = false)}
          maintainVisibleContentPosition={{ minIndexForVisible: 0 }}
          ListHeaderComponent={
            steps && !gone ? (
              <View style={s.head}>
                {start && (tab === "all" || tab === "messages") && (
                  <Card small={start.label}>
                    {!!start.text && (
                      <T selectable numberOfLines={12}>
                        {start.text}
                      </T>
                    )}
                  </Card>
                )}
                {!!entries.length && log && !log.beginning && (
                  <Soft
                    label="Load earlier steps"
                    disabled={log.loadingMore}
                    onPress={() => {
                      follows.current = false;
                      void act({ type: "loadOlderRunLog", source, runId });
                    }}
                  />
                )}
              </View>
            ) : undefined
          }
          ListFooterComponent={
            steps || gone ? (
              <View>
                {working && (
                  <View style={s.working}>
                    <Mark working size={17} color="textPrimary" />
                    <T weight="600" style={s.fill}>
                      Working…
                    </T>
                    {lastAt !== undefined && (
                      <T size="small" color="textTertiary">
                        <Elapsed key={lastAt} from={lastAt} words={stepTime} />
                      </T>
                    )}
                  </View>
                )}
                {loading && !notice && <Loading label="Loading the run…" />}
                {notice && <NoticeCard notice={notice} onRetry={reload} />}
                {!loading && !notice && !rows.length && !working && tab !== "details" && <T color="textTertiary">{nothingText(tab, !entries.length)}</T>}
              </View>
            ) : metaView?.error && !meta ? (
              <T color="textTertiary">The details did not load.</T>
            ) : undefined
          }
        />
        {steps && !!entries.length && (!atEnd || log?.detached) && (
          <Pressable accessibilityRole="button" onPress={toLatest} style={({ pressed }) => [s.latest, { backgroundColor: theme.surfaceOverlay, borderColor: theme.borderColor }, pressed && s.pressed]}>
            <T size="sub" weight="600">
              Jump to latest
            </T>
          </Pressable>
        )}
      </View>
      {live && source === "bot" && chatId !== null && <Stop chatId={chatId} runId={runId} />}
    </>
  );
}

const s = StyleSheet.create({
  fill: { flex: 1 },
  pressed: { opacity: 0.6 },
  tabs: { paddingHorizontal: 20 },
  head: { gap: 10 },
  say: { flexDirection: "row", gap: 14, paddingVertical: 4 },
  stamp: { fontVariant: ["tabular-nums"], paddingTop: 3 },
  card: { borderRadius: radius.md, padding: 14, gap: 4 },
  notice: { gap: 8, paddingVertical: 10, alignItems: "stretch" },
  working: { flexDirection: "row", alignItems: "center", gap: 19, minHeight: controlHeight.touch },
  latest: { position: "absolute", bottom: 12, alignSelf: "center", minHeight: 40, justifyContent: "center", borderRadius: 20, borderWidth: StyleSheet.hairlineWidth, paddingHorizontal: 18, boxShadow: "0 4px 16px rgba(0, 0, 0, 0.2)" },
});
