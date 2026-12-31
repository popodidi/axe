/**
 * Search: Desktop's ⌘K as a page. It stays under what a result opens, so Back
 * returns to it with its words. The box is in reach of the thumb on iPhone and
 * on top on Android, as each system has it.
 */
import { ago, CMDK_FILTER_MAP, CMDK_FILTERS, CMDK_WORDS, isPinned, widgetOf, type CmdkFilter, type CmdkResult } from "@axe-os/client-core";
import { controlHeight, headerIcons, actionIcons, kindIcons } from "@axe-os/tokens";
import { router, useIsFocused } from "expo-router";
import { useCallback, useEffect, useRef, useState, type ComponentRef } from "react";
import { FlatList, Keyboard, KeyboardAvoidingView, Platform, Pressable, ScrollView, StyleSheet, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { back } from "../back";
import type { Pin } from "@axe-os/api-types";
import { act, useKeyboardShown, useNow, usePins, useSession } from "../hooks";
import { blobTarget, docTarget, follow } from "../links";
import { NEW_SIZE } from "../pins";
import { marked, readTyped, useSearch } from "../search";
import { session } from "../session";
import { GUTTER, useTheme } from "../theme";
import { openChat, Tile, Unread } from "../threads";
import { arrowIcon, chevronIcon, Glyph, Mark, pinIcon, useScale } from "../ui/glyphs";
import { Menu, MenuItem } from "../ui/menu";
import { ConnNote, Fade, Round, Soft } from "../ui/parts";
import { T } from "../ui/text";

const ANDROID = Platform.OS === "android";
const ROW = 56;
const LEAD = 30;
/** Desktop's words, as many as fit a phone's box. */
const PLACEHOLDER = "Search chats, tasks, docs…";

/** Opens what a row names; what went wrong, or nothing. */
async function open(i: CmdkResult): Promise<string> {
  if (i.url) await follow(i.url);
  else if (i.overview) await follow(i.overview);
  else if (i.resource) {
    const { kind, id, name, ref } = i.resource;
    await follow(i.kind === "widget" ? ref : kind === "doc" ? docTarget(id) : kind === "blob" ? blobTarget(id, name) : `task:${id}`);
  } else if (i.bot !== null) {
    const r = await act({ type: "pairChat", bot: i.bot });
    if (!r.ok) return r.error;
    openChat(r.value.id);
  } else openChat(i.thread ?? i.chat, i.thread === null ? null : i.chat);
  return "";
}

/** The pin a found row can become. */
const pinOfResult = (i: CmdkResult) => (i.overview ? `widget:${i.overview}` : i.kind === "widget" ? i.resource!.ref : i.resource?.kind === "doc" ? `doc:${i.resource.id}` : null);

function Result({ i, q, now, pins }: { i: CmdkResult; q: string; now: number; pins: readonly Pin[] | null }) {
  const scale = useScale();
  const [problem, setProblem] = useState("");
  const [said, setSaid] = useState("");
  const [menu, setMenu] = useState<number | null>(null);
  const pin = pins && pinOfResult(i);
  const on = !!pin && isPinned(pins, pin);
  const working = i.state === "working";
  const time = ago(i.at, now);
  const press = () => {
    Keyboard.dismiss();
    setProblem("");
    void open(i).then(setProblem);
  };
  const change = () => {
    setProblem("");
    void session.pins.change(on ? { do: "remove", item: pin! } : { do: "add", item: pin!, size: NEW_SIZE }).then((why) => (why ? setProblem(why) : setSaid(on ? "Unpinned" : "Pinned to home")));
  };
  useEffect(() => {
    if (!said) return;
    const t = setTimeout(() => setSaid(""), 1500);
    return () => clearTimeout(t);
  }, [said]);
  return (
    <>
      <Pressable
        testID={`result-${i.id}`}
        accessibilityRole="button"
        accessibilityLabel={[i.label, i.hint, working && "Working", i.unread > 0 && `${i.unread} unread`, time].filter(Boolean).join(", ")}
        onPress={press}
        onLongPress={pin ? (e) => (Keyboard.dismiss(), setMenu(e.nativeEvent.pageY + 12)) : undefined}
        accessibilityActions={pin ? [{ name: "pin", label: on ? "Unpin" : "Pin to home" }] : undefined}
        onAccessibilityAction={(e) => e.nativeEvent.actionName === "pin" && change()}
        style={({ pressed }) => [s.row, { minHeight: ROW * scale }, pressed && s.pressed]}
      >
        <View style={[s.lead, { width: LEAD * scale }]}>
          {i.kind === "bot" ? <Tile name={i.label} working={working} size={LEAD} /> : <Glyph icon={i.kind === "overview" ? widgetOf(i.overview!)!.icon : kindIcons[i.kind]} size={20} color="textSecondary" />}
        </View>
        <View style={s.fill}>
          <T size="row" numberOfLines={scale > 1.3 ? 2 : 1}>
            {marked(i.label, q).map((p, n) => (
              <T key={n} size="row" weight={p.hit ? "700" : "400"}>
                {p.text}
              </T>
            ))}
          </T>
          <T size="small" numberOfLines={scale > 1.3 ? 2 : 1} color={problem ? "statusDanger" : "textTertiary"} accessibilityRole={problem ? "alert" : undefined}>
            {problem || said || i.meta}
          </T>
        </View>
        {working && <Mark working />}
        {i.unread > 0 && <Unread n={i.unread} />}
        {!!time && (
          <T size="sub" color="textTertiary">
            {time}
          </T>
        )}
      </Pressable>
      {menu !== null && (
        <Menu label={i.label} at={menu} side="left" onClose={() => setMenu(null)}>
          <MenuItem icon={chevronIcon} label="Open" onPress={press} />
          <MenuItem icon={on ? headerIcons.close : pinIcon} label={on ? "Unpin" : "Pin to home"} onPress={change} />
        </Menu>
      )}
    </>
  );
}

function Filters({ onPick }: { onPick: (f: CmdkFilter) => void }) {
  const theme = useTheme();
  return (
    <ScrollView horizontal showsHorizontalScrollIndicator={false} keyboardShouldPersistTaps="always" style={s.filters} contentContainerStyle={s.filterRow} accessibilityLabel="Search filters">
      {CMDK_FILTERS.map((f) => (
        <Pressable
          key={f.id}
          testID={`filter-${f.id}`}
          accessibilityRole="button"
          accessibilityLabel={f.label}
          accessibilityHint={`Filter to ${f.label.toLowerCase()}`}
          hitSlop={{ top: 4, bottom: 4 }}
          onPress={() => onPick(f.id)}
          style={({ pressed }) => [s.filter, { backgroundColor: theme.surface2 }, pressed && s.pressed]}
        >
          <T size="sub" weight="500" color="textSecondary">
            {f.label}
          </T>
        </Pressable>
      ))}
    </ScrollView>
  );
}

export default function SearchScreen() {
  const theme = useTheme();
  const { ready, server, conn } = useSession();
  const [q, setQ] = useState("");
  const [filter, setFilter] = useState<CmdkFilter | null>(null);
  const { results, says, clear, loading, more } = useSearch(q, filter, useIsFocused());
  const { pins } = usePins(useIsFocused());
  const now = useNow();
  const insets = useSafeAreaInsets();
  const keyboard = useKeyboardShown();
  const input = useRef<ComponentRef<typeof TextInput>>(null);
  const def = filter && CMDK_FILTER_MAP[filter];

  const signedIn = !!server && conn.status !== "unauthorized";
  useEffect(() => {
    if (ready && !signedIn) router.dismissTo("/");
  }, [ready, signedIn]);

  // On Android the keyboard opens only once the page is there.
  useEffect(() => {
    const t = setTimeout(() => input.current?.focus(), 150);
    return () => clearTimeout(t);
  }, []);

  /** A known prefix, typed or pasted, becomes the filter; the words after it stay. */
  const type = (text: string) => {
    const hit = readTyped(text);
    if (hit && (filter === null || readTyped(q) === null)) {
      setFilter(hit.filter);
      setQ(hit.rest);
    } else setQ(text);
  };
  const pick = useCallback((f: CmdkFilter | null) => {
    setFilter(f);
    input.current?.focus();
  }, []);

  if (!ready || !signedIn) return null;

  const box = (
    <View style={s.boxLine}>
      <View style={[s.box, ANDROID ? { backgroundColor: theme.surface3 } : { backgroundColor: theme.surface1, borderColor: theme.borderColor, borderWidth: StyleSheet.hairlineWidth }]}>
        {ANDROID ? (
          <Pressable accessibilityRole="button" accessibilityLabel="Back" onPress={back} style={({ pressed }) => [s.icon, pressed && s.pressed]}>
            <Glyph icon={arrowIcon} size={20} color="textPrimary" />
          </Pressable>
        ) : (
          <View style={s.icon}>
            <Glyph icon={actionIcons.search} size={20} color="textPrimary" />
          </View>
        )}
        {def && (
          <Pressable testID="filter" accessibilityRole="button" accessibilityLabel={`Remove ${def.label} filter`} hitSlop={6} onPress={() => pick(null)} style={({ pressed }) => [s.pill, { backgroundColor: theme.accentBlueBg }, pressed && s.pressed]}>
            <T weight="600" color="accentBlue" maxFontSizeMultiplier={1.6}>
              {def.label}
            </T>
            <Glyph icon={headerIcons.close} size={13} color="accentBlue" />
          </Pressable>
        )}
        <TextInput
          ref={input}
          testID="search-input"
          accessibilityLabel="Search"
          placeholder={def ? def.placeholder : PLACEHOLDER}
          placeholderTextColor={theme.textTertiary}
          selectionColor={theme.accentBlue}
          value={q}
          onChangeText={type}
          onKeyPress={(e) => {
            if (e.nativeEvent.key === "Backspace" && q === "" && filter) setFilter(null);
          }}
          onSubmitEditing={() => {
            if (results[0]?.url) void follow(results[0].url);
          }}
          autoCapitalize="none"
          autoCorrect={false}
          returnKeyType="search"
          maxFontSizeMultiplier={2}
          style={[s.input, { color: theme.textPrimary }]}
        />
        {q !== "" && (
          <Pressable accessibilityRole="button" accessibilityLabel="Clear text" onPress={() => (setQ(""), input.current?.focus())} style={({ pressed }) => [s.icon, pressed && s.pressed]}>
            <Glyph icon={headerIcons.close} size={ANDROID ? 20 : 16} color={ANDROID ? "textPrimary" : "textSecondary"} />
          </Pressable>
        )}
      </View>
      {!ANDROID && <Round icon={headerIcons.close} label="Close search" onPress={back} />}
    </View>
  );
  const filters = filter === null && <Filters onPick={pick} />;

  return (
    <KeyboardAvoidingView behavior="padding" style={[s.fill, { paddingTop: insets.top }]}>
      {ANDROID && (
        <View style={s.top}>
          {box}
          {filters}
        </View>
      )}
      <ConnNote conn={conn} onRetry={session.retry} />
      <View style={s.fill}>
        <FlatList
          testID="results"
          data={results}
          keyExtractor={(i) => i.id}
          renderItem={({ item }) => <Result i={item} q={q} now={now} pins={pins} />}
          accessibilityState={{ busy: loading }}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="on-drag"
          contentContainerStyle={[s.list, ANDROID && { paddingBottom: (keyboard ? 0 : insets.bottom) + 16 }, !results.length && s.grow]}
          onEndReached={more}
          onEndReachedThreshold={0.6}
          ListEmptyComponent={
            <View style={s.empty}>
              {says.map((line) => (
                <T key={line} color="textSecondary" accessibilityLiveRegion="polite" style={s.center}>
                  {line}
                </T>
              ))}
              {clear && <Soft label={CMDK_WORDS.clearFilter} onPress={() => pick(null)} />}
            </View>
          }
          ListFooterComponent={
            results.length && says.length ? (
              <View style={s.foot}>
                {says.map((line) => (
                  <T key={line} size="sub" color="textTertiary" style={s.center}>
                    {line}
                  </T>
                ))}
              </View>
            ) : undefined
          }
        />
        <Fade />
        {!ANDROID && <Fade bottom />}
      </View>
      {!ANDROID && (
        <View style={{ paddingBottom: keyboard ? 8 : Math.max(insets.bottom, 8) }}>
          {filters}
          {box}
        </View>
      )}
    </KeyboardAvoidingView>
  );
}

const s = StyleSheet.create({
  fill: { flex: 1 },
  grow: { flexGrow: 1 },
  center: { textAlign: "center" },
  pressed: { opacity: 0.6 },
  top: { paddingTop: 8 },
  boxLine: { flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 12 },
  box: { flex: 1, flexDirection: "row", alignItems: "center", minHeight: ANDROID ? 56 : 52, borderRadius: 28, paddingHorizontal: 6 },
  icon: { minWidth: controlHeight.touch, minHeight: controlHeight.touch, alignItems: "center", justifyContent: "center" },
  pill: { flexDirection: "row", alignItems: "center", gap: 8, borderRadius: 18, paddingHorizontal: 12, minHeight: 32, marginRight: 10 },
  input: { flex: 1, fontSize: 17, paddingVertical: 10 },
  filters: { flexGrow: 0, flexShrink: 0 },
  filterRow: { gap: 6, paddingHorizontal: 12, paddingVertical: 10 },
  filter: { minHeight: 36, borderRadius: 18, paddingHorizontal: 11, alignItems: "center", justifyContent: "center" },
  list: { paddingVertical: 8 },
  row: { flexDirection: "row", alignItems: "center", gap: 10, paddingHorizontal: GUTTER, paddingVertical: 6 },
  lead: { alignItems: "center", marginRight: 3 },
  empty: { flex: 1, alignItems: "center", justifyContent: "center", gap: 14, padding: 32 },
  foot: { paddingHorizontal: GUTTER, paddingVertical: 12, gap: 8 },
});
