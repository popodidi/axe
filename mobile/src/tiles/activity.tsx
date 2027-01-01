/** Pulse's last two weeks. Each day has room for a finger and reads out its value. */
import { plural, type PulseData } from "@axe-os/client-core";
import { usd } from "@axe-os/client-core/cost";
import { DAYS, dayKey, digestAttention, digestCost, digestHistory, doneByDay, heatOf, lastDays, spendByDay, stackDays, sum, taskOwners } from "@axe-os/client-core/pulse-stats";
import type { StatsHistorySnapshot } from "@axe-os/data-hub";
import { controlHeight } from "@axe-os/tokens";
import { useMemo, useRef, useState, type ComponentRef } from "react";
import { Pressable, ScrollView, StyleSheet, View } from "react-native";
import { useView } from "../hooks";
import { Loading } from "../item/sheet";
import { useTheme } from "../theme";
import { Tabs } from "../ui/parts";
import { T } from "../ui/text";

const metrics = [
  { id: "spend", label: "Spend" },
  { id: "done", label: "Completed" },
  { id: "you", label: "Attention" },
  { id: "runs", label: "Runs" },
] as const;
type Metric = (typeof metrics)[number]["id"];

export function Activity({ d, history, bot, now, inSight }: { d: PulseData; history: StatsHistorySnapshot | null; bot: string; now: number; inSight: boolean }) {
  const [metric, select] = useState<Metric>("spend");
  const today = dayKey(now);
  const midnight = new Date(`${today}T00:00:00`).getTime();
  const since = lastDays(midnight)[0]!.toISOString().replace(/\.\d+Z$/, "Z");
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const cost = useView({ kind: "stats.cost", since, stepDays: 1 }, inSight);
  const attention = useView({ kind: "stats.attention", since, stepDays: 1, heatmapDays: DAYS, ...(tz ? { tz } : {}), ...(bot ? { bot } : {}) }, inSight);
  const owners = useMemo(() => taskOwners(d.done?.tasks ?? [], d.active?.tasks ?? []), [d.done, d.active]);
  const spent = useMemo(() => cost?.data && digestCost(cost.data), [cost]);
  const past = useMemo(() => history?.data && digestHistory(history.data, midnight), [history, midnight]);
  const hourly = useMemo(() => attention?.data && digestAttention(attention.data, bot, midnight), [attention, bot, midnight]);
  const named = d.done?.status === "ready";
  const heat = heatOf(metric === "you" ? "you" : "runs", hourly ?? null, bot && !named ? null : past ?? null, owners, bot, now);
  const spend = spent && stackDays(spendByDay(spent, bot), !!bot);
  const done = past && (!bot || named) ? stackDays(doneByDay(past, named ? owners : null, bot), !!bot || !named) : null;
  const runs = bot ? hourly?.runs?.at(-1) : null;
  const runsToday = bot ? (runs ? sum(runs) : null) : spent?.days.at(-1)?.runs;
  const summary = [
    spend && spend.totals.length ? usd(spend.totals.at(-1)!) : "",
    runsToday == null ? "" : plural(runsToday, "run"),
    done ? `${done.totals.at(-1)} completed` : "",
    hourly?.perDay ? plural(hourly.perDay.at(-1)!, "interaction") : "",
  ].filter(Boolean);
  const stack = metric === "spend" ? spend : metric === "done" ? done : null;
  const days = metric === "spend" ? spent?.days.map((b) => b.day) : metric === "done" ? past?.days : heat.days;
  const values = metric === "spend" || metric === "done" ? stack && stack.totals : heat.perDay;
  const snap = metric === "spend" ? cost : metric === "done" ? history : attention;
  const format = metric === "spend" ? usd : (n: number) => plural(n, metric === "done" ? "task" : heat.unit);
  const split = !bot && stack ? stack.keys.map((k) => `${k.name} ${metric === "spend" ? usd(k.total) : k.total}`).join(" · ") : "";
  return (
    <View style={s.panel}>
      <T weight="600" color="textSecondary" accessibilityRole="header">Last 14 days</T>
      {summary.length > 0 && <T size="sub" color="textSecondary">Today · {summary.join(" · ")}</T>}
      <Tabs tabs={metrics} value={metric} onChange={select} />
      {days && values && values.length > 0 ? (
        <>
          <Days days={days} values={values} format={format} hours={metric === "runs" || metric === "you" ? heat.grid : null} />
          {!!split && <T size="sub" color="textSecondary">{split}</T>}
        </>
      ) : !snap || snap.status === "loading" || snap.status === "idle" ? (
        <Loading bare label="Loading activity…" />
      ) : (
        <T size="sub" color="textSecondary">{metrics.find((m) => m.id === metric)!.label} unavailable</T>
      )}
    </View>
  );
}

function Days({ days, values, format, hours }: { days: Date[]; values: number[]; format: (v: number) => string; hours: number[][] | null }) {
  const theme = useTheme();
  const scroll = useRef<ComponentRef<typeof ScrollView>>(null);
  const [picked, pick] = useState<string>();
  const index = days.findIndex((d) => dayKey(d) === picked);
  const selected = index < 0 ? days.length - 1 : index;
  const peak = Math.max(...values) || 1;
  const label = (i: number) => `${days[i]!.toLocaleDateString(undefined, { month: "short", day: "numeric" })} · ${format(values[i]!)}`;
  const row = hours?.[selected];
  const byHour = row?.map((v, h) => v ? `${String(h).padStart(2, "0")}:00 · ${v}` : "").filter(Boolean);
  return (
    <>
      <T weight="600">{format(sum(values))}</T>
      <ScrollView ref={scroll} horizontal contentContainerStyle={s.days} onContentSizeChange={() => { if (!picked) scroll.current?.scrollToEnd({ animated: false }); }}>
        {days.map((day, i) => (
          <Pressable key={dayKey(day)} testID={`pulse-day-${i}`} style={s.day} accessibilityRole="button" accessibilityLabel={label(i)} accessibilityState={{ selected: i === selected }} onPress={() => pick(dayKey(day))}>
            <View style={[s.bar, { height: Math.max(2, 78 * values[i]! / peak), backgroundColor: i === selected ? theme.accentBlue : theme.textSecondary }]} />
            <T size="sub" maxFontSizeMultiplier={2} weight={i === selected ? "700" : "400"} color={i === selected ? "accentBlue" : "textSecondary"}>{day.getDate()}</T>
          </Pressable>
        ))}
      </ScrollView>
      <T size="sub" accessibilityLiveRegion="polite">{label(selected)}</T>
      {!!byHour?.length && <T size="sub" color="textSecondary">{byHour.join("   ")}</T>}
    </>
  );
}

const s = StyleSheet.create({
  panel: { gap: 8, paddingTop: 14 },
  days: { flexGrow: 1, paddingBottom: 6 },
  day: { minWidth: controlHeight.touch, minHeight: controlHeight.touch, flexGrow: 1, alignItems: "center", justifyContent: "flex-end", gap: 4 },
  bar: { width: 26, borderRadius: 4 },
});
