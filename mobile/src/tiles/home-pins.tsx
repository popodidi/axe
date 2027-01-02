/** The owner's pins above the chats: tiles to open, hold and arrange, and the way to pin more. */
import { glanceSizes, MAX_PINS, PIN_SIZES, pinSizes, resizePin, type Glance } from "@axe-os/client-core";
import type { Pin, PinSize } from "@axe-os/api-types";
import { headerIcons } from "@axe-os/tokens";
import { router } from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useState, type ComponentRef } from "react";
import { Pressable, StyleSheet, useWindowDimensions, View, type AccessibilityActionEvent } from "react-native";
import type { PanGesture } from "react-native-gesture-handler";
import { usePane } from "../pane";
import { useGlances, usePinNames, type PinName } from "../hooks";
import type { PinChange } from "../pins";
import { openPin } from "../links";
import { session } from "../session";
import { useTheme } from "../theme";
import { chevronIcon, Glyph, listIcon, plusIcon } from "../ui/glyphs";
import { Menu, MenuItem, usePick } from "../ui/menu";
import { T } from "../ui/text";
import { announceMove, Arranged, beforeWhich, Grip, MOVES } from "./arrange";
import { EDGE, GAP, gridOf, layOut, MOST, type Place, type Rect } from "./layout";
import { useTileScale } from "./parts";
import { Tile } from "./tile";

/** A tile is held this long before it moves; before that a finger scrolls. */
const HOLD_MS = 180;
/** The wide way to pin, while there is little pinned. */
const FLAT = 52;

const SIZE_WORDS: Record<PinSize, string> = { small: "Small", "2x1": "2×1", "2x2": "2×2", wide: "Wide", large: "Large" };
const SHAPES: Record<PinSize, { width: number; height: number }> = {
  small: { width: 14, height: 14 },
  "2x1": { width: 26, height: 14 },
  "2x2": { width: 26, height: 24 },
  wide: { width: 38, height: 14 },
  large: { width: 38, height: 24 },
};

/** The sizes a pin can have, the one it has always among them. */
const sizesOf = (pin: Pin, glance: Glance | null): readonly PinSize[] => {
  const sizes = glance ? glanceSizes(glance) : pinSizes(pin.item);
  return PIN_SIZES.filter((z) => z === pin.size || sizes.includes(z));
};

function Sizes({ sizes, now, onPick }: { sizes: readonly PinSize[]; now: PinSize; onPick: (size: PinSize) => void }) {
  const theme = useTheme();
  const pick = usePick();
  return (
    <View style={s.sizes}>
      {sizes.map((size) => (
        <Pressable
          key={size}
          testID={`size-${size}`}
          accessibilityRole="menuitem"
          accessibilityLabel={`${SIZE_WORDS[size]} size`}
          accessibilityState={{ selected: size === now }}
          onPress={() => pick(() => onPick(size))}
          style={({ pressed }) => [s.size, size === now && { backgroundColor: theme.surface3 }, pressed && s.pressed]}
        >
          <View style={s.shape}>
            <View style={[SHAPES[size], { borderRadius: 4, backgroundColor: size === now ? theme.textPrimary : theme.textTertiary }]} />
          </View>
          <T size="sub" maxFontSizeMultiplier={1.4} weight={size === now ? "600" : "400"} color={size === now ? "textPrimary" : "textSecondary"}>
            {SIZE_WORDS[size]}
          </T>
        </Pressable>
      ))}
    </View>
  );
}

function PinTile({ rect, onPress }: { rect: Rect & { flat: boolean }; onPress: () => void }) {
  const theme = useTheme();
  const { flat, x, y, width, height } = rect;
  return (
    <Pressable
      testID="pin-more"
      accessibilityRole="button"
      accessibilityLabel="Pin a widget"
      onPress={onPress}
      style={({ pressed }) => [s.more, flat && s.flat, { left: x, top: y, width, height, borderColor: theme.surface3 }, pressed && s.pressed]}
    >
      <Glyph icon={plusIcon} size={20} />
      <T size={flat ? "body" : "sub"} weight="500" color="textTertiary" maxFontSizeMultiplier={MOST}>
        {flat ? "Pin a widget" : "Pin"}
      </T>
    </Pressable>
  );
}

