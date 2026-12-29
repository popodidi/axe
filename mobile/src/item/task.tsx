/** A task, read only: Desktop's task widget (task-preset.tsx, task-runs.tsx). Its runs open in the same sheet. */
import type { TaskEvent, TaskRun } from "@axe-os/api-types";
import { ago, classifyRunState, duration, epochMs, formatTaskStateLabel, fullDate, nodeTitleOf, runHintsFromEvents, taskNodeOf, taskTone, type RefTone } from "@axe-os/client-core";
import { controlHeight, refIcons, stateIcons } from "@axe-os/tokens";
import { useContext, useMemo, useState } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { useNow, useView } from "../hooks";
import { Follow, leads } from "../links";
import type { Theme } from "../theme";
import { Glyph, Mark } from "../ui/glyphs";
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

function EventRow({ e, artifact }: { e: TaskEvent; artifact: boolean }) {
  const follow = useContext(Follow);
  const body = e.body || e.kind;
  const opens = artifact && leads(body);
  return (
    <View style={s.event}>
      <T size="small" color="textTertiary">
        {artifact ? fullDate(e.at) : `${e.actor}  ${fullDate(e.at)}`}
      </T>
      <T selectable={!opens} numberOfLines={artifact ? undefined : 12} accessibilityRole={opens ? "link" : undefined} onPress={opens ? () => follow(body) : undefined} style={opens && s.link}>
        {body}
      </T>
    </View>
  );
}

export function TaskView({ id }: { id: number }) {
  const { shown } = useSheet();
  const [tab, setTab] = useState<Tab>("spec");
  const spec = { kind: "task.detail", taskId: id } as const;
  const view = useView(spec, shown);
  const nodes = useView({ kind: "nodes.list" }, shown)?.nodes;
  const events = useView(tab === "spec" ? null : { kind: "task.events", taskId: id }, shown);
  const runs = useView(tab === "runs" ? { kind: "task.runs", taskId: id } : null, shown);
  const now = useNow();
  const task = view?.task ?? null;
  const missing = missingOf(view, !!task, `Loading task #${id}…`, `Unable to open task #${id}`, spec);
  const detail = task?.detail ?? "";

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
    return list.length ? list.map((e) => ({ key: `event-${e.id}`, el: () => <EventRow e={e} artifact={artifact} /> })) : [words("none", artifact ? "No artifacts recorded." : "No events recorded yet.")];
  }, [detail, events, runs, tab]);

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
                <View style={s.line} accessible>
                  <Glyph icon={stateIcons.escalated} color="statusDanger" />
                  <T color="textSecondary" style={s.shrink}>
                    Awaiting owner action. Resolve it in chat.
                  </T>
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
});
