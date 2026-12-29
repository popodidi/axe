import { actionIcons, controlHeight, headerIcons, radius, type Icon } from "@axe-os/tokens";
import type { ConnState } from "@axe-os/client-core";
import { useId, type ReactNode } from "react";
import { Pressable, StyleSheet, View, type PressableProps } from "react-native";
import Svg, { Defs, LinearGradient, Rect, Stop } from "react-native-svg";
import { GUTTER, useTheme, type Theme } from "../theme";
import { Glyph, warningIcon } from "./glyphs";
import { T } from "./text";

/** The screen's one filled button. */
export function Action({ label, disabled, ...rest }: { label: string } & Omit<PressableProps, "children" | "style">) {
  const theme = useTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled: !!disabled }}
      disabled={disabled}
      {...rest}
      style={({ pressed }) => [s.action, { backgroundColor: disabled ? theme.surface3 : theme.actionBg }, pressed && s.pressed]}
    >
      <T weight="600" color={disabled ? "textTertiary" : "actionFg"}>
        {label}
      </T>
    </Pressable>
  );
}

/** A second button: its words on a soft ground. */
export function Soft({ label, icon, danger = false, disabled, ...rest }: { label: string; icon?: Icon; danger?: boolean } & Omit<PressableProps, "children" | "style">) {
  const theme = useTheme();
  const color = disabled ? "textTertiary" : danger ? "statusDanger" : "textPrimary";
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled: !!disabled }}
      disabled={disabled}
      {...rest}
      style={({ pressed }) => [s.action, s.soft, { backgroundColor: theme.surface3 }, pressed && s.pressed]}
    >
      {icon && <Glyph icon={icon} color={color} />}
      <T weight="600" color={color} style={s.center}>
        {label}
      </T>
    </Pressable>
  );
}

/** Words side by side, one of them picked; they wrap when the text is large. */
export function Tabs<Id extends string>({ tabs, value, onChange }: { tabs: readonly { id: Id; label: string }[]; value: Id; onChange: (id: Id) => void }) {
  return (
    <View style={s.tabs} accessibilityRole="tablist">
      {tabs.map((t) => (
        <Pressable key={t.id} accessibilityRole="tab" accessibilityState={{ selected: t.id === value }} onPress={() => onChange(t.id)} style={({ pressed }) => [s.tab, pressed && s.pressed]}>
          <T weight={t.id === value ? "600" : "400"} color={t.id === value ? "textPrimary" : "textTertiary"}>
            {t.label}
          </T>
        </Pressable>
      ))}
    </View>
  );
}

/** A pushed screen's header: back, and the title over its second line. No line under it. */
export function Header({ title, subtitle, onBack, onTitle, titleHint }: { title: string; subtitle?: string; onBack: () => void; /** Opens the title's menu. */ onTitle?: () => void; titleHint?: string }) {
  const theme = useTheme();
  return (
    <View style={s.header}>
      <Pressable accessibilityRole="button" accessibilityLabel="Back" onPress={onBack} style={({ pressed }) => [s.back, { backgroundColor: theme.surface1 }, pressed && s.pressed]}>
        <Glyph icon={headerIcons.back} color="textPrimary" size={20} />
      </Pressable>
      <Pressable accessible={!!onTitle} accessibilityRole="button" accessibilityLabel={[title, subtitle].filter(Boolean).join(", ")} accessibilityHint={titleHint} disabled={!onTitle} onPress={onTitle} style={({ pressed }) => [s.titles, pressed && s.pressed]}>
        <View style={s.titleLine}>
          <T weight="600" numberOfLines={1} accessibilityRole="header" style={s.shrink}>
            {title}
          </T>
          {onTitle && <Glyph icon={actionIcons.chevronDown} size={15} />}
        </View>
        {!!subtitle && (
          <T size="small" color="textTertiary" numberOfLines={1}>
            {subtitle}
          </T>
        )}
      </Pressable>
      <View style={s.balance} />
    </View>
  );
}

/** What scrolls fades out at the list's edge instead of being cut: lies over its top, or its bottom. */
export function Fade({ bottom = false }: { bottom?: boolean }) {
  const { bg } = useTheme();
  const id = useId();
  return (
    <View pointerEvents="none" style={[s.fade, bottom ? s.fadeBottom : s.fadeTop]}>
      <Svg width="100%" height="100%">
        <Defs>
          <LinearGradient id={id} x1="0" y1="0" x2="0" y2="1">
            <Stop offset="0" stopColor={bg} stopOpacity={1} />
            <Stop offset="1" stopColor={bg} stopOpacity={0} />
          </LinearGradient>
        </Defs>
        <Rect width="100%" height="100%" fill={`url(#${id})`} />
      </Svg>
    </View>
  );
}

