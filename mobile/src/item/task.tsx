/** A task, read only: Desktop's task widget (task-preset.tsx, task-runs.tsx). Its runs open in the same sheet. */
import type { TaskEvent, TaskRun } from "@axe-os/api-types";
import { ago, classifyRunState, duration, epochMs, escalationQuestionFromTaskEvents, formatTaskStateLabel, fullDate, nodeTitleOf, runHintsFromEvents, taskNodeOf, taskTone, type RefTone } from "@axe-os/client-core";
import { controlHeight, kindIcons, radius, refIcons, stateIcons } from "@axe-os/tokens";
import { useContext, useMemo, useState } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { useNow, useView } from "../hooks";
import { Follow, leads } from "../links";
import { useTheme, type Theme } from "../theme";
import { chevronIcon, Glyph, Mark } from "../ui/glyphs";
import { Block, readMarkdown } from "../ui/markdown";
import { Tabs } from "../ui/parts";
import { T } from "../ui/text";
import { Fact, Loading, Problem, Rows, Top, missingOf, useSheet, type Row } from "./sheet";

export const TONES: Record<RefTone, keyof Theme> = { info: "accentBlue", success: "accentTeal", warning: "accentAmber", danger: "statusDanger", muted: "textTertiary" };

const TABS = [
  { id: "spec", label: "Spec" },
  { id: "artifacts", label: "Artifacts" },
  { id: "events", label: "Events" },
  { id: "runs", label: "Runs" },
] as const;
type Tab = (typeof TABS)[number]["id"];

const words = (key: string, text: string): Row => ({ key, el: () => <T color="textTertiary">{text}</T> });

function RunRow({ run, model }: { run: TaskRun; model?: string }) {
  const follow = useContext(Follow);
  const now = useNow(run.ended_at ? undefined : 1000);
  const state = classifyRunState(run);
  const from = epochMs(run.started_at);
  const took = from === undefined ? "" : duration(Math.max(0, (epochMs(run.ended_at) ?? now) - from));
  const tone = state.tone === "running" ? "accentBlue" : state.tone === "failed" ? "statusDanger" : "textTertiary";
  return (
    <Pressable testID={`run-${run.id}`} accessibilityRole="button" onPress={() => follow(`run:task/${run.id}`)} style={({ pressed }) => [s.run, pressed && s.pressed]}>
      <View style={s.line}>
        {state.tone === "running" ? <Mark working size={15} color="textPrimary" /> : null}
        <T weight="500">Run #{run.id}</T>
        <T color={tone} style={s.shrink}>
          {state.label}
        </T>
        <T size="small" color="textTertiary" style={s.end}>
          {took}
        </T>
      </View>
      <T size="sub" color="textTertiary">
        {[run.agent || "Unknown runtime", model, fullDate(run.started_at)].filter(Boolean).join(" · ")}
      </T>
      {!!run.current_activity && (
        <T size="sub" color="textSecondary" numberOfLines={2}>
          {run.current_activity}
        </T>
      )}
    </Pressable>
  );
}

function EventRow({ e, artifact, highlighted }: { e: TaskEvent; artifact: boolean; highlighted?: boolean }) {
  const theme = useTheme();
  const follow = useContext(Follow);
  const body = e.body || e.kind;
  const opens = artifact && leads(body);
  return (
    <View testID={highlighted ? `task-event-hit-${e.id}` : `task-event-${e.id}`} style={[s.event, highlighted && { backgroundColor: theme.accentBlueBg, borderRadius: radius.sm, paddingHorizontal: 10 }]}>
      <T size="small" color="textTertiary">
        {artifact ? fullDate(e.at) : `${e.actor}  ${fullDate(e.at)}`}
      </T>
      <T selectable={!opens} numberOfLines={artifact ? undefined : 12} accessibilityRole={opens ? "link" : undefined} onPress={opens ? () => follow(body) : undefined} style={opens && s.link}>
        {body}
      </T>
    </View>
  );
}

export type TaskViewConfig = {
  tab?: string;
  highlightEventAt?: string;
  highlightEventText?: string;
};

