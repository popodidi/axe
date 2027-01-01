import { useReducedMotion } from "../chat-motion";
import { Stack } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { useEffect, useState } from "react";
import { Alert, Platform, StyleSheet, useWindowDimensions } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { FoldObserver } from "../../modules/fold";
import { page, type Fold } from "../columns";
import { useSession } from "../hooks";
import { badLink, listenForPairing } from "../pairing";
import { Division, Pane } from "../pane";
import { session } from "../session";
import { DETENTS, PINS_DETENTS } from "../sheet-size";
import { useTheme } from "../theme";

// A cold chat link needs the same Back destination as a tap on Home.
export const unstable_settings = { anchor: "index" };

/** A link can open over any screen. Leave a saved server and its drafts alone. */
function WhileConnected() {
  const { ready, server } = useSession();
  useEffect(() => {
    if (!ready || !server) return;
    return listenForPairing((link) => {
      if (!link) return Alert.alert("Pairing link", badLink);
      Alert.alert("Already connected", `To connect to ${link.address.host}, disconnect from ${server.url} first, then open the link again.`);
    });
  }, [ready, server]);
  return null;
}

export default function Layout() {
  const reduced = useReducedMotion();
  const theme = useTheme();
  const [fold, setFold] = useState<Fold>();
  const { width, height } = useWindowDimensions();
  const margins = page(width, height, fold);
  const column = fold && (margins.marginLeft || margins.marginRight) ? { left: margins.marginLeft ?? 0, width: width - (margins.marginLeft ?? margins.marginRight ?? 0) } : undefined;
  useEffect(() => void session.open(), []);
  const sheet = (detents: number[]) =>
    ({
      presentation: "formSheet",
      sheetAllowedDetents: detents,
      sheetInitialDetentIndex: 0,
      sheetGrabberVisible: true,
      sheetCornerRadius: Platform.OS === "android" ? 28 : undefined,
      // iOS gives what is in a sheet no height of its own unless its end is tied to the sheet's.
      contentStyle: { backgroundColor: theme.surface1, ...margins, ...(Platform.OS === "ios" && { bottom: 0 }) },
    }) as const;
  return (
    <GestureHandlerRootView>
      <WhileConnected />
      <StatusBar style="auto" />
      <FoldObserver pointerEvents="none" style={StyleSheet.absoluteFill} onFold={(e) => setFold(e.nativeEvent)} />
      <Division.Provider value={fold}>
        <Pane.Provider value={column}>
          <Stack screenOptions={({ route }) => ({ headerShown: false, contentStyle: { backgroundColor: theme.bg, ...(route.name !== "chat/[id]" && route.name !== "index" && margins) } })}>
            <Stack.Screen name="chat/[id]" options={reduced ? { animation: "fade", animationDuration: 120 } : {}} />
            <Stack.Screen name="search" options={{ animation: "fade" }} />
            <Stack.Screen name="open" options={sheet(DETENTS)} />
            <Stack.Screen name="rename-thread" options={sheet(DETENTS)} />
            <Stack.Screen name="new-bot" options={sheet(PINS_DETENTS)} />
            <Stack.Screen name="bot/[name]" options={sheet(PINS_DETENTS)} />
            <Stack.Screen name="pins" options={sheet(PINS_DETENTS)} />
          </Stack>
        </Pane.Provider>
      </Division.Provider>
    </GestureHandlerRootView>
  );
}