const STATE: Record<ConnState["status"], { dot: keyof Theme; label: string }> = {
  connected: { dot: "accentTeal", label: "Connected" },
  connecting: { dot: "textTertiary", label: "Connecting…" },
  reconnecting: { dot: "accentAmber", label: "Reconnecting…" },
  offline: { dot: "accentAmber", label: "Can't reach the server" },
  unauthorized: { dot: "statusDanger", label: "Signed out" },
  client_too_old: { dot: "accentAmber", label: "Update the app" },
  server_too_old: { dot: "accentAmber", label: "Server too old" },
  use_stable: { dot: "accentAmber", label: "Server too old" },
};
export const connLabel = (c: ConnState) => STATE[c.status];

/** What stops the app from being live, above what it still shows; nothing when connected. */
export function ConnNote({ conn, onRetry }: { conn: ConnState; onRetry: () => void }) {
  const { status, host, detail } = conn;
  if (status !== "offline" && status !== "client_too_old" && status !== "server_too_old" && status !== "use_stable") return null;
  const title = status === "offline" ? `Can't reach ${host}` : connLabel(conn).label;
  const more = detail && detail !== title ? detail : status === "offline" ? "What you see may be out of date." : "";
  return (
    <View style={s.note} accessibilityRole="alert">
      <Glyph icon={warningIcon} color="accentAmber" size={20} />
      <View style={s.fill}>
        <T size="body" weight="600">
          {title}
        </T>
        {!!more && (
          <T size="sub" color="textSecondary">
            {more}
          </T>
        )}
      </View>
      <Pressable accessibilityRole="button" onPress={onRetry} style={({ pressed }) => [s.retry, pressed && s.pressed]}>
        <T size="body" weight="600">
          Retry
        </T>
      </Pressable>
    </View>
  );
}

/** One centred message and what to do about it. */
export function Notice({ title, detail, children }: { title: string; detail?: string; children?: ReactNode }) {
  return (
    <View style={s.notice}>
      <T size="head" weight="600" style={s.center}>
        {title}
      </T>
      {!!detail && (
        <T color="textSecondary" style={s.center}>
          {detail}
        </T>
      )}
      {children && <View style={s.noticeAction}>{children}</View>}
    </View>
  );
}

const s = StyleSheet.create({
  action: { minHeight: 54, borderRadius: radius.lg, alignItems: "center", justifyContent: "center", paddingHorizontal: 20, paddingVertical: 12 },
  soft: { flexDirection: "row", gap: 12 },
  tabs: { flexDirection: "row", flexWrap: "wrap", columnGap: 22 },
  tab: { minHeight: controlHeight.touch, justifyContent: "center" },
  pressed: { opacity: 0.6 },
  header: { flexDirection: "row", alignItems: "center", gap: 10, paddingHorizontal: 16, paddingVertical: 8 },
  back: { width: controlHeight.touch, height: controlHeight.touch, borderRadius: 22, alignItems: "center", justifyContent: "center" },
  balance: { width: controlHeight.touch },
  titles: { flex: 1, alignItems: "center", justifyContent: "center", minHeight: controlHeight.touch },
  titleLine: { flexDirection: "row", alignItems: "center", gap: 5, maxWidth: "100%" },
  shrink: { flexShrink: 1 },
  fade: { position: "absolute", left: 0, right: 0, height: 20 },
  fadeTop: { top: 0 },
  fadeBottom: { bottom: 0, transform: [{ scaleY: -1 }] },
  note: { flexDirection: "row", alignItems: "center", gap: 12, paddingHorizontal: GUTTER, paddingVertical: 8 },
  fill: { flex: 1 },
  retry: { minHeight: controlHeight.touch, minWidth: controlHeight.touch, justifyContent: "center", alignItems: "flex-end" },
  notice: { flex: 1, alignItems: "center", justifyContent: "center", gap: 10, padding: 32 },
  noticeAction: { alignSelf: "stretch", marginTop: 14 },
  center: { textAlign: "center" },
});
