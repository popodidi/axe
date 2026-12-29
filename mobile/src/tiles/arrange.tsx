/**
 * Things in an order that a finger can change: each stands where the layout
 * puts it, and glides when the order changes. The one held follows the finger
 * and the others make room, by the same layout, so what is seen is what is kept.
 */
import type { Pin } from "@axe-os/api-types";
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { AccessibilityInfo, Animated, PanResponder, StyleSheet, View, type GestureResponderHandlers } from "react-native";
import { useTheme } from "../theme";
import { useStill } from "./graph";
import { after, orderAt, type Layout, type Place } from "./layout";

/** How far a finger may stray before the hold that picks a tile up is a scroll. */
const STRAY = 8;

type Held = { item: string; order: readonly Pin[] };

export function Arranged({
  pins,
  lay,
  holdMs,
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
  /** The corners of the empty place under the one held; without it none is drawn. */
  outline?: number;
  /** Room below for what is not a pin. */
  extra?: number;
  onMove: (item: string, before: string | null) => void;
  /** While one is held the list around must not scroll. */
  onHolding: (on: boolean) => void;
  /** `grip` goes on the part that is held. */
  children: (pin: Pin, at: Place, grip: GestureResponderHandlers, held: boolean) => ReactNode;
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
        return at && <Movable key={pin.item} pin={pin} at={at} held={there?.item === pin.item} still={still} holdMs={holdMs} pick={pick} over={over} drop={drop} draw={children} />;
      })}
    </View>
  );
}

const Movable = memo(function Movable({ pin, at, held, still, holdMs, pick, over, drop, draw }: {
  pin: Pin;
  at: Place;
  held: boolean;
  still: boolean;
  holdMs: number;
  pick: (item: string) => void;
  over: (item: string, x: number, y: number) => void;
  drop: (item: string, keep: boolean) => void;
  draw: (pin: Pin, at: Place, grip: GestureResponderHandlers, held: boolean) => ReactNode;
}) {
  const pos = useRef(new Animated.ValueXY({ x: at.x, y: at.y })).current;
  const now = useRef({ at, holdMs });
  now.current = { at, holdMs };
  const { item } = pin;

  const grip = useMemo(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let from: Place | null = null;
    const lift = () => {
      from = now.current.at;
      pos.stopAnimation();
      pick(item);
    };
    const end = (keep: boolean) => () => {
      clearTimeout(timer);
      if (from) drop(item, keep);
      from = null;
    };
    const pan = PanResponder.create({
      onStartShouldSetPanResponder: () => true,
      onStartShouldSetPanResponderCapture: () => true,
      onPanResponderGrant: () => {
        if (now.current.holdMs === 0) lift();
        else timer = setTimeout(lift, now.current.holdMs);
      },
      onPanResponderMove: (_, g) => {
        if (!from) {
          if (Math.hypot(g.dx, g.dy) > STRAY) clearTimeout(timer);
          return;
        }
        pos.setValue({ x: from.x + g.dx, y: from.y + g.dy });
        over(item, from.x + g.dx + from.width / 2, from.y + g.dy + from.height / 2);
      },
      onPanResponderTerminationRequest: () => !from,
      // Until it is held, a finger that moves scrolls the page.
      onShouldBlockNativeResponder: () => now.current.holdMs === 0,
      onPanResponderRelease: end(true),
      onPanResponderTerminate: end(false),
    });
    return { handlers: pan.panHandlers, end: end(false) };
  }, [drop, item, over, pick, pos]);
  useEffect(() => grip.end, [grip]);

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

  return <Animated.View style={[s.thing, { width: at.width, height: at.height, transform: [{ translateX: pos.x }, { translateY: pos.y }] }, held && s.held]}>{draw(pin, at, grip.handlers, held)}</Animated.View>;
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
