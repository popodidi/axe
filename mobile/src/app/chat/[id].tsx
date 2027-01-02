import { botsOf, chatWith, flagsOf, isReadOnly, isThread, refsOf, type Chat, type ChatMessage } from "@axe-os/api-types";
import {
  ACTION_WORDS,
  botState,
  chatNotOpened,
  chatTitle,
  DELETE_QUESTION,
  displayThreadTitle,
  hasReplies,
  messageActions,
  pluralReplies,
  pluralThreads,
  pressesIn,
  QUICK_REACTIONS,
  snippetOf,
  startWith,
  takesThreads,
  STATE_LABEL,
  type MessageAction,
} from "@axe-os/client-core";
import { botIcons } from "@axe-os/client-core/bot-manage";
import { liveRuns } from "@axe-os/client-core/bots";
import { actionIcons, controlHeight, kindIcons, type Icon } from "@axe-os/tokens";
import * as Clipboard from "expo-clipboard";
import { router, useLocalSearchParams, useNavigation } from "expo-router";
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { Alert, FlatList, Keyboard, Pressable, StyleSheet, useWindowDimensions, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { back as navBack, previousChat } from "../../back";
import { Panes } from "../../panes";
import { Choose, SideSearch, type Choice } from "../../pane";
import { act, useInlineThreads, useKeyboardShown, useNow, useSession, useStarting, useThreadMode, useUnsent, useView } from "../../hooks";
import { inboxActions } from "../../inbox-actions";
import { askStopChat, useBots, useRights } from "../../bots";
import { follow, openBot } from "../../links";
import { session } from "../../session";
import { GUTTER } from "../../theme";
import { openSearch } from "../../search";
import { AllThreadsRow, MOST, ThreadActions, ThreadRow, useOpenThread } from "../../threads";
import { notIn, type Box, type Unsent } from "../../writing";
import { Composer, Editor } from "../../ui/composer";
import { chevronIcon, Glyph, mailIcon, Mark } from "../../ui/glyphs";
import { Menu, MenuItem, usePick } from "../../ui/menu";
import { Message, Pending } from "../../ui/message";
import { ConnNote, Fade, Header, Notice } from "../../ui/parts";
import { T } from "../../ui/text";

const PAGE = 50;
const NO_THREAD = "Only members can start a thread here";
/** How long a message a jump landed on stays marked. */
const FLASH_MS = 1600;
const none: ChatMessage[] = [];
const noChats: Chat[] = [];

type Line = ChatMessage | Unsent;
/** A message keeps its place in the list as it turns from sending to sent. */
const keyOf = (l: Line) => ("key" in l ? l.key : (l.sender.startsWith("bot:") ? undefined : flagsOf(l).idempotency_key) ?? String(l.id));

/** The message box of a thread or a bot that has no chat yet: the draft's place, apart from every chat's. */
const boxOf = (root: number) => -root;
const boxWith = (bot: string) => `bot:${bot}`;

const ICONS: Record<MessageAction, Icon> = { reply: actionIcons.reply, thread: actionIcons.thread, text: actionIcons.copy, edit: actionIcons.rename, delete: actionIcons.delete };

/** What the bot does now; a tap opens that run, or the last one. What it does here can be stopped. `named`: the header has the bot's name, and the line no room for it. */
function StatusLine({ chat, named }: { chat: Chat; named: boolean }) {
  const { sync } = useSession();
  const offline = sync.phase === "offline";
  const rights = useRights();
  const b = useBots()?.find((x) => x.name === botsOf(chat)[0]);
  const state = botState(chat.status);
  const working = state === "working";
  const liveWorking = working && !offline;
  const label = working && offline ? "Was working" : STATE_LABEL[state];
  const bot = botsOf(chat)[0];
  const run = useView(bot ? { kind: "runs.list", source: "bot", bot, context: `axe_chat:${chat.id}`, limit: 1 } : null)?.runs[0];
  if (!bot) return null;
  // The chat's status can come before its new run: the last one is not what the bot does now.
  const opens = !!run && run.live === working;
  const stop = opens && liveWorking && b && !rights.gone.has("stopBot");
  return (
    <View style={s.statusLine}>
      <Pressable
        accessible
        accessibilityRole={opens ? "button" : undefined}
        accessibilityLabel={`${bot} ${label}${opens ? `, open ${working ? "this run" : "the last run"}` : ""}`}
        disabled={!opens}
        onPress={() => run && void follow(`run:bot/${run.id}`)}
        style={({ pressed }) => [s.status, pressed && s.pressed]}
      >
        <Mark working={liveWorking} color={liveWorking ? "textPrimary" : "textTertiary"} size={15} />
        {!named && (
          <T size="sub" numberOfLines={1} maxFontSizeMultiplier={MOST} weight="500" color={liveWorking ? "textPrimary" : "textSecondary"} style={s.name}>
            {bot}
          </T>
        )}
        <T size="sub" numberOfLines={1} maxFontSizeMultiplier={MOST} color="textTertiary">
          {label}
        </T>
        {opens && <Glyph icon={chevronIcon} size={12} />}
      </Pressable>
      {stop && (
        <Pressable
          testID="stop-run"
          accessibilityRole="button"
          accessibilityLabel="Stop run"
          accessibilityState={{ disabled: !rights.can("stopBot") }}
          disabled={!rights.can("stopBot") || rights.busy(`stop ${bot}`)}
          onPress={() => askStopChat(b, chat.id, liveRuns(bot, [run], []))}
          style={({ pressed }) => [s.stop, pressed && s.pressed]}
        >
          <Glyph icon={botIcons.stop} color={rights.can("stopBot") ? "textSecondary" : "textTertiary"} />
          <T size="sub" numberOfLines={1} maxFontSizeMultiplier={MOST} weight="500" color={rights.can("stopBot") ? "textSecondary" : "textTertiary"}>
            Stop run
          </T>
        </Pressable>
      )}
    </View>
  );
}

/** A thread's first message, which lives in the chat above it, and that chat's messages. */
function useRoot(rootId: number | null, parentId: number | null): { root: ChatMessage | undefined; above: ChatMessage[] } {
  const parent = useView(rootId !== null && parentId ? { kind: "chat.messages", chatId: parentId, limit: PAGE } : null);
  const above = parent?.messages ?? none;
  const root = above.find((m) => m.id === rootId);
  const missing = parent?.status === "ready" && !root && parent.hasMore;
  useEffect(() => {
    if (missing && parentId && rootId !== null) void act({ type: "loadMessagesUntil", chatId: parentId, targetId: rootId });
  }, [missing, parentId, rootId]);
  return { root, above };
}

/** What the title opens: the chat's threads, its bot's runs and page, and what can be done with the open thread. */
function TitleMenu({ chat, known, thread, at, editable, onProblem, onClose }: { chat: Chat; known: Chat[]; thread: Chat | null; at: number; editable?: Chat; onProblem: (problem: string) => void; onClose: () => void }) {
  const open = useOpenThread(chat.id, !!thread);
  const threads = useInlineThreads(chat.id, known);
  const count = Math.max(chat.thread_summary?.total ?? 0, threads.length);
  const now = useNow();
  return (
    <Menu label="Threads, runs and settings" at={at} side="center" onClose={onClose}>
      {count > 0 && (
        <T size="sub" weight="500" color="textTertiary" accessibilityRole="header" style={s.section}>
          Threads
        </T>
      )}
      <Picked>
        {(pick) => (
          <>
            {threads.map((t) => (
              <ThreadRow key={t.id} t={t} now={now} onPress={() => pick(() => t.id !== thread?.id && open(t.id))} />
            ))}
            {count > 0 && <AllThreadsRow count={count} inset={GUTTER + 26} onPress={() => pick(() => router.push({ pathname: "/threads/[id]", params: { id: chat.id } }))} />}
          </>
        )}
      </Picked>
      {count > 0 && <View style={s.gap} />}
      <MenuItem icon={kindIcons.runs} label="Runs" onPress={() => router.push({ pathname: "/runs/[id]", params: { id: chat.id } })} />
      {botsOf(chat).length === 1 && <MenuItem icon={botIcons.settings} label="Settings" onPress={() => openBot(botsOf(chat)[0]!)} />}
      {editable && <ThreadActions chat={editable} onProblem={onProblem} />}
    </Menu>
  );
}

function Picked({ children }: { children: (pick: (then: () => void) => void) => React.ReactNode }) {
  return children(usePick());
}

function Reactions({ mine, onPick }: { mine: string | undefined; onPick: (emoji: string) => void }) {
  const pick = usePick();
  return (
    <View style={s.reactions}>
      {QUICK_REACTIONS.map((e) => (
        <Pressable key={e} accessibilityRole="button" accessibilityLabel={`React ${e}`} accessibilityState={{ selected: mine === e }} onPress={() => pick(() => onPick(e))} style={({ pressed }) => [s.reaction, pressed && s.pressed]}>
          <T size="head">{e}</T>
        </Pressable>
      ))}
    </View>
  );
}

/**
 * A chat, or a thread with its first message on top. With `root`, a thread that
 * does not exist yet, on that message of chat `id`: the first send makes it.
 * With `bot`, the chat with a bot that has none yet: the first send makes it too.
 */
export default function ChatScreen({ home = false }: { home?: boolean }) {
  const params = useLocalSearchParams<Choice & { inline?: string }>();
  const id = !params.id ? null : params.bot ? 0 : Number(params.id);
  const summary = useView(id ? { kind: "chats.summary" } : null);
  const parent = params.root ? id : summary?.chats.find((c) => c.id === id)?.parent_chat_id ?? (Number(params.parent) || null);
  return (
    <Panes
      id={params.root ? 0 : id}
      parent={parent}
      home={home}
      inline={!!params.inline}
      conversation={(above, visible, onBack) => (
        <ConversationPane params={above ? { id: String(parent) } : params} attended={visible} onBack={onBack} />
      )}
    />
  );
}

type ConversationProps = { params: Choice; attended: boolean; onBack?: () => void };
type Created = { id: number; box: Box };

/** A different choice gets a fresh conversation. The first send only gives this one an id. */
function ConversationPane(props: ConversationProps) {
  const { bot, root, id } = props.params;
  const box = bot ? boxWith(bot) : root ? boxOf(Number(root)) : Number(id);
  const [created, setCreated] = useState<Created>();
  return <Conversation key={box === created?.id ? created.box : box} {...props} box={box} onCreated={setCreated} />;
}

function Conversation({ params, attended, onBack, box, onCreated }: ConversationProps & { box: Box; onCreated: (chat: Created) => void }) {
  const choose = useContext(Choose);
  const sideSearch = useContext(SideSearch);
  const newBot = params.bot ?? null;
  const id = newBot !== null ? 0 : Number(params.id);
  const draftRoot = params.root ? Number(params.root) : null;
  const { conn, sync } = useSession();
  const me = conn.principal;
  const summary = useView({ kind: "chats.summary" });
  const chats = summary?.chats ?? noChats;
  const direct = chats.find((c) => c.id === id);
  const parentId = draftRoot !== null ? id : (direct?.parent_chat_id ?? (params.parent ? Number(params.parent) : null));
  const threads = useView(!direct && parentId ? { kind: "chat.threads", parentChatId: parentId, archived: true, limit: 200 } : null);
  const chat = direct ?? threads?.chats.find((c) => c.id === id);
  const parent = chats.find((c) => c.id === parentId);
  const view = useView(draftRoot !== null || newBot !== null ? null : { kind: "chat.messages", chatId: id, limit: PAGE });
  const messages = view?.messages ?? none;
  const thread = draftRoot !== null || (chat ? isThread(chat) : parentId !== null);
  const { root, above } = useRoot(draftRoot ?? (thread ? (chat?.root_message_id ?? null) : null), thread ? parentId : null);

  const refKeys = useMemo(() => [...new Set((root ? [root, ...messages] : messages).flatMap(refsOf))].slice(-100), [messages, root]);
  const refs = useView(refKeys.length ? { kind: "refs.batch", refs: refKeys } : null)?.refs;

  // As Desktop: what is on the screen is read, unless it is one's own or a chat one only watches.
  const last = messages.at(-1);
  const readOnly = newBot === null && (!chat || isReadOnly(parent ?? chat, me));
  const locked = readOnly || !!chat?.archived_at;
  const canThread = !!chat && !locked && !thread && takesThreads(chat, conn.capabilities);
  const starting = useStarting(box);
  const suppressRead = useRef(false);
  useEffect(() => {
    if (!suppressRead.current && attended && last && !readOnly && last.sender !== me) void act({ type: "markRead", chatId: id, seq: last.id });
  }, [attended, id, last, me, readOnly]);

  // What was not sent stays below what was; one already in the list is not shown twice.
  const written = useUnsent(box);
  const unsent = useMemo(() => notIn(written, messages, me), [written, messages, me]);
  useEffect(() => {
    if (unsent !== written) session.writing.arrived(id, messages);
  }, [id, messages, unsent, written]);
  const lines = useMemo<Line[]>(() => [...messages, ...unsent].reverse(), [messages, unsent]);
  const list = useRef<FlatList<Line>>(null);

  const [problem, setProblem] = useState("");
  // Why a thread did not start goes with its mode.
  const threadMode = useThreadMode(box);
  useEffect(() => setProblem(""), [threadMode]);
  const [creating, setCreating] = useState(false);
  const navigation = useNavigation();
  /** Give the draft its chat id on this screen, even if another lies on top. */
  const goTo = useCallback((chatId: number) => {
    onCreated({ id: chatId, box });
    const params = draftRoot === null ? { bot: undefined } : { parent: String(id), root: undefined };
    (navigation.setParams as unknown as (p: object) => void)({ id: String(chatId), ...params });
  }, [navigation, onCreated, box, draftRoot, id]);
  const there = useRef(true);
  useEffect(() => {
    there.current = true;
    return () => void (there.current = false);
  }, []);
  const onThread = useOpenThread(id);
  const send = useCallback(async () => {
    setProblem("");
    if (newBot !== null) {
      // The text stays in the box until the chat is there; the server gives the chat it has, so asking again makes no second one.
      setCreating(true);
      const r = await act({ type: "pairChat", bot: newBot });
      setCreating(false);
      if (!r.ok) return setProblem(chatNotOpened(newBot, r.status === 403 ? "your API key does not allow it" : r.error));
      session.writing.move(boxWith(newBot), r.value.id);
      session.writing.send(r.value.id);
      if (there.current) goTo(r.value.id);
      return;
    }
    if (canThread && session.writing.threadIn(id)) {
      const r = await session.writing.startThread(id);
      if (!r) return;
      if (!r.ok) return setProblem(r.status === 403 ? NO_THREAD : `Thread not started: ${r.error}`);
      // Whoever went elsewhere meanwhile stays there.
      if (!there.current || !navigation.isFocused()) return;
      if (!choose) Keyboard.dismiss();
      onThread(r.value.id);
      return;
    }
    if (draftRoot === null) {
      session.writing.send(id);
      list.current?.scrollToOffset({ offset: 0, animated: true });
      return;
    }
    // The text stays in the box until the thread is there; asking again finds the same one.
    setCreating(true);
    const r = await act({ type: "openThread", chatId: id, msgId: draftRoot });
    setCreating(false);
    if (!r.ok) return setProblem(r.status === 403 ? NO_THREAD : r.error);
    session.writing.move(boxOf(draftRoot), r.value.id);
    session.writing.send(r.value.id);
    if (there.current && navigation.isFocused()) goTo(r.value.id);
  }, [id, draftRoot, newBot, canThread, navigation, goTo, choose, onThread]);
  // The chat was made elsewhere meanwhile, or was there and not known yet.
  const own = newBot === null ? null : (chatWith(chats, newBot, me)?.id ?? null);
  useEffect(() => {
    if (own === null || newBot === null || creating) return;
    if (session.writing.has(boxWith(newBot))) session.writing.move(boxWith(newBot), own);
    setProblem("");
    goTo(own);
  }, [own, newBot, creating, goTo]);
  const retry = useCallback((key: string) => session.writing.retry(id, key), [id]);
  const putBack = useCallback((key: string) => session.writing.edit(id, key), [id]);
  const byId = useMemo(() => new Map(messages.map((m) => [m.id, m])), [messages]);
  const presses = useMemo(() => pressesIn(messages), [messages]);
  const rootPress = useMemo(() => (root ? pressesIn(above).get(root.id) : undefined), [above, root]);
  const older = useCallback(() => {
    if (view?.hasMore && !view.loadingOlder) void act({ type: "loadOlderMessages", chatId: id });
  }, [id, view?.hasMore, view?.loadingOlder]);

  // A jump to a message: older ones load first, then the list goes there and marks it.
  const [target, setTarget] = useState<number | null>(null);
  const [flash, setFlash] = useState<number | null>(null);
  const jump = useCallback(
    (to: number) =>
      void act({ type: "loadMessagesUntil", chatId: id, targetId: to }).then((r) => {
        if (r.ok && r.value.found) setTarget(to);
      }),
    [id],
  );
  const asked = params.at ? Number(params.at) : null;
  useEffect(() => {
    if (asked !== null) jump(asked);
  }, [asked, params.jump, jump]);
  const targetAt = target === null ? -1 : lines.findIndex((l) => "id" in l && l.id === target);
  useEffect(() => {
    if (targetAt < 0) return;
    list.current?.scrollToIndex({ index: targetAt, viewPosition: 0.5, animated: true });
    setFlash(target);
    setTarget(null);
  }, [target, targetAt]);
  useEffect(() => {
    if (flash === null) return;
    const t = setTimeout(() => setFlash(null), FLASH_MS);
    return () => clearTimeout(t);
  }, [flash]);

  // The chat above, at this thread's first message: the screen it was opened from, when that is the chat.
  const showInChat = (at: number) => {
    const params = { at: String(at), jump: String(Date.now()) };
    const source = previousChat(navigation.getState(), parentId);
    if (source) {
      navigation.dispatch({ type: "SET_PARAMS", payload: { params }, source });
      router.back();
    } else if (choose) choose({ id: String(parentId), ...params });
    else router.replace({ pathname: "/chat/[id]", params: { id: parentId!, ...params } });
  };

  // What is done with one message.
  const [held, setHeld] = useState<{ m: ChatMessage; y: number } | null>(null);
  const [failed, setFailed] = useState<{ id: number; error: string } | null>(null);
  const [editing, setEditing] = useState<ChatMessage | null>(null);
  const [saving, setSaving] = useState(false);
  const change = useCallback(async (m: ChatMessage, body: { text: string } | { react: string } | { delete: true }) => {
    setFailed(null);
    const r = await act({ type: "editMessage", chatId: m.chat_id, msgId: m.id, body });
    if (!r.ok) setFailed({ id: m.id, error: r.error });
    return r.ok;
  }, []);
  const react = useCallback((m: ChatMessage, emoji: string) => void change(m, { react: emoji }), [change]);
  const hold = useCallback((m: ChatMessage, y: number) => setHeld({ m, y }), []);
  const save = async (text: string) => {
    if (!editing) return;
    setSaving(true);
    const ok = await change(editing, { text });
    setSaving(false);
    if (ok) setEditing(null);
  };
  const run = (m: ChatMessage, a: MessageAction) => {
    if (a === "reply") {
      setEditing(null);
      session.writing.setReply(id, { id: m.id, sender: m.sender, text: snippetOf(m) });
    } else if (a === "thread") {
      if (hasReplies(m)) onThread(m.thread!.chat_id);
      else if (choose) choose({ id: String(id), root: String(m.id) });
      else router.push({ pathname: "/chat/[id]", params: { id, root: m.id } });
    } else if (a === "text") void Clipboard.setStringAsync(m.text);
    else if (a === "edit") setEditing(m);
    else
      Alert.alert(DELETE_QUESTION.title, DELETE_QUESTION.detail, [
        { text: "Cancel", style: "cancel" },
        { text: DELETE_QUESTION.confirm, style: "destructive", onPress: () => void change(m, { delete: true }) },
      ]);
  };

  const above_ = parent ?? chat;
  const title = draftRoot !== null ? "Thread" : newBot !== null ? newBot : !chat ? "" : thread ? displayThreadTitle(chat) : chatTitle(chat, me);
  const total = chat?.thread_summary?.total ?? 0;
  const subtitle = thread ? (above_ ? (parent ? chatTitle(parent, me) : botsOf(above_)[0]) : undefined) : readOnly && chat ? "Read-only" : total > 0 ? pluralThreads(total) : undefined;
  const loaded = newBot !== null ? summary?.status === "ready" : view?.status === "ready";
  const [menu, setMenu] = useState(false);
  const [header, setHeader] = useState(60);
  const owner = thread ? parent : chat;

  // The keyboard covers the bottom inset: the box keeps no room for both.
  const insets = useSafeAreaInsets();
  const keyboard = useKeyboardShown();
  // At the largest text sizes the box needs the room of the line above it.
  const large = useWindowDimensions().fontScale >= 2;
  const rootHeld = held !== null && held.m.id === root?.id;

  const inboxGroup = params.inboxGroup;
  const inboxTitle = params.inboxTitle || title;
  const inboxUpto = Number(params.inboxUpto) || 0;
  const leaveInboxChat = onBack ?? navBack;
  const inboxHeaderActions = inboxGroup ? (
    <View style={s.inboxActions}>
      <Pressable
        testID="inbox-header-unread"
        accessibilityRole="button"
        accessibilityLabel="Mark as unread"
        onPress={() => {
          suppressRead.current = true;
          void inboxActions.markUnread(inboxGroup);
          leaveInboxChat();
        }}
        style={({ pressed }) => [s.inboxBtn, pressed && s.pressed]}
      >
        <Glyph icon={mailIcon} size={20} color="textPrimary" />
      </Pressable>
      <Pressable
        testID="inbox-header-archive"
        accessibilityRole="button"
        accessibilityLabel="Archive"
        onPress={() => {
          suppressRead.current = true;
          void inboxActions.archive(inboxGroup, inboxTitle, inboxUpto);
          leaveInboxChat();
        }}
        style={({ pressed }) => [s.inboxBtn, pressed && s.pressed]}
      >
        <Glyph icon={actionIcons.archive} size={20} color="textPrimary" />
      </Pressable>
    </View>
  ) : undefined;

  return (
    <View style={[s.fill, { paddingTop: insets.top }]}>
      <View onLayout={(e) => setHeader(e.nativeEvent.layout.height)}>
        <Header
          title={title}
          subtitle={subtitle}
          onBack={onBack}
          onTitle={owner ? () => setMenu(true) : newBot !== null ? () => openBot(newBot) : undefined}
          titleHint={owner ? "Threads, runs and settings" : "Settings"}
          onSearch={onBack && !sideSearch ? openSearch : undefined}
          right={inboxHeaderActions}
        />
      </View>
      <ConnNote conn={conn} onRetry={session.retry} />
      {lines.length || root ? (
        <View style={s.fill}>
          <FlatList
            ref={list}
            testID="messages"
            inverted
            // On iPad a tap above the widening list can send it back to the latest message.
            scrollsToTop={!choose}
            data={lines}
            keyExtractor={keyOf}
            keyboardShouldPersistTaps="handled"
            keyboardDismissMode="on-drag"
            contentContainerStyle={s.list}
            windowSize={5}
            initialNumToRender={12}
            maxToRenderPerBatch={6}
            maintainVisibleContentPosition={{ minIndexForVisible: 0, autoscrollToTopThreshold: 120 }}
            onEndReached={older}
            onEndReachedThreshold={0.6}
            onScrollToIndexFailed={({ index, averageItemLength }) => {
              // Not drawn yet: near it first, then to it.
              list.current?.scrollToOffset({ offset: index * averageItemLength, animated: false });
              setTimeout(() => list.current?.scrollToIndex({ index, viewPosition: 0.5, animated: true }), 120);
            }}
            renderItem={({ item: m }) =>
              "key" in m ? (
                <Pending u={m} me={me} onRetry={retry} onEdit={putBack} />
              ) : (
                <Message
                  m={m}
                  me={me}
                  refs={refs}
                  quoted={m.reply_to != null ? byId.get(m.reply_to) : undefined}
                  onThread={thread ? undefined : onThread}
                  busy={!!m.thread && chats.some((c) => c.id === m.thread!.chat_id && botState(c.status) === "working")}
                  locked={locked}
                  last={presses.get(m.id)}
                  flash={flash === m.id}
                  problem={failed?.id === m.id ? failed.error : undefined}
                  onHold={hold}
                  onQuoted={jump}
                  onReact={react}
                />
              )
            }
            ListFooterComponent={
              root && !view?.hasMore ? (
                <View>
                  <Message m={root} me={me} refs={refs} quoted={above.find((m) => m.id === root.reply_to)} locked={readOnly} last={rootPress} problem={failed?.id === root.id ? failed.error : undefined} onHold={hold} onReact={react} />
                  <T size="small" color="textTertiary" style={s.replies}>
                    {messages.length ? pluralReplies(messages.length) : "No replies yet"}
                  </T>
                </View>
              ) : undefined
            }
          />
          <Fade />
          <Fade bottom />
        </View>
      ) : (
        <Notice
          title={
            view?.error
              ? "Couldn't load this chat"
              : loaded
                ? readOnly || thread
                  ? "No messages yet"
                  : startWith(title)
                : conn.status === "offline" || sync.phase === "offline"
                  ? "Not saved on this device"
                  : conn.status === "connected"
                    ? "Loading…"
                    : ""
          }
          detail={view?.error ?? undefined}
        />
      )}
      <View style={{ flexShrink: 1, paddingBottom: keyboard ? 0 : insets.bottom }}>
        {!!problem && (
          <T size="sub" color="statusDanger" accessibilityRole="alert" style={s.problem}>
            {problem}
          </T>
        )}
        {chat && !readOnly && draftRoot === null && !(keyboard && large) && <StatusLine chat={chat} named={large && [title, subtitle].includes(botsOf(chat)[0])} />}
        {(chat || newBot !== null) &&
          !readOnly &&
          (chat?.archived_at ? (
            <T size="sub" color="textTertiary" style={s.problem}>
              {thread ? "This thread is archived and cannot receive messages." : "This chat is archived and cannot receive messages."}
            </T>
          ) : editing ? (
            <Editor key={editing.id} m={editing} busy={saving} onSave={(text) => void save(text)} onClose={() => setEditing(null)} />
          ) : (
            <Composer open={draftRoot !== null || newBot !== null} chat={box} me={me} label={thread ? "Reply in thread" : `Message ${title}`} threads={canThread} sending={creating || starting || unsent.some((u) => u.state === "sending")} onSend={() => void send()} />
          ))}
      </View>
      {menu && owner && (
        <TitleMenu
          chat={owner}
          known={chats}
          thread={thread ? (chat ?? null) : null}
          at={insets.top + header}
          editable={!readOnly && draftRoot === null && chat && (thread || chat.archived_at) && !isReadOnly(chat, me) ? chat : undefined}
          onProblem={setProblem}
          onClose={() => setMenu(false)}
        />
      )}
      {held && (
        <Menu label="Message actions" at={held.y} side={held.m.sender === me ? "right" : "left"} onClose={() => setHeld(null)}>
          {!(rootHeld ? readOnly : locked) && <Reactions mine={flagsOf(held.m).reactions?.[me]} onPick={(e) => react(held.m, e)} />}
          {rootHeld && parentId !== null && <MenuItem icon={actionIcons.show} label="Show in chat" onPress={() => showInChat(held.m.id)} />}
          {messageActions(held.m, { me, readOnly: rootHeld ? readOnly : locked, inThread: thread, root: rootHeld }).map((a) => (
            <MenuItem key={a} icon={ICONS[a]} label={ACTION_WORDS[a]} danger={a === "delete"} onPress={() => run(held.m, a)} />
          ))}
        </Menu>
      )}
    </View>
  );
}

const s = StyleSheet.create({
  fill: { flex: 1 },
  pressed: { opacity: 0.6 },
  list: { paddingHorizontal: GUTTER, paddingVertical: 8 },
  problem: { paddingHorizontal: GUTTER, paddingBottom: 12 },
  replies: { paddingTop: 14, paddingBottom: 6 },
  statusLine: { flexDirection: "row", alignItems: "center" },
  stop: { flexDirection: "row", alignItems: "center", gap: 7, minHeight: controlHeight.touch, paddingHorizontal: GUTTER },
  name: { flexShrink: 1 },
  status: { flex: 1, flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: GUTTER, paddingVertical: 10, minHeight: controlHeight.touch },
  section: { paddingHorizontal: GUTTER, paddingTop: 6, paddingBottom: 2 },
  gap: { height: 12 },
  reactions: { flexDirection: "row", justifyContent: "space-around", paddingHorizontal: 8 },
  reaction: { minWidth: controlHeight.touch, minHeight: controlHeight.touch, alignItems: "center", justifyContent: "center" },
  inboxActions: { flexDirection: "row", alignItems: "center" },
  inboxBtn: { width: controlHeight.touch, height: controlHeight.touch, alignItems: "center", justifyContent: "center" },
});
