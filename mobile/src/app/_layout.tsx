import { Stack } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { useEffect } from "react";
import { Platform } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { session } from "../session";
import { BOTS_DETENTS, DETENTS, PINS_DETENTS } from "../sheet-size";
import { useTheme } from "../theme";

export default function Layout() {
  const theme = useTheme();
  useEffect(() => void session.open(), []);
  const sheet = (detents: number[]) =>
    ({
      presentation: "formSheet",
      sheetAllowedDetents: detents,
      sheetInitialDetentIndex: 0,
      sheetGrabberVisible: true,
      sheetCornerRadius: Platform.OS === "android" ? 28 : undefined,
      // iOS gives what is in a sheet no height of its own unless its end is tied to the sheet's.
      contentStyle: { backgroundColor: theme.surface1, ...(Platform.OS === "ios" && { bottom: 0 }) },
    }) as const;
  return (
    <GestureHandlerRootView>
      <StatusBar style="auto" />
      <Stack screenOptions={{ headerShown: false, contentStyle: { backgroundColor: theme.bg } }}>
        <Stack.Screen name="search" options={{ animation: "fade" }} />
        <Stack.Screen name="open" options={sheet(DETENTS)} />
        <Stack.Screen name="new-chat" options={sheet(BOTS_DETENTS)} />
        <Stack.Screen name="new-bot" options={sheet(PINS_DETENTS)} />
        <Stack.Screen name="bot/[name]" options={sheet(PINS_DETENTS)} />
        <Stack.Screen name="pins" options={sheet(PINS_DETENTS)} />
      </Stack>
    </GestureHandlerRootView>
  );
}
