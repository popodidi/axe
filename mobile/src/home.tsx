/** The bots with their chats, as Desktop's side panel has them (chat-rail.tsx): the same rows, order and words, from client-core. Held, a bot shows its menu. */
import { actionIcons, colors, controlHeight, headerIcons, kindIcons } from "@axe-os/tokens";
import { unchatted, type BotSummary, type Chat } from "@axe-os/api-types";
import { ago, chatRailItems, chatSubtitle, railBot, withBots, type ChatRailItem } from "@axe-os/client-core";
import { router, useIsFocused } from "expo-router";
import { useCallback, useContext, useEffect, useMemo, useRef, useState, type ComponentRef, type ReactNode } from "react";
import { BackHandler, FlatList, Pressable, ScrollView, StyleSheet, View } from "react-native";
import { SafeAreaView, useSafeAreaInsets } from "react-native-safe-area-context";
import { heldMenu, useBots, useLiveRuns, useRights } from "./bots";
import { Connect } from "./connect";
import { useAttended, useInlineThreads, useNotSent, useNow, usePins, useSession, useView } from "./hooks";
import { Choose, SideSearch, usePane, useWindowControls } from "./pane";
import { session } from "./session";
import { openNewBot } from "./links";
import { openSearch } from "./search";
import { store } from "./store";
import { GUTTER, useTheme } from "./theme";
import { AllThreadsRow, GAP, MOST, openChat, openNewChat, ThreadRow, TILE, Tile, Unread, useOpenThread } from "./threads";
import { HomePins } from "./tiles/home-pins";
import { InboxTab } from "./inbox";
import { inboxActions, InboxToast } from "./inbox-actions";
import { Glyph, homeIcon, inboxIcon, mailOpenIcon, Mark, plusIcon, useScale } from "./ui/glyphs";
import { Menu, MenuItem } from "./ui/menu";
import { Action, ConnNote, connLabel, Fade, Notice, SyncLine } from "./ui/parts";
import { T } from "./ui/text";

const ROW = 60;
/** The height of the floating tab bar and round search button at 1x text size. */
const BAR = 60;
const TAB_KEY = "home.tab";

export type HomeTab = "home" | "bots" | "inbox";

const TABS = [
  { id: "home", label: "Home", icon: homeIcon },
  { id: "bots", label: "Bots", icon: kindIcons.chat },
  { id: "inbox", label: "Inbox", icon: inboxIcon },
] as const;

const savedTab = (): HomeTab | null => {
  const v = store.read(TAB_KEY);
  return v === "home" || v === "bots" || v === "inbox" ? v : null;
};

/** Which chats show their threads; kept while the app runs. */
const opened = new Set<number>();

function Threads({ parent, total, known, now, selected }: { selected?: number; parent: number; total: number; known: Chat[]; now: number }) {
  const open = useOpenThread(parent);
  const threads = useInlineThreads(parent, known);
  const inset = GUTTER + TILE * useScale() + GAP;
  return (
    <>
      {threads.map((t) => (
        <ThreadRow key={t.id} t={t} now={now} inset={inset} manage selected={selected === t.id} onPress={() => open(t.id)} />
      ))}
      <AllThreadsRow count={Math.max(total, threads.length)} inset={inset} onPress={() => router.push({ pathname: "/threads/[id]", params: { id: parent } })} />
    </>
  );
}

/** What a row shows, in the list and lit above its menu. */
function Face({ item, subtitle, unread, working, offline, time }: { item: ChatRailItem; subtitle: string; unread: number; working: boolean; offline: boolean; time: string }) {
  const liveWorking = working && !offline;
  return (
    <>
      <Tile name={item.label} working={liveWorking} />
      <View style={s.fill}>
        <T size="row" numberOfLines={1} maxFontSizeMultiplier={MOST} weight={unread > 0 ? "600" : "500"} color={unread > 0 ? "textPrimary" : "textSecondary"}>
          {item.label}
        </T>
        <T size="sub" numberOfLines={1} maxFontSizeMultiplier={MOST} color="textTertiary">
          {subtitle}
        </T>
      </View>
      <View style={s.side}>
        {unread > 0 ? <Unread n={unread} /> : liveWorking ? <Mark working /> : null}
        <T size="sub" color="textTertiary" maxFontSizeMultiplier={MOST}>
          {time}
        </T>
      </View>
    </>
  );
}

