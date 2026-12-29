/** Pulse's strands from bots to nodes: the curves drawn once, a dot running along each as one native animation, so nothing is drawn again while it moves. */
import { along, bezier, strandCurves, type DrawnStrand, type Strand } from "@axe-os/client-core";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { AccessibilityInfo, Animated, Easing, StyleSheet, View } from "react-native";
import Svg, { Circle, Path } from "react-native-svg";
import { useTheme } from "../theme";

export type End = { key: string; x: number; y: number; r: number; quiet: boolean };

/** Points of a curve the dot's way is made of. */
const STEPS = 24;

export function useStill(): boolean {
  const [still, setStill] = useState(true);
  useEffect(() => {
    let live = true;
    void AccessibilityInfo.isReduceMotionEnabled().then((on) => live && setStill(on));
    const s = AccessibilityInfo.addEventListener("reduceMotionChanged", setStill);
    return () => {
      live = false;
      s.remove();
    };
  }, []);
  return still;
}

const Runner = memo(function Runner({ s, r, moving }: { s: DrawnStrand; r: number; moving: boolean }) {
  const theme = useTheme();
  const clock = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    if (!moving) return;
    const run = Animated.loop(Animated.timing(clock, { toValue: 1, duration: s.duration, easing: Easing.linear, useNativeDriver: true }));
    run.start();
    return () => {
      run.stop();
      clock.setValue(0);
    };
  }, [clock, moving, s.duration]);
  const way = useMemo(() => {
    // It starts part of the way along, runs to the end, and from there starts at the first.
    const turn = 1 - s.seed;
    const at = [...new Set([0, turn - 1e-4, turn, 1, ...Array.from({ length: STEPS }, (_, i) => i / STEPS)])].filter((t) => t >= 0 && t <= 1).sort((a, b) => a - b);
    const to = at.map((t) => bezier(s.curve, t === 1 && s.seed === 0 ? 1 : along(s, t * s.duration)));
    const axis = (i: 0 | 1) => clock.interpolate({ inputRange: at, outputRange: to.map((p) => p[i] - r) });
    return [{ translateX: axis(0) }, { translateY: axis(1) }];
  }, [clock, r, s]);
  return <Animated.View style={[styles.dot, { width: 2 * r, height: 2 * r, borderRadius: r, backgroundColor: theme.accentBlue, transform: way }]} />;
});

export function Graph({ width, height, bots, nodes, strands, moving, dot = 3.2, line = 1.4 }: { width: number; height: number; bots: End[]; nodes: End[]; strands: readonly Strand[]; moving: boolean; dot?: number; line?: number }) {
  const theme = useTheme();
  const still = useStill();
  const shape = JSON.stringify([bots, nodes, strands.map((s) => [s.agent, s.node])]);
  // Fresh data that changes no line leaves the dots on their way.
  const drawn = useMemo(() => {
    const at = (list: End[], key: string) => list.find((e) => e.key === key);
    return strandCurves(strands, (s) => {
      const from = at(bots, s.agent);
      const to = at(nodes, s.node);
      return from && to ? [from.x + from.r, from.y, to.x - to.r, to.y] : null;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shape]);
  return (
    <View pointerEvents="none" accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={{ width, height }}>
      <Svg width={width} height={height} fill="none">
        {drawn.map((s, i) => {
          const c = s.curve;
          return <Path key={i} d={`M${c[0]} ${c[1]}C${c[2]} ${c[3]} ${c[4]} ${c[5]} ${c[6]} ${c[7]}`} stroke={theme.accentBlue} strokeOpacity={0.35} strokeWidth={line} />;
        })}
        {[...bots, ...nodes].map((e, i) => (
          <Circle key={`${i}-${e.key}`} cx={e.x} cy={e.y} r={e.r} stroke={theme.textSecondary} strokeOpacity={e.quiet ? 0.5 : 1} strokeWidth={line} />
        ))}
      </Svg>
      {drawn.map((s, i) => (
        <Runner key={`${s.agent}/${s.node}/${i}`} s={s} r={dot} moving={moving && !still} />
      ))}
    </View>
  );
}

const styles = StyleSheet.create({ dot: { position: "absolute", left: 0, top: 0 } });
