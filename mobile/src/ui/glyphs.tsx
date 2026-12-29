/** Desktop's line glyphs and the Axe mark, grown with the phone's text size. */
import { useEffect, useRef } from "react";
import { AccessibilityInfo, Animated, Easing, useWindowDimensions, View } from "react-native";
import Svg, { Circle, Path } from "react-native-svg";
import { useTheme, type Theme } from "../theme";

/** Text size against normal, held where a tile or glyph would push the words out. */
export const useScale = (max = 1.7) => Math.min(Math.max(useWindowDimensions().fontScale, 1), max);

const LINES = {
  chevron: ["m6.2 4 4 4-4 4"],
  back: ["M9.8 3.5 5.3 8l4.5 4.5"],
  eye: ["M1.8 8S4 3.9 8 3.9 14.2 8 14.2 8 12 12.1 8 12.1 1.8 8 1.8 8Z"],
  warning: ["M8 2.6 14 13H2L8 2.6Z", "M8 6.6v2.8", "M8 11.2v.01"],
  replies: ["M3.5 3v5a2 2 0 0 0 2 2h7", "m9.8 7.2 2.8 2.8-2.8 2.8"],
  reply: ["M6 4 2.5 7.5 6 11", "M2.5 7.5H9a4.5 4.5 0 0 1 4.5 4.5v1"],
  file: ["M4 1.8h5.2L12.6 5v9.2H4z", "M9 1.8V5.2h3.6"],
  copy: ["M6.7 5.5h5.6a1.2 1.2 0 0 1 1.2 1.2v5.6a1.2 1.2 0 0 1-1.2 1.2H6.7a1.2 1.2 0 0 1-1.2-1.2V6.7a1.2 1.2 0 0 1 1.2-1.2Z", "M10.5 3.5V3A1.5 1.5 0 0 0 9 1.5H3A1.5 1.5 0 0 0 1.5 3v6A1.5 1.5 0 0 0 3 10.5h.5"],
  check: ["m3 8.5 3.2 3L13 4.5"],
} as const;

export type GlyphName = keyof typeof LINES;

export function Glyph({ name, size = 18, color = "text3", rotate }: { name: GlyphName; size?: number; color?: keyof Theme; rotate?: string }) {
  const theme = useTheme();
  const px = size * useScale();
  return (
    <Svg width={px} height={px} viewBox="0 0 16 16" fill="none" stroke={theme[color]} strokeWidth={1.4} strokeLinecap="round" strokeLinejoin="round" style={rotate ? { transform: [{ rotate }] } : undefined}>
      {LINES[name].map((d) => (
        <Path key={d} d={d} />
      ))}
      {name === "eye" && <Circle cx={8} cy={8} r={1.9} />}
    </Svg>
  );
}

/** The two blades of `web/app/icon.svg`. */
const MARK =
  "M296.39 188.203 Q303.602 180.99 296.39 172.335 Q266.819 136.994 274.752 84.343 Q276.916 64.869 253.836 69.197 Q95.161 95.161 69.197 253.836 Q64.869 276.916 84.343 274.752 Q136.994 266.819 172.335 296.39 Q180.99 303.602 188.203 296.39 L209.84 274.752 Q214.889 269.704 214.889 261.049 L214.889 229.314 Q214.889 214.889 229.314 214.889 L261.049 214.889 Q269.704 214.889 274.752 209.84 Z M215.61 323.797 Q208.398 331.01 215.61 339.665 Q245.181 375.006 237.248 427.657 Q235.084 447.131 258.164 442.803 Q416.839 416.839 442.803 258.164 Q447.131 235.084 427.657 237.248 Q375.006 245.181 339.665 215.61 Q331.01 208.398 323.797 215.61 L302.16 237.248 Q297.111 242.296 297.111 250.951 L297.111 282.686 Q297.111 297.111 282.686 297.111 L250.951 297.111 Q242.296 297.111 237.248 302.16 Z";

/** The mark, swinging half a turn while `working` as on Desktop (bot-status.module.css); still under reduced motion. */
export function Mark({ working = false, size = 16, color = "text2" }: { working?: boolean; size?: number; color?: keyof Theme }) {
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
      <Svg width={px} height={px} viewBox="58 58 396 396" fill={theme[color]}>
        <Path d={MARK} />
      </Svg>
    </Animated.View>
  );
}

export function Dot({ color, size = 8 }: { color: keyof Theme; size?: number }) {
  const theme = useTheme();
  const px = size * useScale();
  return <View style={{ width: px, height: px, borderRadius: px, backgroundColor: theme[color] }} />;
}