type OneProps = {
  pin: Pin;
  at: Place;
  name: PinName;
  glance: Glance | null;
  grip: PanGesture;
  held: boolean;
  arranging: boolean;
  inSight: boolean;
  moving: boolean;
  onMenu: (item: string, rect: Rect) => void;
  onArrange: () => void;
  change: (c: PinChange) => void;
  move: (item: string, to: "earlier" | "later") => void;
};

function One({ pin, at, name, glance, grip, held, arranging, inSight, moving, onMenu, onArrange, change, move }: OneProps) {
  const theme = useTheme();
  const [words, setWords] = useState("");
  const ref = useRef<ComponentRef<typeof Pressable>>(null);
  const { item } = pin;
  const actions = [
    ...sizesOf(pin, glance)
      .filter((z) => z !== pin.size)
      .map((z) => ({ name: z, label: `${SIZE_WORDS[z]} size` })),
    ...MOVES,
    ...(arranging ? [] : [{ name: "arrange", label: "Arrange" }]),
    { name: "unpin", label: "Unpin" },
  ];
  const onAction = ({ nativeEvent: { actionName: a } }: AccessibilityActionEvent) => {
    if (a === "arrange") onArrange();
    else if (a === "unpin") change({ do: "remove", item });
    else if (a === "earlier" || a === "later") move(item, a);
    else if (PIN_SIZES.includes(a as PinSize)) change({ do: "size", item, size: a as PinSize });
  };
  return (
    <>
      <Grip gesture={grip} style={held && s.tilted}>
        <Pressable
          ref={ref}
          testID={`pin-${item}`}
          accessibilityRole="button"
          accessibilityLabel={[name.title, words].filter(Boolean).join(", ")}
          accessibilityHint={arranging ? "Drag to move" : undefined}
          accessibilityActions={actions}
          onAccessibilityAction={onAction}
          onPress={() => !arranging && openPin(item)}
          onLongPress={() => !arranging && ref.current?.measureInWindow((x, y, width, height) => onMenu(item, { x, y, width, height }))}
          style={({ pressed }) => pressed && !arranging && s.pressed}
        >
          <Tile pin={pin} name={name} glance={glance} width={at.width} height={at.height} inSight={inSight} moving={moving} label={setWords} lifted={held} />
        </Pressable>
      </Grip>
      {arranging && !held && (
        <Pressable testID={`unpin-${item}`} accessibilityRole="button" accessibilityLabel={`Unpin ${name.title}`} hitSlop={12} onPress={() => change({ do: "remove", item })} style={({ pressed }) => [s.off, { backgroundColor: theme.textSecondary }, pressed && s.pressed]}>
          <Glyph icon={headerIcons.close} size={15} color="bg" />
        </Pressable>
      )}
    </>
  );
}

