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
export const reloadIcon: Icon = [["path", { d: "M12.35 8a4.35 4.35 0 1 1-1.1-2.9M12.5 3.1v2.35h-2.35" }]];
export const pinIcon: Icon = [["path", { d: "M5.75 2.25h4.5M6.25 2.25v4.5L4 9.25v.75h8v-.75l-2.25-2.5v-4.5M8 10v4" }]];
export const codeIcon: Icon = [["path", { d: "M5.5 4.5 2 8l3.5 3.5M10.5 4.5 14 8l-3.5 3.5" }]];
export const plusIcon: Icon = [["path", { d: "M8 3v10M3 8h10" }]];
export const homeIcon: Icon = [
  ["path", { d: "M2.75 7.25 8 2.75l5.25 4.5v5.5a1 1 0 0 1-1 1h-8.5a1 1 0 0 1-1-1v-5.5Z" }],
  ["path", { d: "M6.25 13.75V9.5a.75.75 0 0 1 .75-.75h2a.75.75 0 0 1 .75.75v4.25" }],
];
export const inboxIcon: Icon = [
  ["path", { d: "M2.75 8.75 4.1 3.75a1 1 0 0 1 .96-.75h5.88a1 1 0 0 1 .96.75l1.35 5v3.25a1.25 1.25 0 0 1-1.25 1.25H4a1.25 1.25 0 0 1-1.25-1.25V8.75Z" }],
  ["path", { d: "M2.75 8.75h2.9l.85 1.5h3l.85-1.5h2.9" }],
];
export const mailIcon: Icon = [
  ["rect", { x: 2.25, y: 3.5, width: 11.5, height: 9, rx: 1.5 }],
  ["path", { d: "M2.75 4.75 8 8.5l5.25-3.75" }],
];
export const mailOpenIcon: Icon = [
  ["path", { d: "M2.5 6.25 8 2.5l5.5 3.75v5.75a1.25 1.25 0 0 1-1.25 1.25h-8.5A1.25 1.25 0 0 1 2.5 12V6.25Z" }],
  ["path", { d: "M2.75 6.5 8 9.75l5.25-3.25" }],
];
export const unarchiveIcon: Icon = [
  ["path", { d: "M2.75 8.75 4.1 3.75a1 1 0 0 1 .96-.75h5.88a1 1 0 0 1 .96.75l1.35 5v3.25a1.25 1.25 0 0 1-1.25 1.25H4a1.25 1.25 0 0 1-1.25-1.25V8.75Z" }],
  ["path", { d: "M8 11V6.25M6 8.25 8 6.25l2 2" }],
];
export const cameraIcon: Icon = [["path", { d: "M5.5 4.25 6.4 3h3.2l.9 1.25h1.75a1.25 1.25 0 0 1 1.25 1.25v6a1.25 1.25 0 0 1-1.25 1.25h-8.5A1.25 1.25 0 0 1 2.5 11.5v-6a1.25 1.25 0 0 1 1.25-1.25H5.5Z" }], ["circle", { cx: 8, cy: 8.4, r: 2.25 }]];
export const photosIcon: Icon = [["rect", { x: 2.5, y: 3, width: 11, height: 10, rx: 1.75 }], ["circle", { cx: 5.75, cy: 6.25, r: 1 }], ["path", { d: "m3 11.5 3-3 2.25 2.25L10.5 8.5l2.75 2.75" }]];
export const listIcon: Icon = [["path", { d: "M5.5 4h8M5.5 8h8M5.5 12h8M2.5 4h.01M2.5 8h.01M2.5 12h.01" }]];
/** Takes hold of a row to move it. */
export const handleIcon: Icon = [["path", { d: "M2.5 6h11M2.5 10h11" }]];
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

export function Dot({ color, size = 8, testID }: { color: keyof Theme; size?: number; testID?: string }) {
  const theme = useTheme();
  const px = size * useScale();
  return <View testID={testID} style={{ width: px, height: px, borderRadius: px, backgroundColor: theme[color] }} />;
}
