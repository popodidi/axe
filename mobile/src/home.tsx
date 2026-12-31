/** Desktop's chat list (chat-rail.tsx): the same rows, order and words, from client-core. */
import { actionIcons, colors, controlHeight, kindIcons } from "@axe-os/tokens";
import { unchatted, type Chat } from "@axe-os/api-types";
import { ago, chatRailItems, chatSubtitle, type ChatRailItem } from "@axe-os/client-core";
import { router, useIsFocused } from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { BackHandler, FlatList, Platform, Pressable, StyleSheet, View } from "react-native";
import { SafeAreaView, useSafeAreaInsets } from "react-native-safe-area-context";
import { Connect } from "./connect";
import { useAttended, useInlineThreads, useNotSent, useNow, usePins, useSession, useView } from "./hooks";
import { session } from "./session";
import { openBots } from "./links";
import { openSearch } from "./search";
import { GUTTER, useTheme } from "./theme";
import { AllThreadsRow, GAP, openChat, openNewChat, ThreadRow, TILE, Tile, Unread } from "./threads";
import { HomePins } from "./tiles/home-pins";
import { composeIcon, Dot, Glyph, Mark, useScale } from "./ui/glyphs";
import { Action, ConnNote, connLabel, Fade, Notice } from "./ui/parts";
import { T } from "./ui/text";

const ROW = 60;
/** The height of the bar that floats over the end of the list. */
const BAR = 54;

/** Which chats show their threads; kept while the app runs. */
const opened = new Set<number>();

function Threads({ parent, total, known, now }: { parent: number; total: number; known: Chat[]; now: number }) {
  const threads = useInlineThreads(parent, known);
  const inset = GUTTER + TILE * useScale() + GAP;
  return (
    <>
      {threads.map((t) => (
        <ThreadRow key={t.id} t={t} now={now} inset={inset} manage onPress={() => openChat(t.id, parent)} />
      ))}
      <AllThreadsRow count={Math.max(total, threads.length)} inset={inset} onPress={() => router.push({ pathname: "/threads/[id]", params: { id: parent } })} />
    </>
  );
}

function ChatRow({ item, chats, now }: { item: ChatRailItem; chats: Chat[]; now: number }) {
  const [open, setOpen] = useState(item.chatId !== null && opened.has(item.chatId));
  const scale = useScale();
  const { chatId, bot } = item;
  const hasThreads = chatId !== null && item.threadTotal > 0;
  const expanded = open && hasThreads;
  const unread = item.unread + (expanded ? 0 : item.threadUnread);
  const working = item.state === "working" || item.threadWorking > 0;
  const time = bot !== null ? "New" : ago(item.at, now);
  const known = useMemo(() => (expanded ? chats.filter((c) => c.parent_chat_id === chatId) : []), [expanded, chats, chatId]);

  const written = useMemo(() => (chatId === null ? [] : [chatId, ...chats.filter((c) => c.parent_chat_id === chatId).map((c) => c.id)]), [chats, chatId]);
  const notSent = useNotSent(written);

  const press = () => {
    if (chatId !== null) openChat(chatId);
    else if (bot !== null) openNewChat(bot);
  };
  const toggle = () => {
    if (chatId === null) return;
    if (open) opened.delete(chatId);
    else opened.add(chatId);
    setOpen(!open);
  };

  if (item.readOnly)
    return (
      <Pressable testID={`chat-${item.id}`} accessibilityRole="button" accessibilityLabel={`${item.label.replace("↔", "and")}, read-only, ${time}`} onPress={press} style={({ pressed }) => [s.thread, { minHeight: controlHeight.touch * scale }, pressed && s.pressed]}>
        <View style={[s.eye, { width: TILE * scale }]}>
          <Glyph icon={kindIcons.readonly} size={19} />
        </View>
        <T size="body" numberOfLines={1} color="textSecondary" style={[s.shrink, { marginLeft: GAP - 8 }]}>
          {item.label}
        </T>
        <T size="sub" color="textTertiary">
          {time}
        </T>
      </Pressable>
    );

  const subtitle = notSent ? `${notSent} ${notSent === 1 ? "message" : "messages"} not sent yet` : chatSubtitle(item);
  return (
    <View>
      <View style={[s.chat, { minHeight: ROW * scale }]}>
        <Pressable
          testID={`chat-${item.id}`}
          accessibilityRole="button"
          accessibilityLabel={[item.label, subtitle, unread > 0 && `${unread} unread`, time].filter(Boolean).join(", ")}
          onPress={press}
          style={({ pressed }) => [s.main, pressed && s.pressed]}
        >
          <Tile name={item.label} working={working} />
          <View style={s.fill}>
            <T size="row" numberOfLines={1} weight={unread > 0 ? "600" : "500"} color={unread > 0 ? "textPrimary" : "textSecondary"}>
              {item.label}
            </T>
            <T size="sub" numberOfLines={1} color="textTertiary">
              {subtitle}
            </T>
          </View>
          <View style={s.side}>
            {unread > 0 ? <Unread n={unread} /> : working ? <Mark working /> : null}
            <T size="sub" color="textTertiary">
              {time}
            </T>
          </View>
        </Pressable>
        {hasThreads && (
          <Pressable
            testID={`expand-${item.id}`}
            accessibilityRole="button"
            accessibilityLabel={`${expanded ? "Hide" : "Show"} threads of ${item.label}`}
            accessibilityState={{ expanded }}
            onPress={toggle}
            style={({ pressed }) => [s.expand, pressed && s.pressed]}
          >
            <Glyph icon={actionIcons.chevronDown} color="textSecondary" rotate={expanded ? undefined : "-90deg"} />
          </Pressable>
        )}
      </View>
      {expanded && <Threads parent={chatId} total={item.threadTotal} known={known} now={now} />}
    </View>
  );
}

