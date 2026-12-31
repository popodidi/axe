/** Everything that can stand above the chats: what does, in its order, and what else there is. */
import { cmdkBundledWidgetItems, cmdkWidgetItems, isPinned, WIDGETS, type CmdkResult, type Widget, type WidgetId } from "@axe-os/client-core";
import type { Pin } from "@axe-os/api-types";
import { actionIcons, controlHeight, headerIcons, kindIcons, type Icon } from "@axe-os/tokens";
import { router } from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { FlatList, KeyboardAvoidingView, Platform, Pressable, ScrollView, StyleSheet, TextInput, useWindowDimensions, View, type AccessibilityActionEvent } from "react-native";
import type { PanGesture } from "react-native-gesture-handler";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { back } from "../back";
import { builtIn, useMadeWidgets, usePinNames, usePins, useSignedIn, type MadeWidget, type PinName } from "../hooks";
import { SheetFrame } from "../item/frame";
import { SheetContext, Top } from "../item/sheet";
import { shows } from "../links";
import { NEW_SIZE, type PinChange } from "../pins";
import { useSearch } from "../search";
import { session } from "../session";
import { PINS_DETENTS } from "../sheet-size";
import { GUTTER, useTheme } from "../theme";
import { announceMove, Arranged, beforeWhich, Grip, MOVES } from "../tiles/arrange";
import { stack } from "../tiles/layout";
import { Glyph, handleIcon, Mark, pinIcon, useScale } from "../ui/glyphs";
import { boxName } from "../ui/field";
import { T } from "../ui/text";

const ROW = 56;
/** How long the rest waits for the widgets bots made. */
const PATIENCE_MS = 3000;
const sheet = { shown: true, close: back };

const iconOf = (item: string): Icon => builtIn(item)?.icon ?? (item.startsWith("doc:") ? kindIcons.doc : kindIcons.widget);
const about = (item: string, { gone }: PinName, by?: string) => (gone ? "No longer on this server" : builtIn(item) ? "Built in" : item.startsWith("doc:") ? item.slice("doc:".length) : (by ?? "Widget"));

function Words({ item, title, sub }: { item: string; title: string; sub: string }) {
  const scale = useScale();
  return (
    <>
      <View style={[s.lead, { width: 28 * scale }]}>{builtIn(item)?.id === "axe.pulse" ? <Mark size={18} /> : <Glyph icon={iconOf(item)} size={20} color="textSecondary" />}</View>
      <View style={s.fill}>
        <T size="row" numberOfLines={1}>
          {title}
        </T>
        <T size="sub" color="textTertiary" numberOfLines={1}>
          {sub}
        </T>
      </View>
    </>
  );
}

/** One thing to pin; a tap anywhere on it does. */
function Free({ item, title, sub, onPin }: { item: string; title: string; sub: string; onPin: (item: string) => void }) {
  const scale = useScale();
  return (
    <Pressable testID={`free-${item}`} accessibilityRole="button" accessibilityLabel={`Pin ${title}, ${sub}`} onPress={() => onPin(item)} style={({ pressed }) => [s.row, { minHeight: ROW * scale }, pressed && s.pressed]}>
      <Words item={item} title={title} sub={sub} />
      <View style={s.button}>
        <Glyph icon={pinIcon} size={19} color="textPrimary" />
      </View>
    </Pressable>
  );
}

function Pinned({ pin, name, by, grip, held, change, move }: { pin: Pin; name: PinName; /** Who made it. */ by?: string; grip?: PanGesture; held?: boolean; change: (c: PinChange) => void; move?: (item: string, to: "earlier" | "later") => void }) {
  const theme = useTheme();
  const scale = useScale();
  const { item } = pin;
  const onAction = ({ nativeEvent: { actionName: a } }: AccessibilityActionEvent) => {
    if (a === "earlier" || a === "later") move?.(item, a);
  };
  return (
    <View testID={`row-${item}`} style={[s.row, { height: ROW * scale }, held && [s.held, { backgroundColor: theme.surface2 }]]}>
      <Words item={item} title={name.title} sub={about(item, name, by)} />
      <Pressable testID={`off-${item}`} accessibilityRole="button" accessibilityLabel={`Unpin ${name.title}`} onPress={() => change({ do: "remove", item })} style={({ pressed }) => [s.button, pressed && s.pressed]}>
        <Glyph icon={headerIcons.close} size={17} color="textSecondary" />
      </Pressable>
      {grip && (
        <Grip gesture={grip} testID={`grip-${item}`} accessible accessibilityRole="adjustable" accessibilityLabel={`Move ${name.title}`} accessibilityActions={[...MOVES, { name: "increment" }, { name: "decrement" }]} onAccessibilityAction={(e) => (e.nativeEvent.actionName === "increment" ? move?.(item, "later") : e.nativeEvent.actionName === "decrement" ? move?.(item, "earlier") : onAction(e))} style={s.button}>
          <Glyph icon={handleIcon} size={19} color="textSecondary" />
        </Grip>
      )}
    </View>
  );
}