export function HomePins({ pins, inSight, moving, arranging, onArrange, onHolding }: { pins: readonly Pin[]; /** Home is what the owner looks at. */ inSight: boolean; /** The tiles are not scrolled away. */ moving: boolean; arranging: boolean; onArrange: (on: boolean) => void; onHolding: (on: boolean) => void }) {
  const window = useWindowDimensions();
  const scale = useTileScale();
  const width = usePane().width - 2 * EDGE;
  const grid = useMemo(() => gridOf(width, window.fontScale), [width, window.fontScale]);
  const lay = useCallback((p: readonly Pin[]) => layOut(p, grid), [grid]);
  const nameOf = usePinNames(pins, inSight);
  const glanceOf = useGlances(pins, inSight);
  const [menu, setMenu] = useState<{ item: string; rect: Rect } | null>(null);
  const [problem, setProblem] = useState("");
  const inUse = useRef(true);
  useEffect(() => {
    inUse.current = true;
    return () => void (inUse.current = false);
  }, []);

  const change = useCallback((c: PinChange) => {
    setProblem("");
    void session.pins.change(c).then((why) => why && inUse.current && setProblem(why));
  }, []);
  const latest = useRef({ pins, nameOf });
  latest.current = { pins, nameOf };
  const move = useCallback(
    (item: string, to: "earlier" | "later") => {
      const { pins, nameOf } = latest.current;
      const before = beforeWhich(pins, item, to);
      if (before === undefined) return;
      announceMove(pins, item, nameOf(item).title, to);
      change({ do: "move", item, before });
    },
    [change],
  );
  const onMove = useCallback((item: string, before: string | null) => change({ do: "move", item, before }), [change]);
  const onMenu = useCallback((item: string, rect: Rect) => setMenu({ item, rect }), []);
  const arrange = useCallback(() => onArrange(true), [onArrange]);

  const { free, height } = lay(pins);
  const flat = FLAT * Math.min(scale, 1.6);
  const top = pins.length ? height + GAP : 0;
  // A small place that is left takes it; with next to nothing pinned it has a row of its own.
  const more = arranging || pins.length >= MAX_PINS ? null : free ? { ...free, flat: false } : pins.length < 2 ? { x: 0, y: top, width, height: flat, flat: true } : null;
  const held = menu && pins.find((p) => p.item === menu.item);
  const sizes = held ? sizesOf(held, glanceOf(held.item)) : [];
  return (
    <View style={{ marginHorizontal: EDGE }}>
      <Arranged pins={pins} lay={lay} holdMs={HOLD_MS} on={arranging} outline={22} extra={more?.flat ? top - height + flat : 0} onMove={onMove} onHolding={onHolding}>
        {(pin, at, grip, held) => <One pin={pin} at={at} name={nameOf(pin.item)} glance={glanceOf(pin.item)} grip={grip} held={held} arranging={arranging} inSight={inSight} moving={moving} onMenu={onMenu} onArrange={arrange} change={change} move={move} />}
      </Arranged>
      {more && <PinTile rect={more} onPress={() => router.push("/pins")} />}
      {!!problem && (
        <View style={s.problem}>
          <T size="sub" color="statusDanger" accessibilityRole="alert" style={s.fill}>
            {problem}
          </T>
          <Pressable accessibilityRole="button" accessibilityLabel="Dismiss" hitSlop={14} onPress={() => setProblem("")}>
            <Glyph icon={headerIcons.close} size={15} color="textSecondary" />
          </Pressable>
        </View>
      )}
      {menu && held && (
        <Menu
          label={nameOf(held.item).title}
          at={menu.rect.y + menu.rect.height + GAP + 4}
          side="left"
          over={menu.rect.y - GAP - 4}
          x={menu.rect.x}
          lit={
            <View style={{ position: "absolute", left: menu.rect.x, top: menu.rect.y }}>
              <Tile pin={held} name={nameOf(held.item)} glance={glanceOf(held.item)} width={menu.rect.width} height={menu.rect.height} inSight={inSight} moving={false} />
            </View>
          }
          onClose={() => setMenu(null)}
        >
          {sizes.length > 1 && <Sizes sizes={sizes} now={held.size} onPick={(size) => resizePin(pins, held.item, size) !== pins && change({ do: "size", item: held.item, size })} />}
          <MenuItem icon={chevronIcon} label="Open" onPress={() => openPin(held.item)} />
          <MenuItem icon={listIcon} label="Arrange" onPress={arrange} />
          <MenuItem icon={headerIcons.close} label="Unpin" danger onPress={() => change({ do: "remove", item: held.item })} />
        </Menu>
      )}
    </View>
  );
}

const s = StyleSheet.create({
  fill: { flex: 1 },
  pressed: { opacity: 0.7 },
  tilted: { transform: [{ rotate: "-2deg" }, { scale: 1.02 }] },
  off: { position: "absolute", left: -9, top: -9, width: 24, height: 24, borderRadius: 12, alignItems: "center", justifyContent: "center" },
  more: { position: "absolute", borderRadius: 22, borderWidth: 1, alignItems: "center", justifyContent: "center", gap: 6 },
  flat: { flexDirection: "row", gap: 12 },
  sizes: { flexDirection: "row", gap: 6, paddingHorizontal: 14, paddingTop: 8, paddingBottom: 6 },
  size: { flex: 1, alignItems: "center", gap: 8, borderRadius: 14, paddingVertical: 10, minHeight: 62 },
  shape: { height: 24, justifyContent: "center" },
  problem: { flexDirection: "row", alignItems: "center", gap: 12, paddingHorizontal: 4, paddingTop: 10 },
});
