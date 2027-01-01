import { actionIcons } from "@axe-os/tokens";
import { router, useIsFocused, useNavigation } from "expo-router";
import { useNavigationState } from "expo-router/react-navigation";
import { useCallback, useContext, useEffect, useState, type ReactNode } from "react";
import { BackHandler, I18nManager, Keyboard, KeyboardAvoidingView, Platform, StyleSheet, useWindowDimensions, View } from "react-native";
import { GestureDetector, useCompetingGestures, usePanGesture } from "react-native-gesture-handler";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { back, previousChat } from "./back";
import { columns, DEFAULT, MIN, page, statusControls, STATUS_SIZE, type Column, type Split } from "./columns";
import { Handle, useDivider, type Divider } from "./divider";
import { Home } from "./home";
import { useAttended, useView } from "./hooks";
import { Choose, Division, EditorFocus, Pane, SideSearch, useRTLStatusBar, type Choice } from "./pane";
import { openSearch } from "./search";
import { session } from "./session";
import { store } from "./store";
import { Dot } from "./ui/glyphs";
import { Round } from "./ui/parts";

/** Keep lists and editors mounted once seen. In particular a resize never changes the route. */
function Slot({ column, children }: { column?: Column; children: ReactNode }) {
  const rtlStrip = useRTLStatusBar();
  const [seen, setSeen] = useState(false);
  if (column && !seen) setSeen(true);
  if (!seen && !column) return null;
  return (
    <Pane.Provider value={column}>
      <View style={[s.slot, column && rtlStrip ? { end: column.left, width: column.width } : column ?? s.hidden]}>{children}</View>
    </Pane.Provider>
  );
}

function preference(name: keyof Split) {
  const n = Number(store.read("width." + name));
  return Number.isFinite(n) && n > 0 && (name === "list" || n < 1) ? n : DEFAULT[name];
}

/** Each wide choice replaces the previous one. Back visits just its parent, then the list. */
function useSelection(parent: number | null, inPlace: boolean, focused: boolean) {
  // Replace all the params together: a jump, a new bot or a draft root belongs to one choice.
  const navigation = useNavigation();
  const previous = useNavigationState((stack) => previousChat(stack, parent));
  const local = inPlace && !previous;
  const choose = useCallback((params?: Choice) => {
    navigation.dispatch({ type: "REPLACE_PARAMS", payload: { params: params ? { ...params, inline: "1" } : {} } });
  }, [navigation]);
  const leave = useCallback(() => {
    if (local) choose(parent ? { id: String(parent) } : undefined);
    else back();
  }, [local, choose, parent]);

  // A choice made in place has no stack entry for Android Back or the iOS edge swipe.
  useEffect(() => {
    if (!focused || !local) return;
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      leave();
      return true;
    });
    return () => sub.remove();
  }, [focused, local, leave]);
  useEffect(() => {
    if (Platform.OS === "ios") navigation.setOptions({ gestureEnabled: !local });
  }, [local, navigation]);
  const edge = usePanGesture({
    enabled: local && Platform.OS === "ios",
    disableReanimated: true,
    hitSlop: { left: 0, width: 24 },
    activeOffsetX: 12,
    failOffsetY: [-12, 12],
    onDeactivate: ({ canceled, translationX, velocityX }) => {
      if (!canceled && (translationX > 80 || velocityX > 600)) leave();
    },
  });
  return { choose, leave, edge };
}

function ThreadsButton({ id }: { id: number }) {
  const summary = useView({ kind: "chats.summary" });
  const unread = summary?.chats.find((chat) => chat.id === id)?.thread_summary?.unread ?? 0;
  return (
    <View>
      <Round size={STATUS_SIZE} icon={actionIcons.thread} label={unread ? `Threads, ${unread} unread` : "Threads"}
        onPress={() => router.push({ pathname: "/threads/[id]", params: { id } })} />
      {unread > 0 && <View pointerEvents="none" style={s.dot}><Dot color="accentBlue" size={7} /></View>}
    </View>
  );
}