const pinOfResult = (i: CmdkResult) => (i.overview ? `widget:${i.overview}` : i.kind === "widget" ? i.resource!.ref : i.resource ? `doc:${i.resource.id}` : "");

/** Docs and widgets by their words. */
function Find({ pins, made, change, onDone }: { pins: readonly Pin[]; made: readonly MadeWidget[]; change: (c: PinChange) => void; onDone: () => void }) {
  const theme = useTheme();
  const { bottom } = useSafeAreaInsets();
  const [q, setQ] = useState("");
  const { results, says, more } = useSearch(q, "doc", true);
  const by = useCallback((item: string) => made.find((w) => `widget:${w.id}` === item)?.by, [made]);
  const found = useMemo(() => [...cmdkWidgetItems([...made], q), ...cmdkBundledWidgetItems(q).filter((i) => shows(i.overview!)), ...results.filter((i) => i.kind === "doc")], [q, results, made]);
  return (
    <KeyboardAvoidingView behavior="padding" enabled={Platform.OS === "ios"} style={s.fill}>
      <View style={[s.box, { backgroundColor: theme.surface3 }]}>
        <Glyph icon={actionIcons.search} size={19} color="textSecondary" />
        <TextInput
          autoFocus
          testID="find-input"
          accessibilityLabel={boxName("Find a doc or widget", q)}
          placeholder="Find a doc or widget…"
          placeholderTextColor={theme.textTertiary}
          selectionColor={theme.accentBlue}
          value={q}
          onChangeText={setQ}
          autoCapitalize="none"
          autoCorrect={false}
          returnKeyType="search"
          maxFontSizeMultiplier={2}
          style={[s.input, { color: theme.textPrimary }]}
        />
        <Pressable accessibilityRole="button" accessibilityLabel="Close the search" onPress={onDone} style={({ pressed }) => [s.button, pressed && s.pressed]}>
          <Glyph icon={headerIcons.close} color="textSecondary" />
        </Pressable>
      </View>
      <FlatList
        data={found}
        keyExtractor={(i) => i.id}
        nestedScrollEnabled
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        onEndReached={more}
        contentContainerStyle={{ paddingBottom: Math.max(bottom, 16) }}
        renderItem={({ item: i }) => {
          const item = pinOfResult(i);
          const pin = pins.find((p) => p.item === item);
          return pin ? <Pinned pin={pin} name={{ title: i.label, gone: false }} by={by(item)} change={change} /> : <Free item={item} title={i.label} sub={i.overview ? "Built in" : (by(item) ?? i.meta)} onPin={(item) => change({ do: "add", item, size: NEW_SIZE })} />;
        }}
        ListFooterComponent={
          <View style={s.says}>
            {says.map((line) => (
              <T key={line} size="sub" color="textTertiary" accessibilityLiveRegion="polite">
                {line}
              </T>
            ))}
          </View>
        }
      />
    </KeyboardAvoidingView>
  );
}