export function TaskView({ id, config }: { id: number; config?: TaskViewConfig }) {
  const theme = useTheme();
  const { shown } = useSheet();
  const follow = useContext(Follow);
  const initialTab: Tab = config?.tab === "events" || config?.tab === "artifacts" || config?.tab === "runs" ? config.tab : "spec";
  const [tab, setTab] = useState<Tab>(initialTab);
  const spec = { kind: "task.detail", taskId: id } as const;
  const view = useView(spec, shown);
  const nodes = useView({ kind: "nodes.list" }, shown)?.nodes;
  const task = view?.task ?? null;
  const needEvents = tab !== "spec" || task?.state === "escalated";
  const events = useView(needEvents ? { kind: "task.events", taskId: id } : null, shown);
  const runs = useView(tab === "runs" ? { kind: "task.runs", taskId: id } : null, shown);
  const now = useNow();
  const missing = missingOf(view, !!task, `Loading task #${id}…`, `Unable to open task #${id}`, spec);
  const detail = task?.detail ?? "";
  const escalationQuestion = useMemo(
    () => (task?.state === "escalated" ? escalationQuestionFromTaskEvents(events?.events ?? []) : null),
    [task?.state, events?.events],
  );
  const ownerBot = task?.owner?.startsWith("bot:") ? task.owner.slice(4) : null;

  const highlightedEventId = useMemo(() => {
    const list = events?.events ?? [];
    if (list.length === 0) return null;
    const textNeedle = typeof config?.highlightEventText === "string" ? config.highlightEventText.trim().toLowerCase() : "";
    const targetAt = typeof config?.highlightEventAt === "string" ? Date.parse(config.highlightEventAt) : NaN;
    if (textNeedle) {
      const byText = list.find((e) => (e.body ?? "").toLowerCase().includes(textNeedle));
      if (byText) return byText.id;
    }
    if (Number.isFinite(targetAt)) {
      let best: TaskEvent | null = null;
      let bestDiff = Infinity;
      for (const e of list) {
        const diff = Math.abs(Date.parse(e.at) - targetAt);
        if (diff < bestDiff) {
          bestDiff = diff;
          best = e;
        }
      }
      if (best && bestDiff <= 120_000) return best.id;
    }
    return null;
  }, [events?.events, config?.highlightEventAt, config?.highlightEventText]);

  const rows = useMemo<Row[]>(() => {
    if (tab === "spec") {
      const blocks = readMarkdown(detail);
      return blocks.length ? blocks.map((t, i) => ({ key: `spec-${i}`, el: () => <Block t={t} first={i === 0} /> })) : [words("none", "No specification body.")];
    }
    if (tab === "runs") {
      if (!runs || runs.status === "idle" || (runs.status === "loading" && !runs.runs.length)) return [{ key: "loading", el: () => <Loading label="Loading runs…" /> }];
      if (runs.status === "error") return [{ key: "error", el: () => <Problem text={`Unable to load runs: ${runs.error ?? "Request failed"}`} /> }];
      const hints = runHintsFromEvents(events?.events ?? []);
      return runs.runs.length ? runs.runs.map((r) => ({ key: `run-${r.id}`, el: () => <RunRow run={r} model={hints.get(r.log_path)?.model} /> })) : [words("none", "No runs recorded yet.")];
    }
    if (!events || events.status === "idle" || (events.status === "loading" && !events.events.length)) return [{ key: "loading", el: () => <Loading label={`Loading ${tab}…`} /> }];
    if (events.status === "error") return [{ key: "error", el: () => <Problem text={`Unable to load ${tab}: ${events.error ?? "Request failed"}`} /> }];
    const artifact = tab === "artifacts";
    const list = artifact ? events.events.filter((e) => e.kind === "artifact" && e.body) : events.events;
    return list.length ? list.map((e) => ({ key: `event-${e.id}`, el: () => <EventRow e={e} artifact={artifact} highlighted={!artifact && highlightedEventId === e.id} /> })) : [words("none", artifact ? "No artifacts recorded." : "No events recorded yet.")];
  }, [detail, events, runs, tab, highlightedEventId]);

  const own = task && taskNodeOf(task);
  return (
    <>
      <Top item={{ kind: "task", id }} icon={<Glyph icon={refIcons.task} size={20} color="textSecondary" />} title={`#${id}`} state={task ? { label: formatTaskStateLabel(task.state), color: TONES[taskTone(task.state)] } : undefined} />
      {missing ?? (
        <Rows
          key={tab}
          testID="task"
          rows={rows}
          ListHeaderComponent={
            <View style={s.head}>
              <T size="head" weight="700" style={s.title} selectable>
                {task!.title}
              </T>
              {task!.state === "escalated" && (
                <View style={[s.questionCard, { backgroundColor: theme.surface2, borderColor: theme.statusDanger + "55" }]} accessible>
                  <View style={s.line}>
                    <Glyph icon={stateIcons.escalated} color="statusDanger" />
                    <T weight="600" color="statusDanger">
                      Escalated
                    </T>
                  </View>
                  <T color="textPrimary" selectable>
                    {escalationQuestion ?? "Awaiting owner action. Resolve it in chat."}
                  </T>
                  {ownerBot && (
                    <Pressable testID="task-open-bot" accessibilityRole="button" accessibilityLabel={`Open chat with ${ownerBot}`} onPress={() => follow(`bot:${ownerBot}`)} style={({ pressed }) => [s.botLink, pressed && s.pressed]}>
                      <Glyph icon={kindIcons.chat} size={16} color="textSecondary" />
                      <T size="sub" weight="500" color="textPrimary" style={s.shrink}>
                        Open {ownerBot} chat
                      </T>
                      <Glyph icon={chevronIcon} size={13} color="textTertiary" />
                    </Pressable>
                  )}
                </View>
              )}
              <View style={s.facts}>
                <Fact name="Owner" value={task!.owner?.replace(/^bot:/, "") || "—"} />
                {!!task!.repos?.length && <Fact name="Repos" value={task!.repos.join(", ")} />}
                {(nodes?.length ?? 0) > 1 && <Fact name="Node" value={own!.node ? nodeTitleOf(own!.node, nodes) : "auto"} />}
                <Fact name="Runs" value={String(task!.runs)} />
                <Fact name="Updated" value={ago(task!.updated_at, now)} />
                {task!.labels.length > 0 && <Fact name="Labels" value={task!.labels.join(", ")} />}
              </View>
              <Tabs tabs={TABS} value={tab} onChange={setTab} />
            </View>
          }
        />
      )}
    </>
  );
}

const s = StyleSheet.create({
  head: { gap: 14, paddingBottom: 4 },
  title: { fontSize: 22, lineHeight: 28 },
  facts: { gap: 8 },
  line: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 10 },
  end: { marginLeft: "auto", fontVariant: ["tabular-nums"] },
  run: { minHeight: controlHeight.touch, paddingVertical: 8, gap: 3 },
  event: { gap: 2, paddingVertical: 4 },
  link: { textDecorationLine: "underline" },
  shrink: { flexShrink: 1 },
  pressed: { opacity: 0.6 },
  questionCard: { borderWidth: StyleSheet.hairlineWidth, borderRadius: radius.md, paddingHorizontal: 14, paddingVertical: 12, gap: 8 },
  botLink: { flexDirection: "row", alignItems: "center", gap: 8, paddingTop: 4, minHeight: controlHeight.touch },
});