/** The pins' first answer is waited for this long, so that the chats need not jump down. */
const PINS_MS = 600;

type Line = { key: string; item: ChatRailItem } | { key: "read-only"; count: number };

export function Home() {
  const theme = useTheme();
  const { bottom } = useSafeAreaInsets();
  const bar = BAR * useScale(1.4);
  const under = Math.max(bottom, 12);
  const { conn, server } = useSession();
  const [signIn, setSignIn] = useState(false);
  const now = useNow();
  const chats = useView({ kind: "chats.summary" });
  const bots = useView({ kind: "bots.list" });
  const me = conn.principal;
  const focused = useIsFocused();
  const inSight = useAttended() && focused;
  const { pins, loading: asking } = usePins(inSight);
  const [late, setLate] = useState(false);
  useEffect(() => {
    if (!asking) return setLate(false);
    const t = setTimeout(() => setLate(true), PINS_MS);
    return () => clearTimeout(t);
  }, [asking]);
  const list = useRef<FlatList<Line>>(null);
  /** The pins are scrolled away, up to the chats' own title. */
  const [past, setPast] = useState(false);
  const chatsAt = useRef(0);
  const [arranging, setArranging] = useState(false);
  const [holding, setHolding] = useState(false);
  const some = !!pins?.length;
  useEffect(() => {
    if (!arranging) return;
    if (!focused || !some) return setArranging(false);
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      setArranging(false);
      return true;
    });
    return () => sub.remove();
  }, [arranging, focused, some]);
  const arrange = useCallback((on: boolean) => setArranging(on), []);

  const { lines, count } = useMemo(() => {
    const all = chats?.chats ?? [];
    const items = chatRailItems(all, me, chats?.status === "ready" ? unchatted(bots?.bots ?? [], all, me) : []);
    const readOnly = items.filter((i) => i.readOnly);
    const mine = items.filter((i) => !i.readOnly);
    const lines: Line[] = mine.map((item) => ({ key: item.id, item }));
    if (readOnly.length) lines.push({ key: "read-only", count: readOnly.length }, ...readOnly.map((item) => ({ key: item.id, item })));
    return { lines, count: mine.length };
  }, [chats, bots, me]);

  if (conn.status === "unauthorized") {
    if (signIn) return <Connect address={server?.url} onDone={() => setSignIn(false)} />;
    return (
      <SafeAreaView style={s.fill}>
        <Notice title={`You are signed out of ${conn.host}`} detail="The server no longer accepts this phone's API key. Sign in again with a new one.">
          <Action label="Sign in again" onPress={() => setSignIn(true)} />
        </Notice>
      </SafeAreaView>
    );
  }

  const { dot, label } = connLabel(conn);
  const loading = !chats || chats.status === "loading" || chats.status === "idle";
  const waits = asking && !late && conn.status !== "offline";
  const top = !!pins && !past;
  const heading = (
    <>
      <T size="title" weight="700" accessibilityRole="header" maxFontSizeMultiplier={1.4} style={!!pins && s.chatsWord}>
        Chats
      </T>
      {count > 0 && (
        <T size="body" color="textTertiary" maxFontSizeMultiplier={1.6}>
          {count}
        </T>
      )}
    </>
  );
  const ground = [s.ground, { backgroundColor: Platform.OS === "android" ? theme.surface3 : theme.surface1, borderColor: theme.borderColor }];
  const status = conn.status !== "connected" && <Dot color={dot} />;
  return (
    <SafeAreaView style={s.fill} edges={["top", "left", "right"]}>
      <View style={s.bar}>
        {top ? (
          <Pressable accessibilityRole="button" accessibilityLabel={`Server ${conn.host}, ${label}`} onPress={() => router.push("/server")} style={({ pressed }) => [s.server, pressed && s.pressed]}>
            <T size="title" weight="700" numberOfLines={1} maxFontSizeMultiplier={1.3} style={s.shrink}>
              {conn.host}
            </T>
            {status}
            <Glyph icon={actionIcons.chevronDown} size={19} />
          </Pressable>
        ) : (
          <>
            {pins ? (
              <Pressable accessibilityRole="button" accessibilityLabel={`Chats, ${count}`} accessibilityHint="Goes to the top" onPress={() => list.current?.scrollToOffset({ offset: 0, animated: true })} style={s.title}>
                {heading}
              </Pressable>
            ) : (
              <View style={s.title}>{heading}</View>
            )}
            {!arranging && (
              <Pressable accessibilityRole="button" accessibilityLabel={`Server ${conn.host}, ${label}`} onPress={() => router.push("/server")} style={({ pressed }) => [s.server, pressed && s.pressed]}>
                {pins ? status : <Dot color={dot} />}
                <T size="body" weight="500" color="textSecondary" numberOfLines={1} maxFontSizeMultiplier={1.6} style={s.shrink}>
                  {conn.host}
                </T>
                <Glyph icon={actionIcons.chevronDown} size={15} />
              </Pressable>
            )}
          </>
        )}
        {arranging && (
          <Pressable testID="arrange-done" accessibilityRole="button" onPress={() => setArranging(false)} style={({ pressed }) => [s.done, { backgroundColor: theme.surface3 }, pressed && s.pressed]}>
            <T weight="600" maxFontSizeMultiplier={1.4}>
              Done
            </T>
          </Pressable>
        )}
      </View>
      <ConnNote conn={conn} onRetry={session.retry} />
      <View style={s.fill}>
        <FlatList
          ref={list}
          testID="home"
          data={waits ? [] : lines}
          extraData={arranging}
          scrollEnabled={!holding}
          scrollEventThrottle={32}
          onScroll={(e) => setPast(chatsAt.current > 0 && e.nativeEvent.contentOffset.y > chatsAt.current)}
          ListHeaderComponent={
            pins && !waits ? (
              <>
                <HomePins pins={pins} inSight={inSight} moving={inSight && !past} arranging={arranging} onArrange={arrange} onHolding={setHolding} />
                <View onLayout={(e) => (chatsAt.current = e.nativeEvent.layout.y)} style={[s.title, s.chats, arranging && s.dimmed]}>
                  <T size="head" weight="700" accessibilityRole="header" maxFontSizeMultiplier={2} style={s.chatsWord}>
                    Chats
                  </T>
                  {count > 0 && (
                    <T size="body" color="textTertiary" maxFontSizeMultiplier={2}>
                      {count}
                    </T>
                  )}
                </View>
              </>
            ) : undefined
          }
          keyExtractor={(l) => l.key}
          contentContainerStyle={[s.list, { paddingBottom: bar + under + 24 }, !lines.length && s.grow, !!pins && s.listTop]}
          indicatorStyle={theme === colors.light ? "black" : "white"}
          renderItem={({ item: l }) => (
            <View pointerEvents={arranging ? "none" : "auto"} style={arranging && s.dimmed}>
              {"item" in l ? (
                <ChatRow item={l.item} chats={chats?.chats ?? []} now={now} />
              ) : (
                <View style={s.section}>
                  <T size="sub" weight="500" color="textTertiary" accessibilityRole="header">
                    Read-only
                  </T>
                  <T size="sub" weight="500" color="textTertiary">
                    {l.count}
                  </T>
                </View>
              )}
            </View>
          )}
          ListEmptyComponent={
            conn.status === "offline" ? undefined : loading || waits ? (
              <Notice title={conn.status === "connected" ? "Loading chats…" : "Connecting…"} />
            ) : (
              <Notice title={chats.error ? "Couldn't load your chats" : "No chats yet"} detail={chats.error ?? "Bots on this server appear here."} />
            )
          }
        />
        {/* It would lie over the first tile's x. */}
        {!arranging && <Fade />}
        <View style={s.foot} pointerEvents="box-none">
          {/* Rows fade out behind the bar: none shows below it. */}
          <Fade bottom size={bar + under + 24} solid={under + bar / 2} />
          <View style={[s.floating, { marginBottom: under }]}>
            <Pressable accessibilityRole="search" accessibilityLabel="Search" onPress={openSearch} style={({ pressed }) => [s.search, ground, { minHeight: bar, borderRadius: bar / 2 }, pressed && s.pressed]}>
              <Glyph icon={actionIcons.search} size={20} color="textPrimary" />
              <T maxFontSizeMultiplier={1.6}>Search</T>
            </Pressable>
            <Pressable testID="new-chat" accessibilityRole="button" accessibilityLabel="New chat" onPress={openBots} style={({ pressed }) => [s.round, ground, { width: bar, height: bar, borderRadius: bar / 2 }, pressed && s.pressed]}>
              <Glyph icon={composeIcon} size={21} color="textPrimary" />
            </Pressable>
          </View>
        </View>
      </View>
    </SafeAreaView>
  );
}

