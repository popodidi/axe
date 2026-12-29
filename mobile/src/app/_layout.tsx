import { Stack } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { useEffect } from "react";
import { Platform } from "react-native";
import { session } from "../session";
import { DETENTS } from "../sheet-size";
import { useTheme } from "../theme";

export default function Layout() {
  const theme = useTheme();
  useEffect(() => void session.open(), []);
  return (
    <>
      <StatusBar style="auto" />
      <Stack screenOptions={{ headerShown: false, contentStyle: { backgroundColor: theme.bg } }}>
        <Stack.Screen name="search" options={{ animation: "fade" }} />
        <Stack.Screen
          name="open"
          options={{
            presentation: "formSheet",
            sheetAllowedDetents: DETENTS,
            sheetInitialDetentIndex: 0,
            sheetGrabberVisible: true,
            sheetCornerRadius: Platform.OS === "android" ? 28 : undefined,
            // iOS gives what is in a sheet no height of its own unless its end is tied to the sheet's.
            contentStyle: { backgroundColor: theme.surface1, ...(Platform.OS === "ios" && { bottom: 0 }) },
          }}
        />
      </Stack>
    </>
  );
}
