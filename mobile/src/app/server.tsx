import { nextTryText, syncAgo, syncClockTime, syncStatusText } from "@axe-os/client-core";
import { controlHeight, radius } from "@axe-os/tokens";
import { router } from "expo-router";
import { Alert, Pressable, ScrollView, StyleSheet, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useNow, useSession } from "../hooks";
import { session } from "../session";
import { GUTTER, useTheme } from "../theme";
import { Dot, Glyph, warningIcon } from "../ui/glyphs";
import { connLabel, Header } from "../ui/parts";
import { T } from "../ui/text";

function Fact({ name, value }: { name: string; value: string }) {
  return (
    <View style={s.fact} accessible>
      <T color="textTertiary">{name}</T>
      <T style={s.value} selectable>
        {value}
      </T>
    </View>
  );
}

export default function ServerScreen() {
  const { conn, server, sync } = useSession();
  const theme = useTheme();
  const now = useNow(sync.phase === "offline" ? (sync.nextTryAt ? 1_000 : 30_000) : null);
  const { dot, label } = connLabel(conn);
  const title =
    sync.phase === "offline"
      ? "Offline"
      : sync.phase === "updating"
        ? "Updating…"
        : sync.phase === "blocked"
          ? syncStatusText(sync, now)
          : label;
  const nextTry = sync.phase === "offline" ? nextTryText(sync.nextTryAt, now) : null;
  const sub =
    sync.phase === "offline"
      ? [sync.updatedAt ? "What you see may be out of date." : "Can't reach the server.", nextTry].filter(Boolean).join(" ")
      : sync.phase === "blocked" && conn.detail
        ? conn.detail
        : null;

  const leave = () =>
    Alert.alert(`Disconnect from ${conn.host}?`, "The address, its key and what you have not sent are removed from this phone.", [
      { text: "Cancel", style: "cancel" },
      { text: "Disconnect", style: "destructive", onPress: () => void session.disconnect().then(() => router.dismissTo("/")) },
    ]);

  return (
    <SafeAreaView style={s.fill}>
      <Header title="Server" onBack={() => router.back()} hideSync />
      <ScrollView contentContainerStyle={s.body}>
        <View style={s.statusBlock}>
          <View style={s.statusTitle}>
            {sync.phase === "offline" || sync.phase === "updating" ? (
              <View style={[s.ring, { borderColor: sync.phase === "offline" ? theme.accentAmber : theme.textTertiary }]} />
            ) : (
              <Dot color={dot} />
            )}
            <T size="head" weight="600">
              {title}
            </T>
          </View>
          {!!sub && (
            <T size="sub" color="textTertiary" style={s.sub}>
              {sub}
            </T>
          )}
          {(sync.phase === "offline" || sync.phase === "blocked") && (
            <Pressable
              testID="try-now"
              accessibilityRole="button"
              onPress={session.retry}
              style={({ pressed }) => [s.tryNow, { backgroundColor: theme.surface3 }, pressed && s.pressed]}
            >
              <T weight="600">Try now</T>
            </Pressable>
          )}
        </View>

        {sync.updatedAt !== null && (
          <Fact name="Last updated" value={`${syncClockTime(sync.updatedAt)} · ${syncAgo(sync.updatedAt, now)}`} />
        )}
        {sync.waiting > 0 && (
          <Fact name="Waiting to send" value={sync.waiting === 1 ? "1 message" : `${sync.waiting} messages`} />
        )}
        <Fact name="Address" value={server?.url ?? ""} />
        {!!conn.serverVersion && <Fact name="Axe version" value={conn.serverVersion} />}
        {server?.url.startsWith("http:") && (
          <View style={s.state}>
            <Glyph icon={warningIcon} color="statusWarning" />
            <T color="statusWarning" style={s.fill}>
              This connection is not encrypted
            </T>
          </View>
        )}
        <Pressable accessibilityRole="button" onPress={leave} style={({ pressed }) => [s.leave, pressed && s.pressed]}>
          <T weight="500" color="statusDanger">
            Disconnect
          </T>
        </Pressable>
      </ScrollView>
    </SafeAreaView>
  );
}

const s = StyleSheet.create({
  fill: { flex: 1 },
  body: { paddingHorizontal: GUTTER, paddingTop: 12, paddingBottom: 32 },
  statusBlock: { marginBottom: 16 },
  statusTitle: { flexDirection: "row", alignItems: "center", gap: 10, paddingVertical: 4 },
  ring: { width: 10, height: 10, borderRadius: 5, borderWidth: 1.75 },
  sub: { marginTop: 4 },
  tryNow: { alignSelf: "flex-start", marginTop: 12, paddingHorizontal: 18, paddingVertical: 10, minHeight: controlHeight.touch, borderRadius: radius.pill, justifyContent: "center" },
  state: { flexDirection: "row", alignItems: "center", gap: 10, paddingVertical: 8, minHeight: controlHeight.touch },
  fact: { flexDirection: "row", flexWrap: "wrap", justifyContent: "space-between", alignItems: "center", columnGap: 16, paddingVertical: 8, minHeight: controlHeight.touch },
  value: { flexShrink: 1 },
  leave: { minHeight: controlHeight.touch, justifyContent: "center", marginTop: 12 },
  pressed: { opacity: 0.6 },
});