export default function PinsSheet() {
  const signedIn = useSignedIn(() => router.replace("/"));
  const { width } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const scale = useScale();
  const { pins } = usePins();
  const nameOf = usePinNames(pins);
  const { widgets: made, loading } = useMadeWidgets(true);
  // No row moves under a finger: what can be pinned comes all at once, and the
  // widgets that took too long go below what is there by then.
  const [settled, setSettled] = useState<"whole" | "late" | null>(null);
  useEffect(() => {
    if (settled) return;
    if (!loading) return setSettled("whole");
    const timer = setTimeout(() => setSettled("late"), PATIENCE_MS);
    return () => clearTimeout(timer);
  }, [loading, settled]);
  const [holding, setHolding] = useState(false);
  const [finding, setFinding] = useState(false);
  const [problem, setProblem] = useState("");
  const lay = useCallback((p: readonly Pin[]) => stack(p, width, ROW * scale), [width, scale]);
  const change = useCallback((c: PinChange) => {
    setProblem("");
    void session.pins.change(c).then(setProblem);
  }, []);
  const latest = useRef({ pins, nameOf });
  latest.current = { pins, nameOf };
  const move = useCallback(
    (item: string, to: "earlier" | "later") => {
      const { pins, nameOf } = latest.current;
      const before = pins ? beforeWhich(pins, item, to) : undefined;
      if (before === undefined) return;
      announceMove(pins!, item, nameOf(item).title, to);
      change({ do: "move", item, before });
    },
    [change],
  );
  const onMove = useCallback((item: string, before: string | null) => change({ do: "move", item, before }), [change]);
  const rest = pins ? (WIDGETS as readonly Widget[]).filter((w) => w.overview && shows(w.id as WidgetId) && !isPinned(pins, `widget:${w.id}`)) : [];

  const free = pins && !(settled === "late" && loading) ? made.filter((w) => !isPinned(pins, `widget:${w.id}`)) : [];
  const pin = (item: string) => change({ do: "add", item, size: NEW_SIZE });
  const builtIns = rest.map((w) => <Free key={w.id} item={`widget:${w.id}`} title={w.title} sub="Built in" onPin={pin} />);

  if (!signedIn) return null;
  return (
    <SheetContext.Provider value={sheet}>
      <SheetFrame detents={PINS_DETENTS}>
        <Top title="Pin to home" subtitle={problem || "Widgets and docs on this server"} failed={!!problem} />
        {pins &&
          (finding ? (
            <Find pins={pins} made={made} change={change} onDone={() => setFinding(false)} />
          ) : (
            <ScrollView testID="pins" nestedScrollEnabled scrollEnabled={!holding} contentContainerStyle={{ paddingTop: 6, paddingBottom: Math.max(insets.bottom, 16) }}>
              <Arranged pins={pins} lay={lay} holdMs={0} onMove={onMove} onHolding={setHolding}>
                {(pin, _, grip, held) => <Pinned pin={pin} name={nameOf(pin.item)} by={made.find((w) => `widget:${w.id}` === pin.item)?.by} grip={grip} held={held} change={change} move={move} />}
              </Arranged>
              {settled && (
                <>
                  {rest.length + free.length > 0 && (
                    <T size="sub" weight="500" color="textTertiary" accessibilityRole="header" style={s.heading}>
                      Not pinned
                    </T>
                  )}
                  {settled === "late" && builtIns}
                  {free.map((w) => (
                    <Free key={w.id} item={`widget:${w.id}`} title={w.title} sub={w.by} onPin={pin} />
                  ))}
                  {settled === "whole" && builtIns}
                  <Pressable accessibilityRole="button" onPress={() => setFinding(true)} style={({ pressed }) => [s.row, { minHeight: ROW * scale }, pressed && s.pressed]}>
                    <View style={[s.lead, { width: 28 * scale }]}>
                      <Glyph icon={actionIcons.search} size={20} />
                    </View>
                    <T size="row" color="textTertiary" style={s.fill}>
                      Find a doc or widget…
                    </T>
                  </Pressable>
                </>
              )}
            </ScrollView>
          ))}
      </SheetFrame>
    </SheetContext.Provider>
  );
}

const s = StyleSheet.create({
  fill: { flex: 1 },
  pressed: { opacity: 0.6 },
  row: { flexDirection: "row", alignItems: "center", gap: 10, paddingLeft: GUTTER, paddingRight: 8 },
  held: { boxShadow: "0 8px 24px rgba(0, 0, 0, 0.25)" },
  lead: { alignItems: "center", marginRight: 2 },
  button: { width: controlHeight.touch, height: controlHeight.touch, alignItems: "center", justifyContent: "center" },
  heading: { paddingHorizontal: GUTTER, paddingTop: 20, paddingBottom: 4 },
  box: { flexDirection: "row", alignItems: "center", gap: 10, borderRadius: 16, marginHorizontal: 16, marginBottom: 8, paddingLeft: 14 },
  input: { flex: 1, fontSize: 17, minHeight: controlHeight.touch, paddingVertical: 8 },
  says: { paddingHorizontal: GUTTER, paddingVertical: 12, gap: 8 },
});