const s = StyleSheet.create({
  fill: { flex: 1 },
  grow: { flexGrow: 1 },
  shrink: { flexShrink: 1 },
  pressed: { opacity: 0.6 },
  bar: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 16, paddingHorizontal: GUTTER, paddingTop: 10, paddingBottom: 10 },
  title: { flexDirection: "row", alignItems: "baseline", gap: 11 },
  server: { flexDirection: "row", alignItems: "center", gap: 7, minHeight: controlHeight.touch, flexShrink: 1 },
  list: { paddingTop: 16 },
  listTop: { paddingTop: 10 },
  chats: { paddingHorizontal: GUTTER, paddingTop: 26, paddingBottom: 6 },
  chatsWord: { fontSize: 20, lineHeight: 26 },
  dimmed: { opacity: 0.35 },
  done: { minHeight: controlHeight.touch, borderRadius: 22, justifyContent: "center", paddingHorizontal: 18 },
  foot: { position: "absolute", left: 0, right: 0, bottom: 0 },
  floating: { flexDirection: "row", gap: 10, marginHorizontal: GUTTER },
  ground: { borderWidth: Platform.OS === "android" ? 0 : StyleSheet.hairlineWidth, boxShadow: "0 6px 20px rgba(0, 0, 0, 0.08)" },
  search: { flex: 1, flexDirection: "row", alignItems: "center", gap: 14, paddingHorizontal: 22 },
  round: { alignItems: "center", justifyContent: "center" },
  chat: { flexDirection: "row", alignItems: "stretch" },
  main: { flex: 1, flexDirection: "row", alignItems: "center", gap: GAP, paddingLeft: GUTTER, paddingRight: GUTTER, paddingVertical: 8 },
  side: { alignItems: "flex-end", justifyContent: "center", gap: 3 },
  expand: { minWidth: controlHeight.touch, marginLeft: -GUTTER, paddingRight: GUTTER - 4, alignItems: "flex-end", justifyContent: "center" },
  thread: { flexDirection: "row", alignItems: "center", gap: 8, minHeight: controlHeight.touch, paddingHorizontal: GUTTER, paddingVertical: 6 },
  eye: { alignItems: "center" },
  section: { flexDirection: "row", justifyContent: "space-between", paddingHorizontal: GUTTER, paddingTop: 22, paddingBottom: 6 },
});
