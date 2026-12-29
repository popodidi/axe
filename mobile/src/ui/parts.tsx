import type { ConnState } from "@axe-os/client-core";
import type { ReactNode } from "react";
import { Pressable, StyleSheet, View, type PressableProps } from "react-native";
import { GUTTER, useTheme, type Theme } from "../theme";
import { Glyph } from "./glyphs";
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
      <T weight="600" color={disabled ? "text3" : "actionFg"}>
        {label}
      </T>
    </Pressable>
  );
}

/** A pushed screen's header: back, and the title over its second line. No line under it. */
export function Header({ title, subtitle, onBack }: { title: string; subtitle?: string; onBack: () => void }) {
  const theme = useTheme();
  return (
    <View style={s.header}>
      <Pressable accessibilityRole="button" accessibilityLabel="Back" onPress={onBack} style={({ pressed }) => [s.back, { backgroundColor: theme.surface1 }, pressed && s.pressed]}>
        <Glyph name="back" color="text" size={20} />
      </Pressable>
      <View style={s.titles}>
        <T weight="600" numberOfLines={1} accessibilityRole="header">
          {title}
        </T>
        {!!subtitle && (
          <T size="small" color="text3" numberOfLines={1}>
            {subtitle}
          </T>
        )}
      </View>
      <View style={s.balance} />
    </View>
  );
}

const STATE: Record<ConnState["status"], { dot: keyof Theme; label: string }> = {
  connected: { dot: "teal", label: "Connected" },
  connecting: { dot: "text3", label: "Connecting…" },
  reconnecting: { dot: "amber", label: "Reconnecting…" },
  offline: { dot: "amber", label: "Can't reach the server" },
  unauthorized: { dot: "danger", label: "Signed out" },
  client_too_old: { dot: "amber", label: "Update the app" },
  server_too_old: { dot: "amber", label: "Server too old" },
  use_stable: { dot: "amber", label: "Server too old" },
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
      <Glyph name="warning" color="amber" size={20} />
      <View style={s.fill}>
        <T size="body" weight="600">
          {title}
        </T>
        {!!more && (
          <T size="sub" color="text2">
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
        <T color="text2" style={s.center}>
          {detail}
        </T>
      )}
      {children && <View style={s.noticeAction}>{children}</View>}
    </View>
  );
}

const s = StyleSheet.create({
  action: { minHeight: 54, borderRadius: 16, alignItems: "center", justifyContent: "center", paddingHorizontal: 20, paddingVertical: 12 },
  pressed: { opacity: 0.6 },
  header: { flexDirection: "row", alignItems: "center", gap: 10, paddingHorizontal: 16, paddingVertical: 8 },
  back: { width: 44, height: 44, borderRadius: 22, alignItems: "center", justifyContent: "center" },
  balance: { width: 44 },
  titles: { flex: 1, alignItems: "center" },
  note: { flexDirection: "row", alignItems: "center", gap: 12, paddingHorizontal: GUTTER, paddingVertical: 8 },
  fill: { flex: 1 },
  retry: { minHeight: 44, minWidth: 44, justifyContent: "center", alignItems: "flex-end" },
  notice: { flex: 1, alignItems: "center", justifyContent: "center", gap: 10, padding: 32 },
  noticeAction: { alignSelf: "stretch", marginTop: 14 },
  center: { textAlign: "center" },
});
