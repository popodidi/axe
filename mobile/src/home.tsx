/** Desktop's chat list (chat-rail.tsx): the same rows, order and words, from client-core. */
import { actionIcons, colors, controlHeight, kindIcons } from "@axe-os/tokens";
import { unchatted, type Chat } from "@axe-os/api-types";
import { ago, botInitials, botState, chatRailItems, chatSubtitle, displayThreadTitle, rankInlineThreads, type ChatRailItem } from "@axe-os/client-core";
import { router } from "expo-router";
import { useMemo, useState } from "react";
import { FlatList, Pressable, StyleSheet, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { Connect } from "./connect";
import { act, useNotSent, useNow, useSession, useView } from "./hooks";
import { session } from "./session";
import { GUTTER, useTheme } from "./theme";
import { Dot, Glyph, Mark, useScale } from "./ui/glyphs";
import { Action, ConnNote, connLabel, Fade, Notice } from "./ui/parts";
import { T } from "./ui/text";

const TILE = 38;
const GAP = 12;
const ROW = 60;

export const openChat = (id: number, parent?: number | null) => router.push({ pathname: "/chat/[id]", params: parent ? { id, parent } : { id } });

/** Which chats show their threads; kept while the app runs. */
const opened = new Set<number>();

function Tile({ name, working }: { name: string; working: boolean }) {
  const theme = useTheme();
  const scale = useScale();
  const px = TILE * scale;
  const dot = 11 * scale;
  return (
    <View style={{ width: px, height: px }}>
      <View style={[s.tile, { borderRadius: 11 * scale, backgroundColor: theme.surface2, borderColor: theme.borderColor }]}>
        <T allowFontScaling={false} weight="600" color="textSecondary" style={{ fontSize: 13.5 * scale, lineHeight: 18 * scale }}>
          {botInitials(name)}
        </T>
      </View>
      {working && <View style={{ position: "absolute", right: -3, bottom: -3, width: dot + 4, height: dot + 4, borderRadius: dot, borderWidth: 2, borderColor: theme.bg, backgroundColor: theme.textSecondary }} />}
    </View>
  );
}

function Unread({ n }: { n: number }) {
  const theme = useTheme();
  const scale = useScale(3);
  return (
    <View accessibilityLabel={`${n} unread`} style={[s.unread, { minWidth: 22 * scale, height: 22 * scale, backgroundColor: theme.accentBlueBg, borderColor: theme.accentBlue + "66" }]}>
      <T size="small" weight="600" color="accentBlue">
        {n}
      </T>
    </View>
  );
}

function ThreadRow({ t, now }: { t: Chat; now: number }) {
  const unread = t.unread > 0;
  const working = botState(t.status) === "working";
  const title = displayThreadTitle(t);
  const time = ago(t.updated_at, now);
  const scale = useScale();
  const inset = TILE * scale + GAP;
  return (
    <Pressable
      testID={`thread-${t.id}`}
      accessibilityRole="button"
      accessibilityLabel={[title, working && "Working", unread && `${t.unread} unread`, time].filter(Boolean).join(", ")}
      onPress={() => openChat(t.id, t.parent_chat_id)}
      style={({ pressed }) => [s.thread, { minHeight: controlHeight.touch * scale }, pressed && s.pressed]}
    >
      <View style={[s.threadDot, { width: inset }]}>{unread && <Dot color="accentBlue" size={7} />}</View>
      <T size="body" numberOfLines={scale > 1.3 ? 2 : 1} weight={unread ? "600" : "400"} color={unread ? "textPrimary" : "textSecondary"} style={s.fill}>
        {title}
      </T>
      {working && <Mark working />}
      {unread && <Unread n={t.unread} />}
      <T size="sub" color="textTertiary" weight={unread ? "600" : "400"}>
        {time}
      </T>
    </Pressable>
  );
}

function Threads({ parent, known, now }: { parent: number; known: Chat[]; now: number }) {
  const view = useView({ kind: "chat.threads", parentChatId: parent, limit: 12 });
  const ranked = useMemo(() => {
    const byId = new Map(known.map((t) => [t.id, t]));
    for (const t of view?.chats ?? []) byId.set(t.id, t);
    return rankInlineThreads([...byId.values()], parent);
  }, [known, view, parent]);
  return ranked.map((t) => <ThreadRow key={t.id} t={t} now={now} />);
}

function ChatRow({ item, chats, now }: { item: ChatRailItem; chats: Chat[]; now: number }) {
  const [open, setOpen] = useState(item.chatId !== null && opened.has(item.chatId));
  const [problem, setProblem] = useState("");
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

  const press = async () => {
    if (chatId !== null) return openChat(chatId);
    if (bot === null) return;
    setProblem("");
    const r = await act({ type: "pairChat", bot });
    if (r.ok) openChat(r.value.id);
    else setProblem(r.error);
  };
  const toggle = () => {
    if (chatId === null) return;
    if (open) opened.delete(chatId);
    else opened.add(chatId);
    setOpen(!open);
  };

  if (item.readOnly)
    return (
      <Pressable testID={`chat-${item.id}`} accessibilityRole="button" accessibilityLabel={`${item.label.replace("↔", "and")}, read-only, ${time}`} onPress={() => void press()} style={({ pressed }) => [s.thread, { minHeight: controlHeight.touch * scale }, pressed && s.pressed]}>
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
          onPress={() => void press()}
          style={({ pressed }) => [s.main, pressed && s.pressed]}
        >
          <Tile name={item.label} working={working} />
          <View style={s.fill}>
            <T size="row" numberOfLines={1} weight={unread > 0 ? "600" : "500"} color={unread > 0 ? "textPrimary" : "textSecondary"}>
              {item.label}
            </T>
            <T size="sub" numberOfLines={1} color="textTertiary">
              {problem || subtitle}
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
      {expanded && <Threads parent={chatId} known={known} now={now} />}
    </View>
  );
}

type Line = { key: string; item: ChatRailItem } | { key: "read-only"; count: number };

export function Home() {
  const theme = useTheme();
  const { conn, server } = useSession();
  const [signIn, setSignIn] = useState(false);
  const now = useNow();
  const chats = useView({ kind: "chats.summary" });
  const bots = useView({ kind: "bots.list" });
  const me = conn.principal;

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
  return (
    <SafeAreaView style={s.fill} edges={["top", "left", "right"]}>
      <View style={s.bar}>
        <View style={s.title}>
          <T size="title" weight="700" accessibilityRole="header" maxFontSizeMultiplier={1.4}>
            Chats
          </T>
          {count > 0 && (
            <T size="body" color="textTertiary" maxFontSizeMultiplier={1.6}>
              {count}
            </T>
          )}
        </View>
        <Pressable accessibilityRole="button" accessibilityLabel={`Server ${conn.host}, ${label}`} onPress={() => router.push("/server")} style={({ pressed }) => [s.server, pressed && s.pressed]}>
          <Dot color={dot} />
          <T size="body" weight="500" color="textSecondary" numberOfLines={1} maxFontSizeMultiplier={1.6} style={s.shrink}>
            {conn.host}
          </T>
          <Glyph icon={actionIcons.chevronDown} size={15} />
        </Pressable>
      </View>
      <ConnNote conn={conn} onRetry={session.retry} />
      <View style={s.fill}>
        <FlatList
          data={lines}
          keyExtractor={(l) => l.key}
          contentContainerStyle={[s.list, !lines.length && s.grow]}
          indicatorStyle={theme === colors.light ? "black" : "white"}
          renderItem={({ item: l }) =>
            "item" in l ? (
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
            )
          }
          ListEmptyComponent={
            conn.status === "offline" ? undefined : loading ? (
              <Notice title={conn.status === "connected" ? "Loading chats…" : "Connecting…"} />
            ) : (
              <Notice title={chats.error ? "Couldn't load your chats" : "No chats yet"} detail={chats.error ?? "Bots on this server appear here."} />
            )
          }
        />
        <Fade />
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
  list: { paddingTop: 8, paddingBottom: 32 },
  chat: { flexDirection: "row", alignItems: "stretch" },
  main: { flex: 1, flexDirection: "row", alignItems: "center", gap: GAP, paddingLeft: GUTTER, paddingRight: GUTTER, paddingVertical: 8 },
  tile: { flex: 1, borderWidth: 1, alignItems: "center", justifyContent: "center" },
  side: { alignItems: "flex-end", justifyContent: "center", gap: 3 },
  unread: { borderRadius: 40, borderWidth: 1, paddingHorizontal: 6, alignItems: "center", justifyContent: "center" },
  expand: { minWidth: controlHeight.touch, marginLeft: -GUTTER, paddingRight: GUTTER - 4, alignItems: "flex-end", justifyContent: "center" },
  thread: { flexDirection: "row", alignItems: "center", gap: 8, minHeight: controlHeight.touch, paddingHorizontal: GUTTER, paddingVertical: 6 },
  threadDot: { alignItems: "flex-end", paddingRight: 10, marginRight: -8 },
  eye: { alignItems: "center" },
  section: { flexDirection: "row", justifyContent: "space-between", paddingHorizontal: GUTTER, paddingTop: 22, paddingBottom: 6 },
});
