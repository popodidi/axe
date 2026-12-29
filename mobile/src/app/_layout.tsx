import { Stack } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { useEffect } from "react";
import { session } from "../session";
import { useTheme } from "../theme";

export default function Layout() {
  const theme = useTheme();
  useEffect(() => void session.open(), []);
  return (
    <>
      <StatusBar style="auto" />
      <Stack screenOptions={{ headerShown: false, contentStyle: { backgroundColor: theme.bg } }} />
    </>
  );
}
