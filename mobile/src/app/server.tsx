import { controlHeight } from "@axe-os/tokens";
import { router } from "expo-router";
import { Alert, Pressable, StyleSheet, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useSession } from "../hooks";
import { session } from "../session";
import { GUTTER } from "../theme";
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
  const { conn, server } = useSession();
  const { dot, label } = connLabel(conn);
  const leave = () =>
    Alert.alert(`Disconnect from ${conn.host}?`, "The address, its key and what you have not sent are removed from this phone.", [
      { text: "Cancel", style: "cancel" },
      { text: "Disconnect", style: "destructive", onPress: () => void session.disconnect().then(() => router.dismissTo("/")) },
    ]);
  return (
    <SafeAreaView style={s.fill}>
      <Header title="Server" onBack={() => router.back()} />
      <View style={s.body}>
        <View style={s.state}>
          <Dot color={dot} />
          <T>{label}</T>
        </View>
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
      </View>
    </SafeAreaView>
  );
}

const s = StyleSheet.create({
  fill: { flex: 1 },
  body: { paddingHorizontal: GUTTER, paddingTop: 12 },
  state: { flexDirection: "row", alignItems: "center", gap: 10, paddingVertical: 8, minHeight: controlHeight.touch },
  fact: { flexDirection: "row", flexWrap: "wrap", justifyContent: "space-between", alignItems: "center", columnGap: 16, paddingVertical: 8, minHeight: controlHeight.touch },
  value: { flexShrink: 1 },
  leave: { minHeight: controlHeight.touch, justifyContent: "center", marginTop: 12 },
  pressed: { opacity: 0.6 },
});
