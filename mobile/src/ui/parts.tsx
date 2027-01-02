import { actionIcons, controlHeight, headerIcons, radius, type Icon } from "@axe-os/tokens";
import { syncStatusText, type ConnState } from "@axe-os/client-core";
import { router } from "expo-router";
import { useId, type ReactNode } from "react";
import { Pressable, StyleSheet, useWindowDimensions, View, type PressableProps } from "react-native";
import Svg, { Defs, LinearGradient, Rect, Stop } from "react-native-svg";
import { useNow, useSession } from "../hooks";
import { useWindowControls } from "../pane";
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

/** A round button with an icon alone. */
export function Round({ icon, label, onPress, expanded, testID }: { icon: Icon; label: string; onPress: () => void; expanded?: boolean; testID?: string }) {
  const theme = useTheme();
  return (
    <Pressable testID={testID} accessibilityRole="button" accessibilityState={expanded === undefined ? undefined : { expanded }} accessibilityLabel={label} onPress={onPress} style={({ pressed }) => [s.round, { backgroundColor: theme.surface1 }, pressed && s.pressed]}>
      <Glyph icon={icon} color="textPrimary" size={20} />
    </Pressable>
  );
}

/** Quiet one-line sync status under the title (Variant A): nothing when live, tappable to open Server details. */
export function SyncLine({ align = "center" }: { align?: "left" | "center" }) {
  const { sync } = useSession();
  const theme = useTheme();
  const now = useNow(sync.phase === "offline" ? 30_000 : null);
  if (sync.phase !== "updating" && sync.phase !== "offline") return null;
  const text = syncStatusText(sync, now);
  const ringColor = sync.phase === "offline" ? theme.accentAmber : theme.textTertiary;
  return (
    <Pressable
      testID="sync-line"
      accessibilityRole="button"
      accessibilityLabel={text}
      accessibilityHint="Shows server connection details"
      hitSlop={{ top: 6, bottom: 8, left: 10, right: 10 }}
      onPress={() => router.push("/server")}
      style={({ pressed }) => [s.syncLine, align === "left" && s.syncLeft, pressed && s.pressed]}
    >
      <View style={[s.ring, { borderColor: ringColor }]} accessible={false} />
      <T size="small" color="textTertiary" numberOfLines={1} maxFontSizeMultiplier={1.4} style={s.shrink}>
        {text}
      </T>
    </Pressable>
  );
}

/** A pushed screen's header, as high at every text size, as the system's own is: back, the title over its second line, and Search where it is offered. No line under it. */
export function Header({ title, subtitle, onBack, onTitle, titleHint, onSearch, hideSync = false }: { title: string; subtitle?: string; onBack?: () => void; /** Opens the title's menu. */ onTitle?: () => void; titleHint?: string; onSearch?: () => void; hideSync?: boolean }) {
  const floating = useWindowControls();
  const { sync } = useSession();
  const showSync = !hideSync && (sync.phase === "updating" || sync.phase === "offline");
  return (
    <View style={[s.header, floating && { paddingLeft: 24 + controlHeight.touch }]}>
      {onBack ? <Round icon={headerIcons.back} label="Back" testID="back" onPress={onBack} /> : <View style={s.balance} />}
      <View style={s.titles}>
        <Pressable accessible={!!onTitle} accessibilityRole="button" accessibilityLabel={[title, subtitle].filter(Boolean).join(", ")} accessibilityHint={titleHint} disabled={!onTitle} onPress={onTitle} style={({ pressed }) => [s.titlePress, pressed && s.pressed]}>
          <View style={s.titleLine}>
            <T weight="600" numberOfLines={1} allowFontScaling={false} accessibilityRole="header" style={s.shrink}>
              {title}
            </T>
            {onTitle && <Glyph icon={actionIcons.chevronDown} size={15} />}
          </View>
          {!showSync && !!subtitle && (
            <T size="small" color="textTertiary" numberOfLines={1} allowFontScaling={false}>
              {subtitle}
            </T>
          )}
        </Pressable>
        {showSync && <SyncLine align="center" />}
      </View>
      {onSearch ? <Round icon={actionIcons.search} label="Search" onPress={onSearch} /> : <View style={s.balance} />}
    </View>
  );
}

