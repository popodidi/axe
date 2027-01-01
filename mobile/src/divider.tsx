import { controlHeight } from "@axe-os/tokens";
import { useRef } from "react";
import { StyleSheet, View } from "react-native";
import { useCompetingGestures, usePanGesture, useTapGesture, type PanGestureConfig, type TapGestureConfig } from "react-native-gesture-handler";
import { limit } from "./columns";
import { useRTLStatusBar } from "./pane";
import { useTheme } from "./theme";

export type Divider = {
  label: string;
  x: number;
  size: number;
  max: number;
  right?: boolean;
  change: (size: number | null, save: boolean) => void;
};

const half = controlHeight.touch / 2;

// Listen on the parent so a tap on a button near the edge still reaches it.
const useDrag = (config: PanGestureConfig) => usePanGesture(config);
const useReset = (config: TapGestureConfig) => useTapGesture(config);

export function useDivider(d: Divider) {
  const from = useRef<number | null>(null);
  const options = { enabled: !!d.max, disableReanimated: true, hitSlop: { left: half - d.x, width: 2 * half } };
  const pan = useDrag({
    ...options,
    activeOffsetX: [-4, 4],
    failOffsetY: [-8, 8],
    onActivate: () => { from.current = d.size; },
    onUpdate: ({ translationX }) => {
      if (from.current !== null) d.change(limit(from.current + (d.right ? -translationX : translationX), d.max), false);
    },
    onDeactivate: ({ canceled, translationX }) => {
      if (from.current !== null) d.change(canceled ? null : limit(from.current + (d.right ? -translationX : translationX), d.max), !canceled);
      from.current = null;
    },
  });
  const reset = useReset({ ...options, numberOfTaps: 2, onActivate: () => d.change(null, true) });
  return useCompetingGestures(pan, reset);
}

export function Handle({ divider: d, active }: { divider: Divider; active: boolean }) {
  const theme = useTheme();
  const rtlStrip = useRTLStatusBar();
  if (!d.max) return null;
  return (
    <View
      pointerEvents="box-none"
      accessible
      accessibilityRole="adjustable"
      accessibilityLabel={d.label}
      accessibilityValue={{ text: `${Math.round(d.size)} points` }}
      accessibilityActions={[{ name: "increment" }, { name: "decrement" }, { name: "reset", label: "Reset width" }]}
      onAccessibilityAction={({ nativeEvent: { actionName } }) => d.change(actionName === "reset" ? null : limit(d.size + (actionName === "increment" ? 32 : -32), d.max), true)}
      style={[s.strip, rtlStrip ? { end: d.x - half } : { left: d.x - half }]}
    >
      <View pointerEvents="none" style={{ height: "100%", width: StyleSheet.hairlineWidth, backgroundColor: theme.borderColor }} />
      {active && <View pointerEvents="none" style={[s.handle, { backgroundColor: theme.textTertiary }]} />}
    </View>
  );
}

const s = StyleSheet.create({
  strip: { position: "absolute", top: 0, bottom: 0, width: 2 * half, alignItems: "center", justifyContent: "center" },
  handle: { position: "absolute", width: 5, height: 44, borderRadius: 3 },
});
