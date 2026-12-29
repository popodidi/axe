/** A menu over the screen: under the header's title, or by the finger that held a message or a thread. */
import { controlHeight, radius, shadows, type Icon } from "@axe-os/tokens";
import { createContext, useContext, useState, type ReactNode } from "react";
import { Modal, Pressable, ScrollView, StyleSheet, useColorScheme, useWindowDimensions, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { GUTTER, useTheme } from "../theme";
import { Glyph, useScale } from "./glyphs";
import { T } from "./text";

/** Closes the menu first: what is picked may open another screen or the keyboard. */
const Pick = createContext<(then: () => void) => void>((then) => then());
export const usePick = () => useContext(Pick);

const EDGE = 8;

export function Menu({ label, at, side, onClose, children }: { label: string; at: number; side: "left" | "center" | "right"; onClose: () => void; children: ReactNode }) {
  const theme = useTheme();
  const shadow = shadows[useColorScheme() === "light" ? "light" : "dark"].overlay;
  const insets = useSafeAreaInsets();
  const window = useWindowDimensions();
  const scale = useScale(1.5);
  const [height, setHeight] = useState(0);
  const width = Math.min((side === "center" ? 340 : 250) * scale, window.width - 2 * GUTTER);
  const most = window.height - insets.top - insets.bottom - 2 * EDGE;
  const top = Math.max(insets.top + EDGE, Math.min(at, window.height - insets.bottom - EDGE - height));
  const left = side === "left" ? GUTTER : side === "right" ? window.width - GUTTER - width : (window.width - width) / 2;
  return (
    <Modal transparent animationType="fade" statusBarTranslucent navigationBarTranslucent onRequestClose={onClose}>
      <Pressable accessibilityRole="button" accessibilityLabel="Close" onPress={onClose} style={[StyleSheet.absoluteFill, { backgroundColor: theme.backdrop }]} />
      <View
        accessibilityRole="menu"
        accessibilityLabel={label}
        accessibilityViewIsModal
        onLayout={(e) => setHeight(e.nativeEvent.layout.height)}
        style={[
          s.panel,
          { top, left, width, maxHeight: most, opacity: height ? 1 : 0, backgroundColor: theme.surfaceOverlay, borderColor: theme.borderColor },
          { boxShadow: `${shadow.x}px ${shadow.y}px ${shadow.blur}px ${shadow.color}` },
        ]}
      >
        <Pick.Provider
          value={(then) => {
            onClose();
            then();
          }}
        >
          <ScrollView bounces={false} contentContainerStyle={s.items}>
            {children}
          </ScrollView>
        </Pick.Provider>
      </View>
    </Modal>
  );
}

export function MenuItem({ icon, label, danger = false, onPress }: { icon: Icon; label: string; danger?: boolean; onPress: () => void }) {
  const pick = usePick();
  return (
    <Pressable accessibilityRole="menuitem" accessibilityLabel={label} onPress={() => pick(onPress)} style={({ pressed }) => [s.item, pressed && s.pressed]}>
      <Glyph icon={icon} color={danger ? "statusDanger" : "textSecondary"} />
      <T color={danger ? "statusDanger" : "textPrimary"} style={s.label}>
        {label}
      </T>
    </Pressable>
  );
}

const s = StyleSheet.create({
  panel: { position: "absolute", borderRadius: radius.xl, borderWidth: StyleSheet.hairlineWidth, overflow: "hidden" },
  items: { paddingVertical: 8 },
  item: { flexDirection: "row", alignItems: "center", gap: 14, minHeight: controlHeight.touch, paddingHorizontal: GUTTER, paddingVertical: 8 },
  label: { flexShrink: 1 },
  pressed: { opacity: 0.6 },
});
