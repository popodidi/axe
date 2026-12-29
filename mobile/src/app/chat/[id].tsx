import { botsOf, flagsOf, isReadOnly, isThread, refsOf, type Chat, type ChatMessage } from "@axe-os/api-types";
import { botState, chatTitle, displayThreadTitle, pluralThreads, STATE_LABEL } from "@axe-os/client-core";
import { controlHeight } from "@axe-os/tokens";
import { router, useLocalSearchParams } from "expo-router";
import { useCallback, useEffect, useMemo, useRef } from "react";
import { FlatList, KeyboardAvoidingView, Pressable, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { openChat } from "../../home";
import { act, useAttended, useKeyboardShown, useSession, useUnsent, useView } from "../../hooks";
import { follow } from "../../links";
import { session } from "../../session";
import { GUTTER } from "../../theme";
import { notIn, type Unsent } from "../../writing";
import { Composer } from "../../ui/composer";
import { chevronIcon, Glyph, Mark } from "../../ui/glyphs";
import { Message, Pending } from "../../ui/message";
import { ConnNote, Fade, Header, Notice } from "../../ui/parts";
import { T } from "../../ui/text";

const PAGE = 50;
const none: ChatMessage[] = [];

type Line = ChatMessage | Unsent;
/** A message keeps its place in the list as it turns from sending to sent. */
const keyOf = (l: Line) => ("key" in l ? l.key : (l.sender.startsWith("bot:") ? undefined : flagsOf(l).idempotency_key) ?? String(l.id));

const back = () => (router.canGoBack() ? router.back() : router.replace("/"));

/** What the bot does now; a tap opens that run, or the last one. */
function StatusLine({ chat }: { chat: Chat }) {
  const state = botState(chat.status);
  const working = state === "working";
  const bot = botsOf(chat)[0];
  const run = useView(bot ? { kind: "runs.list", source: "bot", bot, context: `axe_chat:${chat.id}`, limit: 1 } : null)?.runs[0];
  if (!bot) return null;
  // The chat's status can come before its new run: the last one is not what the bot does now.
  const opens = !!run && run.live === working;
  return (
    <Pressable
      accessible
      accessibilityRole={opens ? "button" : undefined}
      accessibilityLabel={`${bot} ${STATE_LABEL[state]}${opens ? `, open ${working ? "this run" : "the last run"}` : ""}`}
      disabled={!opens}
      onPress={() => run && void follow(`run:bot/${run.id}`)}
      style={({ pressed }) => [s.status, pressed && s.pressed]}
    >
      <Mark working={working} color={working ? "textPrimary" : "textTertiary"} size={15} />
      <T size="sub" weight="500" color={working ? "textPrimary" : "textSecondary"}>
        {bot}
      </T>
      <T size="sub" color="textTertiary">
        {STATE_LABEL[state]}
      </T>
      {opens && <Glyph icon={chevronIcon} size={12} />}
    </Pressable>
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

  // What was not sent stays below what was; one already in the list is not shown twice.
  const written = useUnsent(id);
  const unsent = useMemo(() => notIn(written, messages, me), [written, messages, me]);
  useEffect(() => {
    if (unsent !== written) session.writing.arrived(id, messages);
  }, [id, messages, unsent, written]);
  const lines = useMemo<Line[]>(() => [...messages, ...unsent].reverse(), [messages, unsent]);
  const list = useRef<FlatList<Line>>(null);
  const send = useCallback(() => {
    session.writing.send(id);
    list.current?.scrollToOffset({ offset: 0, animated: true });
  }, [id]);
  const retry = useCallback((key: string) => session.writing.retry(id, key), [id]);
  const edit = useCallback((key: string) => session.writing.edit(id, key), [id]);
  const byId = useMemo(() => new Map(messages.map((m) => [m.id, m])), [messages]);
  const older = useCallback(() => {
    if (view?.hasMore && !view.loadingOlder) void act({ type: "loadOlderMessages", chatId: id });
  }, [id, view?.hasMore, view?.loadingOlder]);
  const onThread = useCallback((to: number) => openChat(to, id), [id]);

  const title = !chat ? "" : thread ? displayThreadTitle(chat) : chatTitle(chat, me);
  const total = chat?.thread_summary?.total ?? 0;
  const subtitle = thread ? (parent ? chatTitle(parent, me) : chat && botsOf(chat)[0]) : readOnly && chat ? "Read-only" : total > 0 ? pluralThreads(total) : undefined;
  const loaded = view?.status === "ready";

  // The keyboard covers the bottom inset: the box keeps no room for both.
  const insets = useSafeAreaInsets();
  const keyboard = useKeyboardShown();

  return (
    <KeyboardAvoidingView behavior="padding" style={[s.fill, { paddingTop: insets.top }]}>
      <Header title={title} subtitle={subtitle} onBack={back} />
      <ConnNote conn={conn} onRetry={session.retry} />
      {lines.length || root ? (
        <View style={s.fill}>
          <FlatList
            ref={list}
            testID="messages"
            inverted
            data={lines}
            keyExtractor={keyOf}
            keyboardShouldPersistTaps="handled"
            keyboardDismissMode="on-drag"
            contentContainerStyle={s.list}
            maintainVisibleContentPosition={{ minIndexForVisible: 0, autoscrollToTopThreshold: 120 }}
            onEndReached={older}
            onEndReachedThreshold={0.6}
            renderItem={({ item: m }) => "key" in m ? <Pending u={m} onRetry={retry} onEdit={edit} /> : <Message m={m} me={me} refs={refs} quoted={m.reply_to != null ? byId.get(m.reply_to) : undefined} onThread={thread ? undefined : onThread} />}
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
          <Fade />
          <Fade bottom />
        </View>
      ) : (
        <Notice title={view?.error ? "Couldn't load this chat" : loaded ? "No messages yet" : conn.status === "connected" ? "Loading…" : ""} detail={view?.error ?? undefined} />
      )}
      <View style={{ paddingBottom: keyboard ? 0 : insets.bottom }}>
        {chat && !readOnly && <StatusLine chat={chat} />}
        {chat && !readOnly && (chat.archived_at ? (
          <T size="sub" color="textTertiary" style={s.archived}>
            This thread is archived and cannot receive messages.
          </T>
        ) : (
          <Composer chat={id} label={thread ? "Reply" : `Message ${title}`} sending={unsent.some((u) => u.state === "sending")} onSend={send} />
        ))}
      </View>
    </KeyboardAvoidingView>
  );
}

const s = StyleSheet.create({
  fill: { flex: 1 },
  list: { paddingHorizontal: GUTTER, paddingVertical: 8 },
  archived: { paddingHorizontal: GUTTER, paddingBottom: 12 },
  replies: { paddingTop: 14, paddingBottom: 6 },
  pressed: { opacity: 0.6 },
  status: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8, paddingHorizontal: GUTTER, paddingVertical: 10, minHeight: controlHeight.touch },
});