/** How far the lit row reaches past its words. */
const LIT = 6;

/** What can be done with a held bot, over its row (Desktop's ··· menu). */
function BotMenu({ b, at, onClose, children }: { b: BotSummary; at: { y: number; height: number }; onClose: () => void; children: ReactNode }) {
  const theme = useTheme();
  const { width, left } = usePane();
  const rights = useRights();
  const live = useLiveRuns(b.name).filter((r) => r.kind !== "task").length;
  const why = rights.why(["pauseBot", "resumeBot", "stopBot", "archiveBot"]);
  return (
    <Menu
      label={b.name}
      at={at.y + at.height + 8}
      over={at.y - 8}
      side="left"
      lit={<View style={[s.lit, { top: at.y, left: left + LIT, width: width - 2 * LIT, minHeight: at.height, backgroundColor: theme.surface2 }]}>{children}</View>}
      onClose={onClose}
    >
      {heldMenu(b, rights).map((i) => (
        <MenuItem key={i.id} icon={i.icon} label={i.label} note={i.id !== "stop" ? undefined : b.live_run === null ? "Nothing is running" : live ? `${live} live` : undefined} danger={i.danger} disabled={i.disabled} onPress={i.act} />
      ))}
      {!!why && (
        <T size="sub" color="textTertiary" style={s.why}>
          {why}
        </T>
      )}
    </Menu>
  );
}

function ChatRow({ item, bot: b, chats, now, selected, offline }: { selected?: number; item: ChatRailItem; /** The bot it is the chat of; held, the row offers its menu. */ bot: BotSummary | undefined; chats: Chat[]; now: number; offline: boolean }) {
  const theme = useTheme();
  const choose = useContext(Choose);
  const current = selected === item.chatId;
  const row = useRef<ComponentRef<typeof View>>(null);
  const [held, setHeld] = useState<{ y: number; height: number } | null>(null);
  const hold = b && (() => void row.current?.measureInWindow((_x, y, _w, height) => setHeld({ y, height })));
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
    if (choose) choose(chatId !== null ? { id: String(chatId) } : { id: "new", bot: bot! });
    else if (chatId !== null) openChat(chatId);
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
      <Pressable accessibilityState={{ selected: current }} testID={`chat-${item.id}`} accessibilityRole="button" accessibilityLabel={`${item.label.replace("↔", "and")}, read-only, ${time}`} onPress={press} style={({ pressed }) => [s.thread, current && { backgroundColor: theme.surface1 }, { minHeight: controlHeight.touch * scale }, pressed && s.pressed]}>
        <View style={[s.eye, { width: TILE * scale }]}>
          <Glyph icon={kindIcons.readonly} size={19} />
        </View>
        <T size="body" numberOfLines={1} maxFontSizeMultiplier={MOST} color="textSecondary" style={[s.shrink, { marginLeft: GAP - 8 }]}>
          {item.label}
        </T>
        <T size="sub" color="textTertiary" maxFontSizeMultiplier={MOST}>
          {time}
        </T>
      </Pressable>
    );

  const subtitle = notSent ? `${notSent} ${notSent === 1 ? "message" : "messages"} not sent yet` : chatSubtitle(item, offline);
  const face = <Face item={item} subtitle={subtitle} unread={unread} working={working} offline={offline} time={time} />;
  return (
    <View>
      <View ref={row} collapsable={false} style={[s.chat, { minHeight: ROW * scale }, current && { backgroundColor: theme.surface1 }]}>
        <Pressable
          accessibilityState={{ selected: current }}
          testID={`chat-${item.id}`}
          accessibilityRole="button"
          accessibilityActions={hold && [{ name: "longpress", label: `Actions for ${b.name}` }]}
          onAccessibilityAction={hold}
          onLongPress={hold}
          accessibilityLabel={[item.label, subtitle, unread > 0 && `${unread} unread`, time].filter(Boolean).join(", ")}
          onPress={press}
          style={({ pressed }) => [s.main, pressed && s.pressed]}
        >
          {face}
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
      {held && b && (
        <BotMenu b={b} at={held} onClose={() => setHeld(null)}>
          {face}
        </BotMenu>
      )}
      {expanded && <Threads selected={selected} parent={chatId} total={item.threadTotal} known={known} now={now} />}
    </View>
  );
}

