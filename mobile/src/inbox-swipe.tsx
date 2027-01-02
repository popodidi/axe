/**
 * Swipeable row for Inbox and Inbox Archived:
 * - Short swipe + tap action pill, OR full swipe + release to commit.
 * - Starts 24 pt or further from the left edge (and right edge on Android) so it never
 *   fights iOS swipe-back or Android edge navigation.
 * - Uses RNGH `usePanGesture({ disableReanimated: true })` + RN `Animated` to match the
 *   app's gesture/animation stack and respect Reduce Motion.
 */
import { radius, type Icon } from "@axe-os/tokens";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Animated, Platform, Pressable, StyleSheet, useWindowDimensions, View } from "react-native";
import { GestureDetector, usePanGesture } from "react-native-gesture-handler";
import { tickHaptic } from "./inbox-actions";
import { useTheme, type Theme } from "./theme";
import { Glyph } from "./ui/glyphs";
import { T } from "./ui/text";

/** Minimum distance from the screen edge before a row swipe can begin (pt). */
export const SWIPE_EDGE_GUARD = 24;
/** Width of the revealed action area on a short swipe (pt). */
const ACTION_REVEAL = 98;
/** Width of the short-swipe action pill (pt) — wide enough for "Move back" without ellipsis. */
const PILL_WIDTH = 84;
/** Minimum drag distance to snap open on release (pt). */
const OPEN_THRESHOLD = 44;
/** Flick velocity threshold to snap open (pt/s). */
const OPEN_VELOCITY = 450;

export type SwipeActionSpec = {
  label: string;
  icon: Icon;
  tone: "neutral" | "blue";
  testID: string;
  onCommit: () => void;
};

