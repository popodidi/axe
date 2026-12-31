/** The rows of a bot's page and its lists, and what is picked from a list there. */
import { toneOf, type RuntimeRow } from "@axe-os/client-core/runtime-rows";
import { actionIcons, controlHeight } from "@axe-os/tokens";
import type { ReactNode } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { useTheme, type Theme } from "../theme";
import { chevronIcon, Dot, Glyph, useScale } from "../ui/glyphs";
import { T } from "../ui/text";

const TONES: Record<ReturnType<typeof toneOf>, keyof Theme> = { ok: "accentTeal", failed: "statusDanger", warn: "accentAmber", idle: "textTertiary" };
export const dotOf = (row: RuntimeRow | undefined): keyof Theme => TONES[row ? toneOf(row) : "idle"];

export function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <View style={s.section}>
      <T size="sub" weight="500" color="textSecondary" accessibilityRole="header" style={s.head}>
        {title}
      </T>
      {children}
    </View>
  );
}

/** What it is called and what it is; with `onPress` it opens. Large words stand under each other. */
export function Line({ label, value, dot, last = false, onPress, testID }: { label: string; value: string; dot?: keyof Theme; last?: boolean; onPress?: () => void; testID?: string }) {
  const theme = useTheme();
  const large = useScale() > 1.3;
  return (
    <Pressable
      testID={testID}
      accessible
      accessibilityRole={onPress ? "button" : "text"}
      accessibilityLabel={`${label}: ${value}`}
      disabled={!onPress}
      onPress={onPress}
      style={({ pressed }) => [s.line, !last && { borderBottomWidth: StyleSheet.hairlineWidth, borderColor: theme.borderColor }, pressed && s.pressed]}
    >
      <View style={[s.words, large && s.stacked]}>
        <T color={large ? "textTertiary" : "textSecondary"} size={large ? "sub" : "body"}>
          {label}
        </T>
        <View style={[s.value, !large && s.end]}>
          {dot && <Dot color={dot} />}
          <T numberOfLines={large ? 2 : 1} style={s.shrink}>
            {value}
          </T>
        </View>
      </View>
      {onPress && <Glyph icon={chevronIcon} size={13} />}
    </Pressable>
  );
}

/** One of a list, with a second line; with `onPress` it opens. */
export function Entry({ title, detail, dot, onPress, testID }: { title: string; detail: string; dot?: keyof Theme; onPress?: () => void; testID?: string }) {
  const scale = useScale();
  return (
    <Pressable testID={testID} accessible accessibilityRole={onPress ? "button" : "text"} accessibilityLabel={[title, detail].filter(Boolean).join(", ")} disabled={!onPress} onPress={onPress} style={({ pressed }) => [s.entry, pressed && s.pressed]}>
      {dot && (
        <View style={[s.lead, { width: 16 * scale }]}>
          <Dot color={dot} />
        </View>
      )}
      <View style={s.fill}>
        <T numberOfLines={2}>{title}</T>
        {!!detail && (
          <T size="sub" color="textTertiary" numberOfLines={3}>
            {detail}
          </T>
        )}
      </View>
      {onPress && <Glyph icon={chevronIcon} size={13} />}
    </Pressable>
  );
}

/** One of several, of which one is picked. */
export function Choice({ title, facts, dot, picked, off = false, onPick, testID }: { title: string; facts?: string | null; dot?: keyof Theme; picked: boolean; off?: boolean; onPick: () => void; testID?: string }) {
  const scale = useScale();
  return (
    <Pressable
      testID={testID}
      accessibilityRole="radio"
      accessibilityLabel={[title, facts].filter(Boolean).join(", ")}
      accessibilityState={{ checked: picked, disabled: off }}
      disabled={off}
      onPress={onPick}
      style={({ pressed }) => [s.entry, pressed && s.pressed]}
    >
      <View style={[s.lead, { width: 16 * scale }]}>{dot && <Dot color={off && !picked ? "textTertiary" : dot} />}</View>
      <View style={s.fill}>
        <T color={off && !picked ? "textTertiary" : "textPrimary"}>{title}</T>
        {!!facts && (
          <T size="sub" color="textTertiary">
            {facts}
          </T>
        )}
      </View>
      {picked && <Glyph icon={actionIcons.check} color="textPrimary" size={20} />}
    </Pressable>
  );
}

const s = StyleSheet.create({
  fill: { flex: 1 },
  shrink: { flexShrink: 1 },
  pressed: { opacity: 0.6 },
  section: { paddingTop: 22 },
  head: { paddingBottom: 4 },
  line: { flexDirection: "row", alignItems: "center", gap: 10, minHeight: 56, paddingVertical: 10 },
  words: { flex: 1, flexDirection: "row", alignItems: "center", gap: 16 },
  stacked: { flexDirection: "column", alignItems: "flex-start", gap: 2 },
  value: { flexDirection: "row", alignItems: "center", gap: 10, flexShrink: 1 },
  end: { flex: 1, justifyContent: "flex-end" },
  entry: { flexDirection: "row", alignItems: "center", gap: 10, minHeight: controlHeight.touch, paddingVertical: 8 },
  lead: { alignItems: "flex-start" },
});