const openArchived = () => router.push("/archived");

type Line = { key: string; item: ChatRailItem } | { key: "read-only"; count: number };

export function Home({ selected, visible = true }: { selected?: number; visible?: boolean }) {
  const theme = useTheme();
  const light = theme === colors.light;
  const { bottom } = useSafeAreaInsets();
  const floating = useWindowControls();
  const sideSearch = useContext(SideSearch);
  const barScale = useScale(1.35);
  const bar = Math.round(BAR * barScale);
  const under = Math.max(bottom, 12);
  const { conn, server, sync } = useSession();
  const [signIn, setSignIn] = useState(false);
  const [tab, setTab] = useState<HomeTab>(() => savedTab() ?? (selected !== undefined ? "bots" : "home"));
  const now = useNow();
  const chats = useView({ kind: "chats.summary" });
  const bots = useBots();
  const { gone } = useRights();
  const me = conn.principal;
  const focused = useIsFocused() && visible;
  const inSight = useAttended() && focused;
  const homeInSight = inSight && tab === "home";
  const { pins, loading: asking } = usePins(homeInSight);
  const homeScroll = useRef<ComponentRef<typeof ScrollView>>(null);
  const botsList = useRef<FlatList<Line>>(null);
  const inboxList = useRef<FlatList<never>>(null);
  const inboxSupported = !conn.capabilities.length || conn.capabilities.includes("inbox");
  const inbox = useView(inboxSupported ? { kind: "inbox.list" } : null, inSight);
  const inboxCount = inboxSupported && inbox?.groups ? inbox.count : 0;
  const [arranging, setArranging] = useState(false);
  const [holding, setHolding] = useState(false);
  const [inboxMenu, setInboxMenu] = useState(false);
  const { top } = useSafeAreaInsets();
  const some = !!pins?.length;

  const selectTab = useCallback(
    (next: HomeTab) => {
      if (next === tab) {
        if (next === "home") homeScroll.current?.scrollTo({ y: 0, animated: true });
        else if (next === "bots") botsList.current?.scrollToOffset({ offset: 0, animated: true });
        else inboxList.current?.scrollToOffset({ offset: 0, animated: true });
        return;
      }
      setArranging(false);
      setTab(next);
      store.write(TAB_KEY, next);
    },
    [tab],
  );

  useEffect(() => {
    if (!arranging) return;
    if (!focused || !some || tab !== "home") return setArranging(false);
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      setArranging(false);
      return true;
    });
    return () => sub.remove();
  }, [arranging, focused, some, tab]);

  useEffect(() => {
    if (!focused || arranging || selected !== undefined || tab === "home") return;
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      selectTab("home");
      return true;
    });
    return () => sub.remove();
  }, [focused, arranging, selected, tab, selectTab]);

  const arrange = useCallback((on: boolean) => setArranging(on), []);

  const { lines, count } = useMemo(() => {
    const all = chats?.chats ?? [];
    const items = withBots(chatRailItems(all, me, chats?.status === "ready" ? unchatted(bots ?? [], all, me) : []), bots);
    const readOnly = items.filter((i) => i.readOnly);
    const mine = items.filter((i) => !i.readOnly);
    const lines: Line[] = mine.map((item) => ({ key: item.id, item }));
    if (readOnly.length) lines.push({ key: "read-only", count: readOnly.length }, ...readOnly.map((item) => ({ key: item.id, item })));
    return { lines, count: mine.length };
  }, [chats, bots, me]);
  const by = useMemo(() => new Map(bots?.filter((b) => !b.archived).map((b) => [b.name, b])), [bots]);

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

  const { label } = connLabel(conn);
  const loading = !chats || chats.status === "loading" || chats.status === "idle";
  const waits = asking && conn.status !== "offline";
  const plus = !gone.has("createBot") && (
    <Pressable testID="new-bot-button" accessibilityRole="button" accessibilityLabel="New bot" onPress={openNewBot} style={({ pressed }) => [s.plus, s.after, pressed && s.pressed]}>
      <Glyph icon={plusIcon} size={22} color="textPrimary" />
    </Pressable>
  );
  const archived = (
    <Pressable testID="archived-button" accessibilityRole="button" accessibilityLabel="Archived" onPress={openArchived} style={({ pressed }) => [s.plus, !!plus && s.beside, pressed && s.pressed]}>
      <Glyph icon={actionIcons.archive} size={22} color="textPrimary" />
    </Pressable>
  );
  const ground = [
    s.ground,
    {
      backgroundColor: theme.surface1,
      borderColor: theme.borderColor,
      boxShadow: light ? "0 6px 20px rgba(0, 0, 0, 0.08)" : "0 6px 20px rgba(0, 0, 0, 0.24)",
    },
  ];
  const offline = sync.phase === "offline";
  const padBottom = bar + under + 24;
  return (
    <SafeAreaView style={s.fill} edges={["top"]}>
      <View style={[s.bar, floating && { paddingLeft: 24 + controlHeight.touch }]}>
        {tab === "home" ? (
          <View style={s.topHead}>
            <Pressable accessibilityRole="button" accessibilityLabel={`Server ${conn.host}, ${label}`} onPress={() => router.push("/server")} style={({ pressed }) => [s.server, pressed && s.pressed]}>
              <T size="title" weight="700" numberOfLines={1} maxFontSizeMultiplier={1.3} style={s.shrink}>
                {conn.host}
              </T>
              <Glyph icon={actionIcons.chevronDown} size={19} />
            </Pressable>
            <SyncLine align="left" />
          </View>
        ) : tab === "bots" ? (
          <View style={s.botsWrap}>
            <View style={s.botsRow}>
              <View style={s.title}>
                <T size="title" weight="700" accessibilityRole="header" maxFontSizeMultiplier={1.4}>
                  Bots
                </T>
                {count > 0 && (
                  <T size="body" color="textTertiary" maxFontSizeMultiplier={1.6}>
                    {count}
                  </T>
                )}
              </View>
              {archived}
              {plus}
            </View>
            <SyncLine align="left" />
          </View>
        ) : (
          <View style={s.botsWrap}>
            <View style={s.botsRow}>
              <View style={s.title}>
                <T size="title" weight="700" accessibilityRole="header" maxFontSizeMultiplier={1.4}>
                  Inbox
                </T>
              </View>
              {inboxSupported && (
                <Pressable
                  testID="inbox-menu-button"
                  accessibilityRole="button"
                  accessibilityLabel="Inbox actions"
                  onPress={() => setInboxMenu(true)}
                  style={({ pressed }) => [s.plus, pressed && s.pressed]}
                >
                  <Glyph icon={headerIcons.more} size={22} color="textPrimary" />
                </Pressable>
              )}
            </View>
            <SyncLine align="left" />
          </View>
        )}
        {tab === "home" && arranging && (
          <Pressable testID="arrange-done" accessibilityRole="button" onPress={() => setArranging(false)} style={({ pressed }) => [s.done, { backgroundColor: theme.surface3 }, pressed && s.pressed]}>
            <T weight="600" maxFontSizeMultiplier={1.4}>
              Done
            </T>
          </Pressable>
        )}
      </View>
      <ConnNote conn={conn} onRetry={session.retry} />
      <View style={s.fill}>
        <View style={[s.fill, tab !== "home" && s.hidden]}>
          <ScrollView
            ref={homeScroll}
            testID="home-pins"
            scrollEnabled={!holding}
            contentContainerStyle={[s.listTop, { paddingBottom: padBottom }, (!pins || !pins.length || waits) && s.grow]}
            indicatorStyle={light ? "black" : "white"}
          >
            {waits ? (
              <Notice title={conn.status === "connected" ? "Loading…" : "Connecting…"} />
            ) : pins === null ? (
              conn.status === "offline" ? undefined : (
                <Notice title="Update the server to pin widgets" detail="This server does not support pinned widgets yet." />
              )
            ) : pins.length === 0 ? (
              <Notice title="Nothing pinned yet" detail="Pin Pulse, a widget a bot made, or a doc. It shows here, live.">
                <Action testID="pin-more" label="Pin a widget" onPress={() => router.push("/pins")} />
              </Notice>
            ) : (
              <HomePins pins={pins} inSight={homeInSight} moving={homeInSight} arranging={arranging} onArrange={arrange} onHolding={setHolding} />
            )}
          </ScrollView>
        </View>
        <View style={[s.fill, tab !== "bots" && s.hidden]}>
          <FlatList
            ref={botsList}
            testID="home"
            keyboardShouldPersistTaps={selected === undefined ? "never" : "handled"}
            data={lines}
            keyExtractor={(l) => l.key}
            contentContainerStyle={[s.list, { paddingBottom: padBottom }, !lines.length && s.grow]}
            indicatorStyle={light ? "black" : "white"}
            renderItem={({ item: l }) =>
              "item" in l ? (
                <ChatRow selected={selected} item={l.item} bot={by.get(railBot(l.item) ?? "")} chats={chats?.chats ?? []} now={now} offline={offline} />
              ) : (
                <View style={s.section}>
                  <T size="sub" weight="500" color="textTertiary" accessibilityRole="header">
                    Read-only
                  </T>
                  <T size="sub" weight="500" color="textTertiary">
                    {l.count}
                  </T>
                </View>
              )
            }
            ListEmptyComponent={
              conn.status === "offline" ? undefined : loading ? (
                <Notice title={conn.status === "connected" ? "Loading your bots…" : "Connecting…"} />
              ) : (
                <Notice title={chats.error ? "Couldn't load your bots" : "No bots yet"} detail={chats.error ?? "Make one to get started."} />
              )
            }
          />
        </View>
        <View style={[s.fill, tab !== "inbox" && s.hidden]}>
          <InboxTab inbox={inbox} supported={inboxSupported} now={now} visible={tab === "inbox"} padBottom={padBottom} listRef={inboxList as never} />
        </View>
        {/* It would lie over the first tile's x. */}
        {!arranging && <Fade />}
        {tab === "inbox" && <InboxToast bottom={bar + under + 10} />}
        {inboxMenu && (
          <Menu label="Inbox actions" at={top + 56} side="right" onClose={() => setInboxMenu(false)}>
            <MenuItem
              icon={actionIcons.archive}
              label="Archived"
              onPress={() => router.push("/inbox-archived")}
            />
            <MenuItem
              icon={mailOpenIcon}
              label="Mark all as read"
              disabled={inboxCount === 0}
              onPress={() => {
                const maxId = inbox?.groups?.reduce((m, g) => Math.max(m, g.events[0]?.id ?? 0), 0) ?? 0;
                if (maxId > 0) void inboxActions.markAllRead(maxId);
              }}
            />
          </Menu>
        )}
        {!arranging && (
          <View style={s.foot} pointerEvents="box-none">
            {/* Rows fade out behind the bar: none shows below it. */}
            <Fade bottom size={padBottom + 12} solid={under + bar * 0.75} />
            <View style={[s.tools, { marginBottom: under }]}>
              <View testID="tab-bar" accessibilityRole="tablist" style={[s.tabBar, ground, { minHeight: bar, borderRadius: bar / 2 }]}>
                {TABS.map((t) => {
                  const active = tab === t.id;
                  const badge = t.id === "inbox" && inboxCount > 0 ? (inboxCount > 99 ? "99+" : String(inboxCount)) : null;
                  return (
                    <Pressable
                      key={t.id}
                      testID={`tab-${t.id}`}
                      accessibilityRole="tab"
                      accessibilityLabel={badge ? `${t.label}, ${inboxCount} new` : t.label}
                      accessibilityState={{ selected: active }}
                      onPress={() => selectTab(t.id)}
                      style={({ pressed }) => [s.tabItem, { borderRadius: Math.max(bar / 2 - 4, 20) }, active && { backgroundColor: theme.surface3 }, pressed && !active && s.pressed]}
                    >
                      <View style={s.tabIconWrap}>
                        <Glyph icon={t.icon} size={20} color={active ? "textPrimary" : "textSecondary"} />
                        {badge && (
                          <View testID="tab-inbox-badge" style={[s.tabBadge, { backgroundColor: theme.textPrimary, borderColor: active ? theme.surface3 : theme.surface1 }]}>
                            <T allowFontScaling={false} weight="700" style={[s.tabBadgeText, { color: theme.bg }]}>
                              {badge}
                            </T>
                          </View>
                        )}
                      </View>
                      <T size="small" weight={active ? "600" : "500"} color={active ? "textPrimary" : "textSecondary"} numberOfLines={1} maxFontSizeMultiplier={1.3} style={s.tabLabel}>
                        {t.label}
                      </T>
                    </Pressable>
                  );
                })}
              </View>
              {!sideSearch && (
                <Pressable testID="search-button" accessibilityRole="search" accessibilityLabel="Search" onPress={openSearch} style={({ pressed }) => [s.searchBtn, ground, { width: bar, height: bar, borderRadius: bar / 2 }, pressed && s.pressed]}>
                  <Glyph icon={actionIcons.search} size={21} color="textPrimary" />
                </Pressable>
              )}
            </View>
          </View>
        )}
      </View>
    </SafeAreaView>
  );
}

