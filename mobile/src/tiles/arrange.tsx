/**
 * Things in an order that a finger can change: each stands where the layout
 * puts it, and glides when the order changes. The one held follows the finger
 * and the others make room, by the same layout, so what is seen is what is kept.
 */
import type { Pin } from "@axe-os/api-types";
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { AccessibilityInfo, Animated, StyleSheet, View, type ViewProps } from "react-native";
import { GestureDetector, usePanGesture, type PanGesture, type PanGestureConfig } from "react-native-gesture-handler";
import { useTheme } from "../theme";
import { useStill } from "./graph";
import { after, orderAt, type Layout, type Place } from "./layout";

/** The part of a thing that is held to move it. The gesture is a native one: in a sheet, iOS would take one of React Native's own for a pull at the sheet. */
export const Grip = ({ gesture, ...rest }: { gesture: PanGesture } & ViewProps) => (
  <GestureDetector gesture={gesture}>
    <View collapsable={false} {...rest} />
  </GestureDetector>
);

/** Its callbacks are ordinary functions: written into the call itself, they would be made for the UI thread. */
const useGrip = (config: PanGestureConfig) => usePanGesture(config);

type Held = { item: string; order: readonly Pin[] };

export function Arranged({
  pins,
  lay,
  holdMs,
  on = true,
  outline,
  extra = 0,
  onMove,
  onHolding,
  children,
}: {
  pins: readonly Pin[];
  /** Stable while nothing about the layout changes. */
  lay: (pins: readonly Pin[]) => Layout;
  /** How long a finger rests on a thing before it is held. 0: at once, for a handle. */
  holdMs: number;
  /** Things can be held. */
  on?: boolean;
  /** The corners of the empty place under the one held; without it none is drawn. */
  outline?: number;
  /** Room below for what is not a pin. */
  extra?: number;
  onMove: (item: string, before: string | null) => void;
  /** While one is held the list around must not scroll. */
  onHolding: (on: boolean) => void;
  /** `grip` is for the `Grip` around the part that is held. */
  children: (pin: Pin, at: Place, grip: PanGesture, held: boolean) => ReactNode;
}) {
  const theme = useTheme();
  const still = useStill();
  const [held, setHeld] = useState<Held | null>(null);
  const there = held && pins.some((p) => p.item === held.item) ? held : null;
  const { places, height } = useMemo(() => lay(there?.order ?? pins), [lay, there, pins]);

  const now = useRef({ pins, lay, onMove, onHolding });
  now.current = { pins, lay, onMove, onHolding };
  const order = useRef<readonly Pin[] | null>(null);
  const pick = useCallback((item: string) => {
    order.current = now.current.pins;
    setHeld({ item, order: now.current.pins });
    now.current.onHolding(true);
  }, []);
  const over = useCallback((item: string, x: number, y: number) => {
    const next = orderAt(now.current.pins, item, x, y, now.current.lay);
    if (order.current && next.every((p, i) => p.item === order.current![i]?.item)) return;
    order.current = next;
    setHeld({ item, order: next });
  }, []);
  const drop = useCallback((item: string, keep: boolean) => {
    const { pins, onMove, onHolding } = now.current;
    const to = order.current;
    order.current = null;
    setHeld(null);
    onHolding(false);
    if (keep && to && pins.some((p) => p.item === item) && after(to, item) !== after(pins, item)) onMove(item, after(to, item));
  }, []);

  const empty = there && outline !== undefined ? places.find((p) => p.item === there.item) : undefined;
  return (
    <View style={{ height: height + extra }}>
      {empty && <View style={[s.empty, { left: empty.x, top: empty.y, width: empty.width, height: empty.height, borderRadius: outline, borderColor: theme.borderColor }]} />}
      {pins.map((pin) => {
        const at = places.find((p) => p.item === pin.item);
        return at && <Movable key={pin.item} pin={pin} at={at} held={there?.item === pin.item} still={still} holdMs={holdMs} on={on} pick={pick} over={over} drop={drop} draw={children} />;
      })}
    </View>
  );
}

const Movable = memo(function Movable({ pin, at, held, still, holdMs, on, pick, over, drop, draw }: {
  pin: Pin;
  at: Place;
  held: boolean;
  still: boolean;
  holdMs: number;
  on: boolean;
  pick: (item: string) => void;
  over: (item: string, x: number, y: number) => void;
  drop: (item: string, keep: boolean) => void;
  draw: (pin: Pin, at: Place, grip: PanGesture, held: boolean) => ReactNode;
}) {
  const pos = useRef(new Animated.ValueXY({ x: at.x, y: at.y })).current;
  const { item } = pin;
  /** Where it stood when it was picked up. */
  const from = useRef<Place | null>(null);
  const end = (keep: boolean) => {
    if (from.current) drop(item, keep);
    from.current = null;
  };
  const grip = useGrip({
    testID: `drag-${item}`,
    enabled: on,
    disableReanimated: true,
    // Before the hold a finger that moves scrolls the page. A handle is held as soon as the finger moves at all.
    ...(holdMs ? { activateAfterLongPress: holdMs } : { minDistance: 1 }),
    onActivate: () => {
      from.current = at;
      pos.stopAnimation();
      pick(item);
    },
    onUpdate: ({ translationX: dx, translationY: dy }) => {
      const f = from.current;
      if (!f) return;
      pos.setValue({ x: f.x + dx, y: f.y + dy });
      over(item, f.x + dx + f.width / 2, f.y + dy + f.height / 2);
    },
    onFinalize: ({ canceled }) => end(!canceled),
  });
  const ended = useRef(end);
  ended.current = end;
  useEffect(() => () => ended.current(false), []);

  const { x, y } = at;
  const first = useRef(true);
  useEffect(() => {
    if (held) return;
    if (first.current || still) {
      first.current = false;
      return pos.setValue({ x, y });
    }
    const go = Animated.spring(pos, { toValue: { x, y }, useNativeDriver: true, speed: 20, bounciness: 2 });
    go.start();
    return () => go.stop();
  }, [held, pos, still, x, y]);

  return <Animated.View style={[s.thing, { width: at.width, height: at.height, transform: [{ translateX: pos.x }, { translateY: pos.y }] }, held && s.held]}>{draw(pin, at, grip, held)}</Animated.View>;
});

/** What moves a thing without dragging it. */
export const MOVES = [
  { name: "earlier", label: "Move earlier" },
  { name: "later", label: "Move later" },
] as const;

/** Before which pin `item` comes one place earlier or later; undefined at the end it is at. */
export function beforeWhich(pins: readonly Pin[], item: string, move: "earlier" | "later"): string | null | undefined {
  const i = pins.findIndex((p) => p.item === item);
  if (i < 0) return undefined;
  if (move === "earlier") return pins[i - 1]?.item;
  return i + 1 < pins.length ? (pins[i + 2]?.item ?? null) : undefined;
}

export function announceMove(pins: readonly Pin[], item: string, title: string, move: "earlier" | "later") {
  const place = pins.findIndex((p) => p.item === item) + (move === "earlier" ? 0 : 2);
  AccessibilityInfo.announceForAccessibility(`${title}, ${place} of ${pins.length}`);
}

const s = StyleSheet.create({
  empty: { position: "absolute", borderWidth: 1.5 },
  thing: { position: "absolute", left: 0, top: 0 },
  held: { zIndex: 2, elevation: 2 },
});