export function SwipeableInboxRow({
  rowId,
  openRowId,
  onOpenRow,
  reduceMotion,
  rightAction,
  leftAction,
  children,
}: {
  rowId: string;
  openRowId: string | null;
  onOpenRow: (id: string | null) => void;
  reduceMotion: boolean;
  /** Revealed when swiping right (e.g., Archive). */
  rightAction?: SwipeActionSpec;
  /** Revealed when swiping left (e.g., Read/Unread or Move back). */
  leftAction?: SwipeActionSpec;
  children: ReactNode;
}) {
  const theme = useTheme();
  const { width: windowWidth } = useWindowDimensions();
  const commitThreshold = Math.min(180, Math.max(132, Math.round(windowWidth * 0.4)));

  const tx = useRef(new Animated.Value(0)).current;
  const baseOffset = useRef(0);
  const currentX = useRef(0);
  const ignored = useRef(false);
  const armedRef = useRef<"right" | "left" | null>(null);
  const [armed, setArmed] = useState<"right" | "left" | null>(null);
  const [side, setSide] = useState<"right" | "left" | null>(null);
  const sideRef = useRef<"right" | "left" | null>(null);
  const [revealPx, setRevealPx] = useState(0);

  const animateTo = useCallback(
    (to: number, done?: () => void) => {
      baseOffset.current = to;
      currentX.current = to;
      setRevealPx(Math.abs(to));
      if (to === 0) {
        sideRef.current = null;
        setSide(null);
        armedRef.current = null;
        setArmed(null);
      }
      if (reduceMotion) {
        tx.setValue(to);
        done?.();
        return;
      }
      Animated.spring(tx, {
        toValue: to,
        useNativeDriver: true,
        damping: 26,
        stiffness: 280,
        mass: 0.9,
      }).start(({ finished }) => {
        if (finished) done?.();
      });
    },
    [reduceMotion, tx],
  );

  // Close this row if another row is opened or the parent clears openRowId.
  useEffect(() => {
    if (openRowId !== rowId && baseOffset.current !== 0) {
      animateTo(0);
    }
  }, [openRowId, rowId, animateTo]);

  const commit = useCallback(
    (action: SwipeActionSpec) => {
      onOpenRow(null);
      animateTo(0);
      action.onCommit();
    },
    [animateTo, onOpenRow],
  );

  const pan = usePanGesture({
    enabled: Boolean(rightAction || leftAction),
    disableReanimated: true,
    activeOffsetX: [-14, 14],
    failOffsetY: [-10, 10],
    onBegin: (e) => {
      const x = e.absoluteX;
      // Never start a swipe in the system edge-back zone.
      const inLeftEdge = x < SWIPE_EDGE_GUARD;
      const inRightEdge = Platform.OS === "android" && x > windowWidth - SWIPE_EDGE_GUARD;
      ignored.current = inLeftEdge || inRightEdge;
      if (!ignored.current && openRowId && openRowId !== rowId) {
        onOpenRow(null);
      }
    },
    onUpdate: (e) => {
      if (ignored.current) return;
      let next = baseOffset.current + e.translationX;
      if (!rightAction && next > 0) next = 0;
      if (!leftAction && next < 0) next = 0;
      const maxDrag = Math.max(commitThreshold + 48, windowWidth * 0.65);
      next = Math.max(-maxDrag, Math.min(maxDrag, next));

      currentX.current = next;
      tx.setValue(next);
      const abs = Math.abs(next);
      setRevealPx(abs);

      const nextSide: "right" | "left" | null = next > 2 ? "right" : next < -2 ? "left" : null;
      if (nextSide !== sideRef.current) {
        sideRef.current = nextSide;
        setSide(nextSide);
      }

      const nextArmed: "right" | "left" | null =
        next >= commitThreshold && rightAction
          ? "right"
          : next <= -commitThreshold && leftAction
            ? "left"
            : null;
      if (nextArmed !== armedRef.current) {
        if (nextArmed !== null) tickHaptic();
        armedRef.current = nextArmed;
        setArmed(nextArmed);
      }
    },
    onDeactivate: (e) => {
      if (ignored.current) {
        ignored.current = false;
        return;
      }
      const x = currentX.current;
      const vx = e.velocityX;

      if (!e.canceled && x >= commitThreshold && rightAction) {
        commit(rightAction);
        return;
      }
      if (!e.canceled && x <= -commitThreshold && leftAction) {
        commit(leftAction);
        return;
      }
      if (!e.canceled && rightAction && (x >= OPEN_THRESHOLD || (x > 16 && vx > OPEN_VELOCITY))) {
        sideRef.current = "right";
        setSide("right");
        armedRef.current = null;
        setArmed(null);
        onOpenRow(rowId);
        animateTo(ACTION_REVEAL);
        return;
      }
      if (!e.canceled && leftAction && (x <= -OPEN_THRESHOLD || (x < -16 && vx < -OPEN_VELOCITY))) {
        sideRef.current = "left";
        setSide("left");
        armedRef.current = null;
        setArmed(null);
        onOpenRow(rowId);
        animateTo(-ACTION_REVEAL);
        return;
      }
      if (openRowId === rowId) onOpenRow(null);
      animateTo(0);
    },
  });

  const renderPill = (action: SwipeActionSpec, dir: "right" | "left") => {
    const isArmed = armed === dir;
    const isBlue = action.tone === "blue";
    const bg = isArmed
      ? isBlue
        ? theme.accentBlue
        : theme.actionBg
      : isBlue
        ? theme.accentBlueBg
        : theme.surface3;
    const fg: keyof Theme = isArmed
      ? isBlue
        ? "bg"
        : "actionFg"
      : isBlue
        ? "accentBlue"
        : "textPrimary";
    const pillWidth = isArmed ? Math.max(PILL_WIDTH, Math.round(revealPx - 14)) : PILL_WIDTH;

    return (
      <View style={[s.under, dir === "right" ? s.underLeft : s.underRight]}>
        <Pressable
          testID={action.testID}
          accessibilityRole="button"
          accessibilityLabel={action.label}
          onPress={() => commit(action)}
          style={({ pressed }) => [
            s.pill,
            { backgroundColor: bg, width: pillWidth },
            isArmed && (dir === "right" ? s.pillArmedRight : s.pillArmedLeft),
            pressed && s.pressed,
          ]}
        >
          <View style={s.pillInner}>
            <Glyph icon={action.icon} size={18} color={fg} />
            <T size="small" weight="600" color={fg} numberOfLines={1} allowFontScaling={false} style={s.pillLabel}>
              {action.label}
            </T>
          </View>
        </Pressable>
      </View>
    );
  };

  return (
    <View style={s.wrap}>
      {side === "right" && rightAction && renderPill(rightAction, "right")}
      {side === "left" && leftAction && renderPill(leftAction, "left")}
      <GestureDetector gesture={pan}>
        <Animated.View style={[s.front, { backgroundColor: theme.bg, transform: [{ translateX: tx }] }]}>
          {children}
        </Animated.View>
      </GestureDetector>
    </View>
  );
}

const s = StyleSheet.create({
  wrap: { position: "relative", overflow: "hidden" },
  front: { zIndex: 1 },
  under: {
    position: "absolute",
    top: 6,
    bottom: 6,
    justifyContent: "center",
    zIndex: 0,
  },
  underLeft: { left: 10, alignItems: "flex-start" },
  underRight: { right: 10, alignItems: "flex-end" },
  pill: {
    flex: 1,
    minHeight: 52,
    borderRadius: radius.xl,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 6,
  },
  pillArmedRight: { alignItems: "flex-end", paddingRight: 18 },
  pillArmedLeft: { alignItems: "flex-start", paddingLeft: 18 },
  pillInner: { alignItems: "center", justifyContent: "center", gap: 4 },
  pillLabel: { fontSize: 12, lineHeight: 15 },
  pressed: { opacity: 0.75 },
});