const s = StyleSheet.create({
  fill: { flex: 1 },
  hidden: { display: "none" },
  grow: { flexGrow: 1 },
  shrink: { flexShrink: 1 },
  pressed: { opacity: 0.6 },
  bar: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 16, paddingHorizontal: GUTTER, paddingTop: 10, paddingBottom: 10 },
  topHead: { flex: 1, alignItems: "flex-start" },
  botsWrap: { flex: 1 },
  botsRow: { flexDirection: "row", alignItems: "center", gap: 16 },
  title: { flexDirection: "row", alignItems: "baseline", gap: 11 },
  plus: { width: controlHeight.touch, height: controlHeight.touch, marginLeft: "auto", marginRight: -11, alignItems: "center", justifyContent: "center" },
  beside: { marginRight: 0 },
  after: { marginLeft: 0 },
  lit: { position: "absolute", flexDirection: "row", alignItems: "center", gap: GAP, borderRadius: 22, paddingHorizontal: GUTTER - LIT, paddingVertical: 8 },
  why: { paddingHorizontal: GUTTER, paddingTop: 4, paddingBottom: 8 },
  server: { flexDirection: "row", alignItems: "center", gap: 7, minHeight: controlHeight.touch, flexShrink: 1 },
  list: { paddingTop: 8 },
  listTop: { paddingTop: 10 },
  done: { minHeight: controlHeight.touch, borderRadius: 22, justifyContent: "center", paddingHorizontal: 18 },
  foot: { position: "absolute", left: 0, right: 0, bottom: 0 },
  ground: { borderWidth: StyleSheet.hairlineWidth },
  tools: { marginHorizontal: GUTTER, flexDirection: "row", alignItems: "center", gap: 12 },
  tabBar: { flex: 1, flexDirection: "row", alignItems: "center", padding: 4 },
  tabItem: { flex: 1, alignSelf: "stretch", alignItems: "center", justifyContent: "center", paddingVertical: 5, paddingHorizontal: 8, gap: 2 },
  tabIconWrap: { position: "relative", alignItems: "center", justifyContent: "center" },
  tabBadge: { position: "absolute", top: -5, right: -10, minWidth: 16, height: 16, borderRadius: 8, borderWidth: 1.5, paddingHorizontal: 4, alignItems: "center", justifyContent: "center" },
  tabBadgeText: { fontSize: 10, lineHeight: 12, fontVariant: ["tabular-nums"] },
  tabLabel: { fontSize: 11, lineHeight: 14 },
  searchBtn: { alignItems: "center", justifyContent: "center" },
  chat: { flexDirection: "row", alignItems: "stretch" },
  main: { flex: 1, flexDirection: "row", alignItems: "center", gap: GAP, paddingLeft: GUTTER, paddingRight: GUTTER, paddingVertical: 8 },
  side: { alignItems: "flex-end", justifyContent: "center", gap: 3 },
  expand: { minWidth: controlHeight.touch, marginLeft: -GUTTER, paddingRight: GUTTER - 4, alignItems: "flex-end", justifyContent: "center" },
  thread: { flexDirection: "row", alignItems: "center", gap: 8, minHeight: controlHeight.touch, paddingHorizontal: GUTTER, paddingVertical: 6 },
  eye: { alignItems: "center" },
  section: { flexDirection: "row", justifyContent: "space-between", paddingHorizontal: GUTTER, paddingTop: 22, paddingBottom: 6 },
});
