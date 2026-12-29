/** The shared icons and the Axe mark, grown with the phone's text size. */
import { ICON_VIEW_BOX, MARK, type Icon } from "@axe-os/tokens";
import { useEffect, useRef, type ComponentType } from "react";
import { AccessibilityInfo, Animated, Easing, useWindowDimensions, View } from "react-native";
import Svg, { Circle, Path, Rect } from "react-native-svg";
import { useTheme, type Theme } from "../theme";

/** Text size against normal, held where a tile or glyph would push the words out. */
export const useScale = (max = 1.7) => Math.min(Math.max(useWindowDimensions().fontScale, 1), max);

const SHAPES = { path: Path, circle: Circle, rect: Rect } as const;

/** One of the clients' shared icons. */
export function Glyph({ icon, size = 18, color = "textTertiary", rotate }: { icon: Icon; size?: number; color?: keyof Theme; rotate?: string }) {
  const theme = useTheme();
  const px = size * useScale();
  return (
    <Svg width={px} height={px} viewBox={ICON_VIEW_BOX} fill="none" color={theme[color]} stroke={theme[color]} strokeWidth={1.4} strokeLinecap="round" strokeLinejoin="round" style={rotate ? { transform: [{ rotate }] } : undefined}>
      {icon.map(([tag, attributes], i) => {
        const Shape = SHAPES[tag] as ComponentType<Record<string, unknown>>;
        return <Shape key={i} {...attributes} />;
      })}
    </Svg>
  );
}

/** Only the phone draws these so far. */
export const sendIcon: Icon = [["path", { d: "M8 13V3.5M3.75 7.75 8 3.5l4.25 4.25" }]];
export const stopIcon: Icon = [["rect", { x: 3.75, y: 3.75, width: 8.5, height: 8.5, rx: 2 }]];
export const chevronIcon: Icon = [["path", { d: "m6.2 4 4 4-4 4" }]];
/** Android's way back out of a search. */
export const arrowIcon: Icon = [["path", { d: "M13 8H3.25M7.5 3.5 3 8l4.5 4.5" }]];
export const warningIcon: Icon = [
  ["path", { d: "M8 2.6 14 13H2L8 2.6Z" }],
  ["path", { d: "M8 6.6v2.8M8 11.2v.01" }],
];

/** The mark, swinging half a turn while `working` as on Desktop (bot-status.module.css); still under reduced motion. */
export function Mark({ working = false, size = 16, color = "textSecondary" }: { working?: boolean; size?: number; color?: keyof Theme }) {
  const theme = useTheme();
  const px = size * useScale();
  const turn = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    if (!working) return;
    let live = true;
    const to = (toValue: number, duration: number, easing: (t: number) => number) => Animated.timing(turn, { toValue, duration, easing, useNativeDriver: true });
    const swing = Animated.loop(
      Animated.sequence([
        to(-16, 300, Easing.bezier(0.4, 0, 0.6, 1)),
        to(186, 690, Easing.bezier(0.6, 0, 0.15, 1)),
        to(180, 210, Easing.inOut(Easing.ease)),
        Animated.delay(300),
      ]),
    );
    void AccessibilityInfo.isReduceMotionEnabled().then((still) => live && !still && swing.start());
    return () => {
      live = false;
      swing.stop();
      turn.setValue(0);
    };
  }, [working, turn]);
  const rotate = turn.interpolate({ inputRange: [-360, 360], outputRange: ["-360deg", "360deg"] });
  return (
    <Animated.View style={{ width: px, height: px, transform: [{ rotate }] }}>
      <Svg width={px} height={px} viewBox={MARK.viewBox} fill={theme[color]}>
        <Path d={MARK.d} />
      </Svg>
    </Animated.View>
  );
}

export function Dot({ color, size = 8 }: { color: keyof Theme; size?: number }) {
  const theme = useTheme();
  const px = size * useScale();
  return <View style={{ width: px, height: px, borderRadius: px, backgroundColor: theme[color] }} />;
}
