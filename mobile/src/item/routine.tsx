/** A routine, read only: schedule, next run, its bot's chat, the task it is about, and recent runs (shared with Desktop I-6). */
import { describeRoutineView, formatTaskStateLabel, fullDate, taskTone, type ItemBadgeTone } from "@axe-os/client-core";
import { controlHeight, kindIcons, radius, refIcons } from "@axe-os/tokens";
import { useContext, useMemo } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { useNow, useView } from "../hooks";
import { Follow } from "../links";
import { useTheme, type Theme } from "../theme";
import { chevronIcon, Dot, Glyph } from "../ui/glyphs";
import { T } from "../ui/text";
import { Fact, Loading, Problem, Rows, Top, missingOf, useSheet, type Row } from "./sheet";
import { TONES } from "./task";

const BADGE_COLOR: Record<ItemBadgeTone, keyof Theme> = {
  danger: "statusDanger",
  warning: "accentAmber",
  info: "accentBlue",
  neutral: "textTertiary",
};

export function RoutineView({ id }: { id: number }) {
  const theme = useTheme();
  const { shown } = useSheet();
  const follow = useContext(Follow);
  const now = useNow(shown ? 30_000 : null);

  const routinesSpec = useMemo(() => ({ kind: "routines.list" as const }), []);
  const routines = useView(routinesSpec, shown);
  const runs = useView(id > 0 ? { kind: "routine.tasks", routineId: id } : null, shown);
  const inbox = useView({ kind: "inbox.list" }, shown);

  const routine = useMemo(() => (routines?.routines ?? []).find((r) => r.id === id) ?? null, [routines, id]);
  const inboxEvents = useMemo(() => inbox?.groups?.find((g) => g.group === `routine:${id}`)?.events ?? [], [inbox, id]);

  const model = useMemo(
    () =>
      describeRoutineView({
        routineId: id,
        routine,
        runs: runs?.runs ?? [],
        runsError: runs?.status === "error" ? (runs.error ?? "Unable to load runs") : null,
        events: inboxEvents,
        nowMs: now,
      }),
    [id, routine, runs, inboxEvents, now],
  );

  const missing = missingOf(routines, routines?.status === "ready", `Loading routine #${id}…`, `Unable to open routine #${id}`, "routines");
  const runsLoading = !runs || runs.status === "idle" || (runs.status === "loading" && !runs.runs.length);

  const rows = useMemo<Row[]>(() => {
    const out: Row[] = [];

    if (model.templateTitle) {
      out.push({
        key: "template",
        el: () => (
          <T size="sub" color="textSecondary">
            {model.templateTitle}
          </T>
        ),
      });
    }

    if (model.botName) {
      const bot = model.botName;
      out.push({
        key: "bot-chat",
        el: () => (
          <Pressable testID="routine-open-bot" accessibilityRole="button" accessibilityLabel={`Open chat with ${bot}`} onPress={() => follow(`bot:${bot}`)} style={({ pressed }) => [s.linkRow, { backgroundColor: theme.surface2, borderColor: theme.borderColor }, pressed && s.pressed]}>
            <Glyph icon={kindIcons.chat} size={17} color="textSecondary" />
            <T weight="500" style={s.fill}>
              Open {bot} chat
            </T>
            <Glyph icon={chevronIcon} size={14} color="textTertiary" />
          </Pressable>
        ),
      });
    }

    out.push({
      key: "facts",
      el: () => (
        <View style={s.facts}>
          {model.schedule ? <Fact name="Schedule" value={model.schedule} /> : null}
          {model.nextRunText ? <Fact name="Next run" value={model.nextRunText} /> : null}
          {model.agent ? <Fact name="Agent" value={model.agent} /> : null}
          {model.model ? <Fact name="Model" value={model.model} /> : null}
          {model.repos.length > 0 && <Fact name="Repos" value={model.repos.join(", ")} />}
          {model.labels.length > 0 && <Fact name="Labels" value={model.labels.join(", ")} />}
        </View>
      ),
    });

    if (model.aboutTaskId !== null) {
      const tid = model.aboutTaskId;
      const about = model.aboutTask;
      const stateColor = about?.state ? TONES[taskTone(about.state)] : "textTertiary";
      out.push({
        key: "about-task",
        el: () => (
          <View style={s.block}>
            <T size="sub" weight="600" color="textTertiary" accessibilityRole="header">
              Task
            </T>
            <Pressable testID={`routine-task-${tid}`} accessibilityRole="button" onPress={() => follow(`task:${tid}`)} style={({ pressed }) => [s.linkRow, { backgroundColor: theme.surface2, borderColor: theme.borderColor }, pressed && s.pressed]}>
              <Glyph icon={refIcons.task} size={17} color="textSecondary" />
              <View style={s.fill}>
                <T weight="500" numberOfLines={2}>
                  {about ? about.title : `Task #${tid}`}
                </T>
                {about?.state ? (
                  <View style={s.stateLine}>
                    <Dot color={stateColor} size={7} />
                    <T size="sub" color={stateColor}>
                      {formatTaskStateLabel(about.state)}
                    </T>
                  </View>
                ) : null}
              </View>
              <Glyph icon={chevronIcon} size={14} color="textTertiary" />
            </Pressable>
          </View>
        ),
      });
    }

    out.push({
      key: "runs-head",
      el: () => (
        <T size="sub" weight="600" color="textTertiary" accessibilityRole="header" style={s.sectionHead}>
          Last runs
        </T>
      ),
    });

    if (runsLoading) {
      out.push({ key: "runs-loading", el: () => <Loading label="Loading runs…" bare /> });
    } else if (model.runsError) {
      out.push({ key: "runs-error", el: () => <Problem text={model.runsError!} /> });
    } else if (model.runs.length === 0) {
      out.push({ key: "runs-empty", el: () => <T color="textTertiary">No runs recorded yet.</T> });
    } else {
      for (const r of model.runs) {
        const tone = r.state ? TONES[taskTone(r.state)] : "textTertiary";
        out.push({
          key: `run-${r.id}-${r.taskId}`,
          el: () => (
            <Pressable testID={`routine-run-${r.taskId}`} accessibilityRole="button" onPress={() => follow(`task:${r.taskId}`)} style={({ pressed }) => [s.runRow, pressed && s.pressed]}>
              <View style={s.runTop}>
                <T weight="500" numberOfLines={1} style={s.fill}>
                  {r.title}
                </T>
                {r.state ? (
                  <T size="sub" color={tone}>
                    {formatTaskStateLabel(r.state)}
                  </T>
                ) : null}
              </View>
              <T size="small" color="textTertiary">
                {[r.taskId ? `#${r.taskId}` : null, r.createdAt ? fullDate(r.createdAt) : null].filter(Boolean).join(" · ")}
              </T>
            </Pressable>
          ),
        });
      }
    }

    return out;
  }, [model, theme, follow, runsLoading]);

  return (
    <>
      <Top
        item={{ kind: "routine", id }}
        icon={<Glyph icon={refIcons.routine} size={20} color="textSecondary" />}
        title={model.title}
        state={{ label: model.badge.text, color: BADGE_COLOR[model.badge.tone] }}
      />
      {missing ?? <Rows testID="routine-view" rows={rows} />}
    </>
  );
}

const s = StyleSheet.create({
  fill: { flex: 1 },
  pressed: { opacity: 0.6 },
  block: { gap: 8 },
  linkRow: { flexDirection: "row", alignItems: "center", gap: 10, minHeight: controlHeight.touch, borderWidth: StyleSheet.hairlineWidth, borderRadius: radius.md, paddingHorizontal: 14, paddingVertical: 10 },
  facts: { gap: 8 },
  stateLine: { flexDirection: "row", alignItems: "center", gap: 6, marginTop: 2 },
  sectionHead: { paddingTop: 10 },
  runRow: { minHeight: controlHeight.touch, paddingVertical: 6, gap: 2 },
  runTop: { flexDirection: "row", alignItems: "baseline", gap: 10 },
});