export function Panes({ id, parent, home, inline, conversation }: {
  home: boolean;
  inline: boolean;
  id: number | null;
  parent: number | null;
  conversation: (above: boolean, visible: boolean, onBack?: () => void) => ReactNode;
}) {
  const { width, height } = useWindowDimensions();
  const { left, right, bottom } = useSafeAreaInsets();
  const fold = useContext(Division);
  const focused = useIsFocused();
  const attended = useAttended() && focused;
  const [editing, setEditing] = useState<number | null>(null);
  const [hover, setHover] = useState<keyof Split>();
  const [drag, setDrag] = useState<Partial<Split>>({});
  const [saved, setSaved] = useState(() => ({ list: preference("list"), thread: preference("thread") }));
  useEffect(() => {
    if (focused) setSaved({ list: preference("list"), thread: preference("thread") });
  }, [focused]);
  const { list, chat, replies, listMax, threadMax } = columns(left, width - left - right, !!parent, { ...saved, ...drag }, fold);
  const rail = list ?? (id === null ? chat : undefined);
  // A chat always occupies the same slot, even when it becomes the parent.
  const chatId = parent ?? id;
  const controls = statusControls(fold, width, height - bottom, right);
  const main = id !== null && (!parent || replies || editing === parent) ? chat : undefined;
  const side = parent ? replies ?? (main ? undefined : chat) : undefined;
  const viewing = main ? chatId ?? 0 : 0;
  const current = side ? id ?? 0 : 0;
  useEffect(() => {
    if (!attended) return;
    session.hub.setViewing([viewing, current].filter(Boolean));
    return () => session.hub.setViewing([]);
  }, [attended, viewing, current]);

  const change = (name: keyof Split, size: number | null, save: boolean) => {
    const value = size === null ? DEFAULT[name] : name === "thread" ? size / (threadMax + MIN) : size;
    setDrag(save || size === null ? {} : { [name]: value });
    if (save) {
      store.write("width." + name, String(value));
      setSaved({ ...saved, [name]: value });
    }
  };
  const bots: Divider = { label: "Bots list width", x: chat.left, size: list?.width ?? 0, max: listMax, change: (n, keep) => change("list", n, keep) };
  const thread: Divider = { label: "Thread width", x: replies?.left ?? 0, size: replies?.width ?? 0, max: threadMax, right: true, change: (n, keep) => change("thread", n, keep) };

  // On folding, an inline thread still belongs to this page. New chats use the phone stack.
  const split = !!list || (id !== null && width - left - right >= 2 * MIN) || (!!parent && inline);
  const inPlace = id !== null && (home || (!!parent && (inline || !!replies)));
  const { choose, leave, edge } = useSelection(parent, inPlace, focused);
  const gestures = useCompetingGestures(useDivider(bots), useDivider(thread), edge);
  const over = (x: number, d: Divider) => d.max && Math.abs(x - d.x) <= 22;
  return (
    <GestureDetector gesture={gestures}>
      <View
        style={[s.fill, fold && fold.width > fold.height && page(width, height, fold)]}
        onPointerMove={({ nativeEvent: { pointerType, pageX } }) => {
          if (pointerType === "mouse") setHover(over(pageX, bots) ? "list" : over(pageX, thread) ? "thread" : undefined);
        }}
        onPointerLeave={() => setHover(undefined)}
      >
        <SideSearch.Provider value={!!controls}>
          <Choose.Provider value={split ? choose : undefined}>
            <Slot column={rail}><Home selected={list ? id ?? 0 : undefined} visible={!!rail} /></Slot>
            {/* A thread opened with the keyboard already up misses the show event. */}
            <KeyboardAvoidingView behavior="padding" style={s.fill} pointerEvents="box-none">
              <View style={s.fill} pointerEvents="box-none">
                <Slot column={main}>
                  <EditorFocus.Provider value={(on) => setEditing(on ? chatId : null)}>
                    {id !== null && conversation(!!parent, !!main && attended, !parent ? leave : replies ? undefined : Keyboard.dismiss)}
                  </EditorFocus.Provider>
                </Slot>
                <Slot column={side}>{!!parent && conversation(false, !!side && attended, leave)}</Slot>
              </View>
            </KeyboardAvoidingView>
          </Choose.Provider>
        </SideSearch.Provider>
        {controls && focused && (
          <View style={[s.controls, { top: controls.top }, I18nManager.isRTL ? { start: controls.right } : { end: controls.right }]}>
            {!!chatId ? (
              <ThreadsButton id={chatId} />
            ) : (
              <View accessible={false} pointerEvents="none" style={{ height: STATUS_SIZE }} />
            )}
            <Round size={STATUS_SIZE} icon={actionIcons.search} label="Search" onPress={openSearch} />
          </View>
        )}
        <Handle divider={bots} active={!!drag.list || hover === "list"} />
        <Handle divider={thread} active={!!drag.thread || hover === "thread"} />
      </View>
    </GestureDetector>
  );
}

const s = StyleSheet.create({
  fill: { flex: 1 },
  slot: { position: "absolute", top: 0, bottom: 0, overflow: "hidden" },
  controls: { position: "absolute", gap: 8 },
  dot: { position: "absolute", top: 6, right: 6 },
  hidden: { display: "none" },
});
