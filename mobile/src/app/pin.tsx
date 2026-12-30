/** An opened pin over the whole screen, with the others in a bar at the bottom. Each keeps its place while another is looked at. */
import { router, useIsFocused, useLocalSearchParams } from "expo-router";
import { useMemo, useRef, useState, type ComponentRef } from "react";
import { Platform, Pressable, ScrollView, StyleSheet, useColorScheme, useWindowDimensions, View } from "react-native";
import { SafeAreaInsetsContext, useSafeAreaInsets } from "react-native-safe-area-context";
import { controlHeight, shadows } from "@axe-os/tokens";
import { back } from "../back";
import { builtIn, usePinNames, usePins, useSignedIn } from "../hooks";
import { Layer } from "../item/view";
import { itemOf } from "../links";
import { targetOf } from "../pins";
import { useTheme } from "../theme";
import { EDGE } from "../tiles/layout";
import { Mark, useScale } from "../ui/glyphs";
import { Fade } from "../ui/parts";
import { T } from "../ui/text";

const BAR = 54;
/** Widgets of bots that stay open behind the one looked at: each is a web view of its own. */
const LIVE = 3;

export default function PinScreen() {
  const { item = "" } = useLocalSearchParams<{ item: string }>();
  const theme = useTheme();
  const shadow = shadows[useColorScheme() === "light" ? "light" : "dark"].overlay;
  const signedIn = useSignedIn(() => router.replace("/"));
  const focused = useIsFocused();
  const insets = useSafeAreaInsets();
  const scale = useScale(1.6);
  const [seen, setSeen] = useState([item]);
  const [now, setNow] = useState(item);
  const { pins } = usePins(focused);
  const nameOf = usePinNames(pins, focused);
  const list = useRef<ComponentRef<typeof ScrollView>>(null);
  const places = useRef<Record<string, number>>({});
  // In the next frame: Android scrolls only as far as the row it has laid out.
  const reveal = (to: string, animated: boolean) => requestAnimationFrame(() => list.current?.scrollTo({ x: Math.max(0, (places.current[to] ?? 0) - 60), animated }));

  const { width, height } = useWindowDimensions();
  const made = (x: string) => itemOf(targetOf(x))?.kind === "store";
  // One pin has no others to go to. A bot's widget has the whole of a phone that is turned.
  const bar = (pins?.length ?? 0) > 1 && !(width > height && made(now));
  const below = Math.max(insets.bottom, 12);
  const inner = useMemo(() => ({ top: 0, left: 0, right: 0, bottom: bar ? BAR * scale + below + 16 : insets.bottom }), [bar, below, insets.bottom, scale]);
  const show = (to: string) => {
    setSeen((s) => {
      // The one looked at last goes to the end.
      const next = [...s.filter((x) => x !== to), to];
      const old = next.filter(made).slice(0, -LIVE);
      return next.filter((x) => !old.includes(x));
    });
    setNow(to);
  };

  if (!signedIn) return null;
  return (
    <View style={[s.fill, { backgroundColor: theme.bg, paddingTop: insets.top, paddingLeft: insets.left, paddingRight: insets.right }]}>
      <SafeAreaInsetsContext.Provider value={inner}>
        <View style={s.fill}>
          {/* In one order: a web view that is moved among the others starts again. */}
          {[...seen].sort().map((x) => (
            <Layer key={x} target={targetOf(x)} top={x === now} covered={!focused} close={back} full />
          ))}
        </View>
      </SafeAreaInsetsContext.Provider>
      {bar && (
        <View pointerEvents="box-none" style={s.foot}>
          <Fade bottom size={BAR * scale + below + 24} />
          <View
            style={[
              s.bar,
              { marginBottom: below, borderRadius: (BAR * scale) / 2, backgroundColor: Platform.OS === "android" ? theme.surface3 : theme.surface1, borderColor: theme.borderColor, boxShadow: `${shadow.x}px ${shadow.y}px ${shadow.blur}px ${shadow.color}` },
            ]}
          >
            <ScrollView ref={list} testID="pin-bar" horizontal showsHorizontalScrollIndicator={false} accessibilityRole="tablist" style={{ borderRadius: (BAR * scale) / 2 }} contentContainerStyle={s.tabs} /* Either is known first. */ onContentSizeChange={() => reveal(now, false)}>
              {pins!.map((p) => {
                const on = p.item === now;
                const { title } = nameOf(p.item);
                return (
                  <Pressable
                    key={p.item}
                    testID={`tab-${p.item}`}
                    accessibilityRole="tab"
                    accessibilityLabel={title}
                    accessibilityState={{ selected: on }}
                    onLayout={(e) => {
                      places.current[p.item] = e.nativeEvent.layout.x;
                      if (on) reveal(p.item, false);
                    }}
                    onPress={() => {
                      show(p.item);
                      reveal(p.item, true);
                    }}
                    style={({ pressed }) => [s.tab, { minHeight: (BAR - 8) * scale, borderRadius: ((BAR - 8) * scale) / 2 }, on && { backgroundColor: Platform.OS === "android" ? theme.surface1 : theme.surface3 }, pressed && s.pressed]}
                  >
                    {builtIn(p.item)?.id === "axe.pulse" && <Mark size={16} color={on ? "textPrimary" : "textSecondary"} />}
                    <T size="body" weight={on ? "600" : "500"} color={on ? "textPrimary" : "textSecondary"} numberOfLines={1} maxFontSizeMultiplier={1.6} style={s.word}>
                      {title}
                    </T>
                  </Pressable>
                );
              })}
            </ScrollView>
          </View>
        </View>
      )}
    </View>
  );
}

const s = StyleSheet.create({
  fill: { flex: 1 },
  pressed: { opacity: 0.6 },
  foot: { position: "absolute", left: 0, right: 0, bottom: 0 },
  bar: { alignSelf: "center", maxWidth: "100%", borderWidth: StyleSheet.hairlineWidth, marginHorizontal: EDGE },
  tabs: { padding: 4, gap: 2 },
  tab: { flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 17, minWidth: controlHeight.touch },
  word: { fontSize: 15.5, maxWidth: 220 },
});
