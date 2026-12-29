/** What a sheet's page stands in: its height, its ground and its grabber. */
import { useNavigation } from "expo-router";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Platform, StyleSheet, useWindowDimensions, View } from "react-native";
import { initialWindowMetrics, SafeAreaInsetsContext, useSafeAreaInsets } from "react-native-safe-area-context";
import { useTheme } from "../theme";
import { Grabber } from "./sheet";

/** Android lays a sheet out at its full height, also while half of it is shown. */
function useShownHeight(detents: readonly number[]): number | undefined {
  const { height } = useWindowDimensions();
  const nav = useNavigation();
  const [at, setAt] = useState(0);
  useEffect(() => {
    const on = nav.addListener as unknown as (type: string, cb: (e: { data: { index: number; stable: boolean } }) => void) => () => void;
    return on("sheetDetentChange", ({ data }) => data.stable && setAt(data.index));
  }, [nav]);
  // At its fullest it ends below the status bar.
  const full = height - (initialWindowMetrics?.insets.top ?? 0);
  return Platform.OS === "android" ? Math.min(height * (detents[at] ?? 1), full) : undefined;
}

export function SheetFrame({ detents, children }: { detents: readonly number[]; children: ReactNode }) {
  const theme = useTheme();
  const height = useShownHeight(detents);
  const insets = useSafeAreaInsets();
  // Android draws its navigation buttons over the sheet: what is shown ends above them, at every height.
  const buttons = Platform.OS === "android" ? insets.bottom : 0;
  const inner = useMemo(() => ({ ...insets, bottom: insets.bottom - buttons }), [insets, buttons]);
  return (
    // iOS stretches a list it finds right under the sheet, or by way of first children, over the whole sheet, header and all.
    // A view of its own here (a background alone is none) and an empty first child keep it from ours.
    <View collapsable={false} style={[height ? { height } : s.fill, { backgroundColor: theme.surface1, paddingBottom: buttons }]}>
      {Platform.OS === "ios" && <View collapsable={false} />}
      <Grabber />
      <SafeAreaInsetsContext.Provider value={inner}>
        <View style={s.fill}>{children}</View>
      </SafeAreaInsetsContext.Provider>
    </View>
  );
}

const s = StyleSheet.create({ fill: { flex: 1 } });
