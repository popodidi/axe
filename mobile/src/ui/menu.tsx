/** A menu over the screen: under the header's title, or by the finger that held a message or a thread. */
import { controlHeight, radius, shadows, type Icon } from "@axe-os/tokens";
import { createContext, useContext, useState, type ReactNode } from "react";
import { Modal, Pressable, ScrollView, StyleSheet, useColorScheme, useWindowDimensions, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { page } from "../columns";
import { Division, usePane } from "../pane";
import { GUTTER, useTheme } from "../theme";
import { Glyph, useScale } from "./glyphs";
import { T } from "./text";

/** Closes the menu first: what is picked may open another screen or the keyboard. */
const Pick = createContext<(then: () => void) => void>((then) => then());
export const usePick = () => useContext(Pick);

const EDGE = 8;

/** `lit`: what was held, drawn again where it is while all else is dimmed. With no room below `at` the menu ends at `over`, above it. */
export function Menu({ label, at, side, x, over, lit, onClose, children }: { label: string; at: number; side: "left" | "center" | "right"; x?: number; over?: number; lit?: ReactNode; onClose: () => void; children: ReactNode }) {
  const theme = useTheme();
  const shadow = shadows[useColorScheme() === "light" ? "light" : "dark"].overlay;
  const insets = useSafeAreaInsets();
  const window = useWindowDimensions();
  const pane = usePane();
  const scale = useScale(1.5);
  const [height, setHeight] = useState(0);
  const width = Math.min((side === "center" ? 340 : 250) * scale, pane.width - 2 * GUTTER);
  const margins = page(window.width, window.height, useContext(Division));
  const first = Math.max(insets.top, margins.marginTop ?? 0) + EDGE;
  const bottom = window.height - Math.max(insets.bottom, margins.marginBottom ?? 0) - EDGE;
  const most = bottom - first;
  const last = bottom - height;
  const top = Math.max(first, over !== undefined && at > last && over - height >= first ? over - height : Math.min(at, last));
  const start = pane.left;
  const end = start + pane.width - width;
  const left = x !== undefined ? Math.max(start + EDGE, Math.min(x, end - EDGE)) : side === "left" ? start + GUTTER : side === "right" ? end - GUTTER : (start + end) / 2;
  return (
    <Modal transparent animationType="fade" statusBarTranslucent navigationBarTranslucent onRequestClose={onClose}>
      <Pressable accessibilityRole="button" accessibilityLabel="Close" onPress={onClose} style={[StyleSheet.absoluteFill, !!lit && s.dim]} />
      {lit && (
        <View pointerEvents="none" accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={StyleSheet.absoluteFill}>
          {lit}
        </View>
      )}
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

/** How far its words grow: past this it would cover the row it belongs to. */
const GROW = 1.9;

export function MenuItem({ icon, label, note, danger = false, disabled = false, selected, onPress }: { icon: Icon; label: string; /** A second line. */ note?: string; danger?: boolean; disabled?: boolean; /** One of a choice. */ selected?: boolean; onPress: () => void }) {
  const pick = usePick();
  const color = disabled ? "textTertiary" : danger ? "statusDanger" : undefined;
  return (
    <Pressable accessibilityRole="menuitem" accessibilityLabel={[label, note].filter(Boolean).join(", ")} accessibilityState={{ disabled, selected }} disabled={disabled} onPress={() => pick(onPress)} style={({ pressed }) => [s.item, pressed && s.pressed]}>
      <Glyph icon={icon} color={color ?? "textSecondary"} />
      <View style={s.label}>
        <T maxFontSizeMultiplier={GROW} color={color ?? "textPrimary"}>
          {label}
        </T>
        {!!note && (
          <T size="sub" maxFontSizeMultiplier={GROW} color="textTertiary">
            {note}
          </T>
        )}
      </View>
    </Pressable>
  );
}

const s = StyleSheet.create({
  panel: { position: "absolute", borderRadius: radius.xl, borderWidth: StyleSheet.hairlineWidth, overflow: "hidden" },
  dim: { backgroundColor: "rgba(0, 0, 0, 0.5)" },
  items: { paddingVertical: 8 },
  item: { flexDirection: "row", alignItems: "center", gap: 14, minHeight: controlHeight.touch, paddingHorizontal: GUTTER, paddingVertical: 8 },
  label: { flexShrink: 1 },
  pressed: { opacity: 0.6 },
});
