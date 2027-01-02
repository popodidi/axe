import { actionIcons } from "@axe-os/tokens";
import { useIsFocused, useNavigation } from "expo-router";
import { useNavigationState } from "expo-router/react-navigation";
import { useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import Animated, { useAnimatedStyle } from "react-native-reanimated";
import { BackHandler, I18nManager, Keyboard, KeyboardAvoidingView, Platform, StyleSheet, useWindowDimensions, View } from "react-native";
import { GestureDetector, useCompetingGestures, usePanGesture, useTapGesture } from "react-native-gesture-handler";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { back, previousChat } from "./back";
import { columns, DEFAULT, MIN, page, statusControls, type Column, type Split } from "./columns";
import { Handle, useDivider, type Divider } from "./divider";
import { Home } from "./home";
import { useAttended, useView } from "./hooks";
import { Choose, Division, EditorFocus, Pane, SideSearch, ToggleThreads, useRTLStatusBar, type Choice } from "./pane";
import { openSearch } from "./search";
import { session } from "./session";
import { chatFrame, useReducedMotion, useThreadLayer } from "./thread-motion";
import { useTheme } from "./theme";
import { ThreadList } from "./thread-list";
import { store } from "./store";
import { Dot } from "./ui/glyphs";
import { Round } from "./ui/parts";

/** Keep lists and editors mounted once seen. In particular a resize never changes the route. */
function Slot({ column, children, inactive, layer, resize, aboveList }: {
  column?: Column;
  children: ReactNode;
  inactive?: boolean;
  layer?: ReturnType<typeof useThreadLayer>;
  resize?: ReturnType<typeof useAnimatedStyle<ReturnType<typeof chatFrame>>>;
  aboveList?: boolean;
}) {
  const theme = useTheme();
  const [seen, setSeen] = useState(false);
  if (column && !seen) setSeen(true);
  if (!seen && !column) return null;
  const position = column && { start: column.left, width: column.width };
  return (
    <Pane.Provider value={column}>
      <Animated.View
        pointerEvents={inactive ? "none" : "auto"}
        accessibilityElementsHidden={inactive}
        importantForAccessibility={inactive ? "no-hide-descendants" : "auto"}
        style={[s.slot, column ? resize ?? position : s.hidden, aboveList && s.front]}
      >
        <Animated.View style={[s.fill, { backgroundColor: theme.bg }, column && layer?.style]}>
          {children}
        </Animated.View>
      </Animated.View>
    </Pane.Provider>
  );
}

function preference(name: keyof Split) {
  const n = Number(store.read("width." + name));
  return Number.isFinite(n) && n > 0 && (name === "list" || n < 1) ? n : DEFAULT[name];
}

/** Each wide choice replaces the previous one. Reuse a parent already on the stack. */
function useSelection(parent: number | null, inPlace: boolean, focused: boolean, dismiss?: (toChat: () => void) => void) {
  // Replace all the params together: a jump, a new bot or a draft root belongs to one choice.
  const navigation = useNavigation();
  const previous = useNavigationState((stack) => previousChat(stack, parent));
  const local = !!dismiss || (inPlace && !previous);
  const choose = useCallback((params?: Choice) => {
    navigation.dispatch({ type: "REPLACE_PARAMS", payload: { params: params ? { ...params, inline: "1" } : {} } });
  }, [navigation]);
  const toChat = useCallback(() => {
    if (previous || !inPlace) back();
    else choose(parent ? { id: String(parent) } : undefined);
  }, [previous, inPlace, choose, parent]);
  const leave = useCallback(() => {
    if (dismiss) dismiss(toChat);
    else toChat();
  }, [toChat, dismiss]);

  // A choice made in place has no stack entry for Android Back or the iOS edge swipe.
  useEffect(() => {
    if (!focused || !local) return;
    // On a cold link the router installs its own handler later in this commit.
    let active = true;
    let sub: ReturnType<typeof BackHandler.addEventListener> | undefined;
    void Promise.resolve().then(() => {
      if (active) sub = BackHandler.addEventListener("hardwareBackPress", () => {
        leave();
        return true;
      });
    });
    return () => { active = false; sub?.remove(); };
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
  const exit = useCallback(() => {
    Keyboard.dismiss();
    // Unfolding can put a pushed parent and its thread on the same page.
    const stack = navigation.getState();
    if (stack?.routes[stack.index].name === "index") choose();
    else if (previous && stack?.routes[stack.index - 1].name === "index") {
      navigation.dispatch({ type: "REPLACE_PARAMS", source: previous, payload: { params: {} } });
      back();
    } else if (previous) navigation.dispatch({ type: "POP", payload: { count: 2 } });
    else back();
  }, [navigation, previous, choose]);
  return { choose, toChat, leave, edge, exit };
}

function ThreadsButton({ id, showing, toggle }: { id: number; showing: boolean; toggle: () => void }) {
  const summary = useView({ kind: "chats.summary" });
  const unread = summary?.chats.find((chat) => chat.id === id)?.thread_summary?.unread ?? 0;
  // Recognize each tap natively, even while React is mounting a long list.
  // Round still handles accessibility activation and keyboard input.
  const tap = useTapGesture({ disableReanimated: true, onActivate: toggle });
  return (
    <View>
      <Round icon={actionIcons.thread} label={unread ? `Threads, ${unread} unread` : "Threads"}
        expanded={showing} onPress={toggle} />
      {unread > 0 && <View pointerEvents="none" style={s.dot}><Dot color="accentBlue" size={7} /></View>}
      <GestureDetector gesture={tap}>
        <View accessible={false} style={StyleSheet.absoluteFill} />
      </GestureDetector>
    </View>
  );
}

export function Panes({ id, parent, home, inline, conversation }: {
  home: boolean;
  inline: boolean;
  id: number | null;
  parent: number | null;
  conversation: (above: boolean, visible: boolean, onBack?: () => void, picked?: number, chatBack?: (() => void) | null) => ReactNode;
}) {
  const { width, height } = useWindowDimensions();
  const { left, right, bottom } = useSafeAreaInsets();
  const fold = useContext(Division);
  const focused = useIsFocused();
  const attended = useAttended() && focused;
  // One list and at most one pick above the route. Resizing only moves their slots.
  const [browse, setBrowse] = useState<"list" | number>();
  const showing = browse === "list";
  const picked = typeof browse === "number" ? browse : undefined;
  const [editing, setEditing] = useState<number | null>(null);
  const [hover, setHover] = useState<keyof Split>();
  const [drag, setDrag] = useState<Partial<Split>>({});
  const [saved, setSaved] = useState(() => ({ list: preference("list"), thread: preference("thread") }));
  useEffect(() => {
    if (focused) setSaved({ list: preference("list"), thread: preference("thread") });
  }, [focused]);
  const room = width - left - right;
  const chatId = parent ?? id;
  const rtlStrip = useRTLStatusBar();
  const origin = rtlStrip ? right : left;
  const single = columns(origin, room, false, { ...saved, ...drag }, fold);
  const pair = columns(origin, room, true, { ...saved, ...drag }, fold);
  const wide = !!pair.replies;
  const expanded = wide ? !!parent || !!browse : showing;
  const routeThread = wide && parent && !browse ? "route" : undefined;
  // Keep the original params (including a draft root) while its route is leaving.
  const lastThread = useRef<typeof conversation | undefined>(undefined);
  useLayoutEffect(() => {
    if (parent) lastThread.current = conversation;
  }, [parent, conversation]);
  const geometry = JSON.stringify([width, height, left, right, fold, saved, drag, chatId, focused]);
  const reduced = useReducedMotion();
  const distance = (pair.replies ?? pair.chat).width;
  const sheet = useThreadLayer(browse || routeThread !== undefined ? true : undefined, geometry, reduced, distance);
  const detail = useThreadLayer<number | "route">(picked ?? routeThread, geometry, reduced, distance);
  const splitChat = !!parent || !!sheet.value;
  const { list, chat, replies, listMax, threadMax } = splitChat ? pair : single;
  const rail = list ?? (id === null ? chat : undefined);
  // A chat always occupies the same slot, even when it becomes the parent.
  const controls = statusControls(fold, width, height - bottom, right, !!chatId);
  const target = replies ?? chat;
  const primary = browse ? !!replies : !parent || !!replies || editing === parent;
  const main = id !== null && primary ? chat : undefined;
  const side = parent && (browse ? picked === id : !primary || replies) ? target : undefined;
  const chatSlot = main ?? (!parent && sheet.moving ? target : undefined);
  // Keep the animated width attached at both endpoints. Switching a static
  // width on the navigation commit would expose the destination for a frame.
  const resize = wide && !reduced;
  const slide = resize && sheet.moving;
  const { progress } = sheet;
  const chatSize = useAnimatedStyle(() => chatFrame(single.chat, pair.chat, progress.value));
  const listSize = useAnimatedStyle(() => ({
    start: origin,
    width: chatFrame(single.chat, pair.chat, progress.value).start - origin,
  }));
  const changingList = resize && list && single.chat.left !== pair.chat.left;
  const direction = I18nManager.isRTL ? -1 : 1;
  const listDivider = useAnimatedStyle(() => ({
    transform: [{ translateX: direction * (chatFrame(single.chat, pair.chat, progress.value).start - chat.left) }],
  }));
  const selected = detail.value;
  const pickingSide = selected === "route" || (selected !== undefined && selected === id);
  const paintedSide = side ?? (pickingSide || (parent && sheet.moving) ? target : undefined);
  const viewing = main ? chatId ?? 0 : 0;
  const current = side ? id ?? 0 : picked ?? 0;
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
  const physical = (x: number) => rtlStrip ? width - x : x;
  const bots: Divider = { label: "Bots list width", x: physical(chat.left), size: list?.width ?? 0, max: listMax, change: (n, keep) => change("list", n, keep) };
  const thread: Divider = { label: "Thread width", x: physical(replies?.left ?? 0), size: replies?.width ?? 0, max: threadMax, right: true, change: (n, keep) => change("thread", n, keep) };

  // On folding, an inline thread still belongs to this page. New chats use the phone stack.
  const split = !!list || (id !== null && room >= 2 * MIN) || (!!parent && inline);
  const inPlace = id !== null && (home || (!!parent && (inline || !!replies)));
  const dismiss = useCallback((toChat: () => void) => {
    Keyboard.dismiss();
    if (wide && parent && showing) toChat();
    setBrowse((value) => typeof value === "number" || (wide && parent && !value) ? "list" : undefined);
  }, [wide, parent, showing]);
  const pop = browse || (wide && parent) ? dismiss : undefined;
  const { choose: select, leave, edge, toChat, exit } = useSelection(parent, inPlace, focused, pop);
  const toggleThreads = useCallback(() => {
    Keyboard.dismiss();
    if (wide && parent) {
      toChat();
      setBrowse(undefined);
    } else {
      setBrowse((value) => (wide ? !!value : value === "list") ? undefined : "list");
    }
  }, [wide, parent, toChat]);
  const allThreads = useCallback(() => {
    Keyboard.dismiss();
    setBrowse("list");
  }, []);
  const chatBack = wide ? (list ? null : () => {
    if (home) setBrowse(undefined);
    exit();
  }) : undefined;
  const choose = useCallback((params: Choice) => {
    setBrowse(undefined);
    select(params);
  }, [select]);
  const gestures = useCompetingGestures(useDivider(bots), useDivider(sheet.moving ? { ...thread, max: 0 } : thread), edge);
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
          <Choose.Provider value={split || browse ? choose : undefined}>
            <Slot column={rail} resize={changingList ? listSize : undefined}><Home selected={list ? id ?? 0 : undefined} visible={!!rail} /></Slot>
            {/* A thread opened with the keyboard already up misses the show event. */}
            <ToggleThreads.Provider value={allThreads}>
              <KeyboardAvoidingView behavior="padding" style={s.fill} pointerEvents="box-none">
                <View style={s.fill} pointerEvents="box-none">
                  <Slot column={chatSlot} resize={resize ? chatSize : undefined} inactive={!main}>
                    <EditorFocus.Provider value={(on) => setEditing(on ? chatId : null)}>
                      {id !== null && conversation(!!parent, !!main && attended, browse ? undefined : !parent ? leave : replies ? undefined : Keyboard.dismiss, undefined, chatBack)}
                    </EditorFocus.Provider>
                  </Slot>
                  <Slot column={paintedSide} inactive={!side} aboveList={pickingSide} layer={pickingSide ? (slide ? sheet : detail) : undefined}>
                    {parent ? conversation(false, !!side && attended, leave) : pickingSide && lastThread.current?.(false, false, leave)}
                  </Slot>
                  {sheet.value && chatId && (browse || (sheet.moving && !pickingSide)) && (
                    <Slot column={target} inactive={!showing} layer={sheet}>
                      <ThreadList inline id={chatId} onBack={leave} onPick={(thread) => { Keyboard.dismiss(); setBrowse(thread); }} />
                    </Slot>
                  )}
                  {typeof selected === "number" && selected !== id && (
                    <Slot column={target} inactive={!picked} layer={slide ? sheet : detail}>
                      {conversation(false, !!picked && !!target && attended, leave, selected)}
                    </Slot>
                  )}
                </View>
              </KeyboardAvoidingView>
            </ToggleThreads.Provider>
          </Choose.Provider>
        </SideSearch.Provider>
        {controls && focused && (
          <View style={[s.controls, { top: controls.top }, I18nManager.isRTL ? { start: controls.right } : { end: controls.right }]}>
            {!!chatId && <ThreadsButton id={chatId} showing={expanded} toggle={toggleThreads} />}
            <Round icon={actionIcons.search} label="Search" onPress={openSearch} />
          </View>
        )}
        <Animated.View pointerEvents="box-none" style={[StyleSheet.absoluteFill, changingList && listDivider]}>
          <Handle divider={bots} active={!!drag.list || hover === "list"} />
        </Animated.View>
        <Animated.View pointerEvents="box-none" style={[StyleSheet.absoluteFill, sheet.style]}
          accessibilityElementsHidden={!parent && !browse} importantForAccessibility={!parent && !browse ? "no-hide-descendants" : "auto"}>
          <Handle divider={thread} active={!!drag.thread || hover === "thread"} />
        </Animated.View>
      </View>
    </GestureDetector>
  );
}

const s = StyleSheet.create({
  fill: { flex: 1 },
  front: { zIndex: 1 },
  slot: { position: "absolute", top: 0, bottom: 0, overflow: "hidden" },
  controls: { position: "absolute", gap: 8 },
  dot: { position: "absolute", top: 6, right: 6 },
  hidden: { display: "none" },
});
