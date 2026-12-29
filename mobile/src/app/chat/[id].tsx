import { botsOf, isReadOnly, isThread, refsOf, type Chat, type ChatMessage } from "@axe-os/api-types";
import { botState, chatTitle, displayThreadTitle, pluralThreads, STATE_LABEL } from "@axe-os/client-core";
import { router, useLocalSearchParams } from "expo-router";
import { useCallback, useEffect, useMemo } from "react";
import { FlatList, StyleSheet, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { openChat } from "../../home";
import { act, useAttended, useSession, useView } from "../../hooks";
import { session } from "../../session";
import { GUTTER } from "../../theme";
import { Mark } from "../../ui/glyphs";
import { Message } from "../../ui/message";
import { ConnNote, Header, Notice } from "../../ui/parts";
import { T } from "../../ui/text";

const PAGE = 50;
const none: ChatMessage[] = [];

const back = () => (router.canGoBack() ? router.back() : router.replace("/"));

function StatusLine({ chat }: { chat: Chat }) {
  const state = botState(chat.status);
  const bot = botsOf(chat)[0];
  if (!bot) return null;
  return (
    <View style={s.status} accessible accessibilityLabel={`${bot} ${STATE_LABEL[state]}`}>
      <Mark working={state === "working"} color={state === "working" ? "textPrimary" : "textTertiary"} size={15} />
      <T size="sub" weight="500" color={state === "working" ? "textPrimary" : "textSecondary"}>
        {bot}
      </T>
      <T size="sub" color="textTertiary">
        {STATE_LABEL[state]}
      </T>
    </View>
  );
}

/** A thread's first message, which lives in the chat above it. */
function useRoot(chat: Chat | undefined, parentId: number | null): ChatMessage | undefined {
  const rootId = chat?.root_message_id ?? null;
  const parent = useView(rootId !== null && parentId ? { kind: "chat.messages", chatId: parentId, limit: PAGE } : null);
  const root = parent?.messages.find((m) => m.id === rootId);
  const missing = parent?.status === "ready" && !root && parent.hasMore;
  useEffect(() => {
    if (missing && parentId && rootId !== null) void act({ type: "loadMessagesUntil", chatId: parentId, targetId: rootId });
  }, [missing, parentId, rootId]);
  return root;
}

export default function ChatScreen() {
  const params = useLocalSearchParams<{ id: string; parent?: string }>();
  const id = Number(params.id);
  const { conn } = useSession();
  const me = conn.principal;
  const attended = useAttended();
  const summary = useView({ kind: "chats.summary" });
  const direct = summary?.chats.find((c) => c.id === id);
  const parentId = direct?.parent_chat_id ?? (params.parent ? Number(params.parent) : null);
  const threads = useView(!direct && parentId ? { kind: "chat.threads", parentChatId: parentId, archived: true, limit: 200 } : null);
  const chat = direct ?? threads?.chats.find((c) => c.id === id);
  const parent = summary?.chats.find((c) => c.id === parentId);
  const view = useView({ kind: "chat.messages", chatId: id, limit: PAGE });
  const messages = view?.messages ?? none;
  const thread = chat ? isThread(chat) : parentId !== null;
  const root = useRoot(chat, thread ? parentId : null);

  const refKeys = useMemo(() => [...new Set((root ? [root, ...messages] : messages).flatMap(refsOf))].slice(-100), [messages, root]);
  const refs = useView(refKeys.length ? { kind: "refs.batch", refs: refKeys } : null)?.refs;

  // As Desktop: what is on the screen is read, unless it is one's own or a chat one only watches.
  const last = messages.at(-1);
  const readOnly = !chat || isReadOnly(parent ?? chat, me);
  useEffect(() => {
    if (!attended) return;
    session.hub.setViewing([id]);
    return () => session.hub.setViewing([]);
  }, [attended, id]);
  useEffect(() => {
    if (attended && last && !readOnly && last.sender !== me) void act({ type: "markRead", chatId: id, seq: last.id });
  }, [attended, id, last, me, readOnly]);

  const newestFirst = useMemo(() => [...messages].reverse(), [messages]);
  const byId = useMemo(() => new Map(messages.map((m) => [m.id, m])), [messages]);
  const older = useCallback(() => {
    if (view?.hasMore && !view.loadingOlder) void act({ type: "loadOlderMessages", chatId: id });
  }, [id, view?.hasMore, view?.loadingOlder]);
  const onThread = useCallback((to: number) => openChat(to, id), [id]);

  const title = !chat ? "" : thread ? displayThreadTitle(chat) : chatTitle(chat, me);
  const total = chat?.thread_summary?.total ?? 0;
  const subtitle = thread ? (parent ? chatTitle(parent, me) : chat && botsOf(chat)[0]) : readOnly && chat ? "Read-only" : total > 0 ? pluralThreads(total) : undefined;
  const loaded = view?.status === "ready";

  return (
    <SafeAreaView style={s.fill}>
      <Header title={title} subtitle={subtitle} onBack={back} />
      <ConnNote conn={conn} onRetry={session.retry} />
      {messages.length || root ? (
        <FlatList
          testID="messages"
          inverted
          data={newestFirst}
          keyExtractor={(m) => String(m.id)}
          contentContainerStyle={s.list}
          maintainVisibleContentPosition={{ minIndexForVisible: 0, autoscrollToTopThreshold: 120 }}
          onEndReached={older}
          onEndReachedThreshold={0.6}
          renderItem={({ item: m }) => <Message m={m} me={me} refs={refs} quoted={m.reply_to != null ? byId.get(m.reply_to) : undefined} onThread={thread ? undefined : onThread} />}
          ListFooterComponent={
            root && !view?.hasMore ? (
              <View>
                <Message m={root} me={me} refs={refs} />
                <T size="small" color="textTertiary" style={s.replies}>
                  {messages.length ? `${messages.length} ${messages.length === 1 ? "reply" : "replies"}` : "No replies yet"}
                </T>
              </View>
            ) : undefined
          }
        />
      ) : (
        <Notice title={view?.error ? "Couldn't load this chat" : loaded ? "No messages yet" : conn.status === "connected" ? "Loading…" : ""} detail={view?.error ?? undefined} />
      )}
      {chat && !readOnly && <StatusLine chat={chat} />}
    </SafeAreaView>
  );
}

const s = StyleSheet.create({
  fill: { flex: 1 },
  list: { paddingHorizontal: GUTTER, paddingVertical: 8 },
  replies: { paddingTop: 14, paddingBottom: 6 },
  status: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8, paddingHorizontal: GUTTER, paddingVertical: 10 },
});
