/** The daily series needs a press for each day, even with a month on a narrow phone. */
import { plural } from "@axe-os/client-core";
import { day, sharePct, usd, type Bucket, type CostRow } from "@axe-os/client-core/cost";
import { controlHeight } from "@axe-os/tokens";
import { useRef, useState, type ComponentRef } from "react";
import { Pressable, ScrollView, StyleSheet, View } from "react-native";
import { useTheme } from "../theme";
import { T } from "../ui/text";

const amount = (b: Bucket) => [day(b.start), usd(b.cost), plural(b.runs, "run")].join(" · ");

export function Daily({ buckets }: { buckets: readonly Bucket[] }) {
  const theme = useTheme();
  const scroll = useRef<ComponentRef<typeof ScrollView>>(null);
  const [picked, pick] = useState<number>();
  const selected = buckets.find((b) => b.start === picked) ?? buckets.at(-1)!;
  const max = Math.max(...buckets.map((b) => b.cost)) || 1;
  return (
    <View style={s.daily}>
      <T weight="600" accessibilityRole="header">Daily spend</T>
      <T size="sub" color="textSecondary" accessibilityLiveRegion="polite">{amount(selected)}</T>
      <ScrollView ref={scroll} horizontal contentContainerStyle={s.days} onContentSizeChange={() => { if (picked === undefined) scroll.current?.scrollToEnd({ animated: false }); }}>
        {buckets.map((b, i) => {
          const on = b === selected;
          return (
            <Pressable
              key={b.start}
              testID={`cost-day-${i}`}
              accessibilityRole="button"
              accessibilityLabel={amount(b)}
              accessibilityState={{ selected: on }}
              onPress={() => pick(b.start)}
              style={({ pressed }) => [s.day, pressed && s.pressed]}
            >
              <View style={[s.bar, { height: Math.max(2, (b.cost / max) * 94), backgroundColor: on ? theme.accentBlue : theme.textSecondary }]} />
              <T size="sub" maxFontSizeMultiplier={2} weight={on ? "700" : "400"} color={on ? "accentBlue" : "textSecondary"}>{new Date(b.start * 1000).getDate()}</T>
              <View style={[s.line, on && { backgroundColor: theme.accentBlue }]} />
            </Pressable>
          );
        })}
      </ScrollView>
    </View>
  );
}

export function Share({ row, total }: { row: CostRow; total: number }) {
  const theme = useTheme();
  const share = total > 0 ? row.cost / total : 0;
  return (
    <View accessible style={s.share}>
      <View style={s.pair}>
        <T style={s.name}>{row.display_name ?? row.key}</T>
        <T weight="600">{usd(row.cost)}</T>
      </View>
      <View style={[s.track, { backgroundColor: theme.surface3 }]}>
        <View style={[s.track, { width: `${Math.min(100, Math.max(0, share * 100))}%`, backgroundColor: theme.accentBlue }]} />
      </View>
      <T size="sub" color="textSecondary">{sharePct(share)} · {plural(row.runs, "run")}</T>
    </View>
  );
}

const s = StyleSheet.create({
  daily: { gap: 5, marginTop: 10 },
  days: { flexGrow: 1, paddingTop: 8 },
  day: { minWidth: controlHeight.touch, minHeight: controlHeight.touch, flexGrow: 1, alignItems: "center", justifyContent: "flex-end", gap: 4 },
  pressed: { opacity: 0.6 },
  bar: { width: 26, borderRadius: 4 },
  line: { height: 3, width: 18, borderRadius: 2 },
  share: { gap: 6, marginBottom: 6 },
  pair: { flexDirection: "row", flexWrap: "wrap", columnGap: 10, justifyContent: "space-between" },
  name: { flexShrink: 1 },
  track: { height: 6, borderRadius: 3 },
});