/** What scrolls fades out at the list's edge instead of being cut: lies over its top, or its bottom. `solid`: the part of it at the edge that hides all. */
export function Fade({ bottom = false, size = 20, solid = 0 }: { bottom?: boolean; size?: number; solid?: number }) {
  const { bg } = useTheme();
  const id = useId();
  return (
    <View pointerEvents="none" style={[s.fade, { height: size }, bottom ? s.fadeBottom : s.fadeTop]}>
      <Svg width="100%" height="100%">
        <Defs>
          <LinearGradient id={id} x1="0" y1="0" x2="0" y2="1">
            <Stop offset={solid / size} stopColor={bg} stopOpacity={1} />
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

/** The line stands above what the reader came for, so it grows less than that does. */
const NOTE = 1.6;

/** What stops the app from being live and needs the user (update needed); offline uses the quiet line under the title instead. */
export function ConnNote({ conn, onRetry }: { conn: ConnState; onRetry: () => void }) {
  const { status, detail } = conn;
  const large = useWindowDimensions().fontScale > 1.3;
  if (status !== "client_too_old" && status !== "server_too_old" && status !== "use_stable") return null;
  const title = connLabel(conn).label;
  const more = detail && detail !== title ? detail : "";
  const retry = (
    <Pressable accessibilityRole="button" onPress={onRetry} style={({ pressed }) => [s.retry, large && s.retryBelow, pressed && s.pressed]}>
      <T size="body" weight="600" maxFontSizeMultiplier={NOTE}>
        Retry
      </T>
    </Pressable>
  );
  return (
    <View style={[s.note, large && s.noteLarge]} accessibilityRole="alert">
      <Glyph icon={warningIcon} color="accentAmber" size={20} />
      <View style={s.fill}>
        <T size="body" weight="600" maxFontSizeMultiplier={NOTE}>
          {title}
        </T>
        {!!more && (
          <T size="sub" color="textSecondary" maxFontSizeMultiplier={NOTE}>
            {more}
          </T>
        )}
        {/* Beside large words it would leave them no room. */}
        {large && retry}
      </View>
      {!large && retry}
    </View>
  );
}

/** One centred message and what to do about it. */
export function Notice({ title, detail, children }: { title: string; detail?: string; children?: ReactNode }) {
  return (
    <View style={s.notice}>
      <T size="head" weight="600" maxFontSizeMultiplier={detail ? undefined : 1.6} style={s.center}>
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
  tab: { minWidth: controlHeight.touch, minHeight: controlHeight.touch, justifyContent: "center" },
  pressed: { opacity: 0.6 },
  header: { flexDirection: "row", alignItems: "center", gap: 10, paddingHorizontal: 16, paddingVertical: 8 },
  round: { width: controlHeight.touch, height: controlHeight.touch, borderRadius: 22, alignItems: "center", justifyContent: "center" },
  balance: { width: controlHeight.touch },
  titles: { flex: 1, alignItems: "center", justifyContent: "center", minHeight: controlHeight.touch },
  titlePress: { alignItems: "center", justifyContent: "center", maxWidth: "100%" },
  titleLine: { flexDirection: "row", alignItems: "center", gap: 5, maxWidth: "100%" },
  syncLine: { flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 6, marginTop: 2, maxWidth: "100%" },
  syncLeft: { justifyContent: "flex-start" },
  ring: { width: 8, height: 8, borderRadius: 4, borderWidth: 1.5 },
  shrink: { flexShrink: 1 },
  fade: { position: "absolute", left: 0, right: 0 },
  fadeTop: { top: 0 },
  fadeBottom: { bottom: 0, transform: [{ scaleY: -1 }] },
  note: { flexDirection: "row", alignItems: "center", gap: 12, paddingHorizontal: GUTTER, paddingVertical: 8 },
  fill: { flex: 1 },
  noteLarge: { alignItems: "flex-start" },
  retryBelow: { alignItems: "flex-start" },
  retry: { minHeight: controlHeight.touch, minWidth: controlHeight.touch, justifyContent: "center", alignItems: "flex-end" },
  notice: { flex: 1, alignItems: "center", justifyContent: "center", gap: 10, padding: 32 },
  noticeAction: { alignSelf: "stretch", marginTop: 14 },
  center: { textAlign: "center" },
});
