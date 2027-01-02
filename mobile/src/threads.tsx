/** Threads in every list: a chat's few on the home screen and in its title's menu, and all of them on their own page. */
import { isReadOnly, isThread, type Chat } from "@axe-os/api-types";
import { ACTION_WORDS, ago, allThreadsLabel, botInitials, botState, chatTitle, displayThreadTitle } from "@axe-os/client-core";
import { actionIcons, controlHeight } from "@axe-os/tokens";
import { router } from "expo-router";
import { useCallback, useContext, useState } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { act, useSession } from "./hooks";
import { Choose } from "./pane";
import { GUTTER, useTheme } from "./theme";
import { Dot, Glyph, Mark, useScale } from "./ui/glyphs";
import { Menu, MenuItem } from "./ui/menu";
import { T } from "./ui/text";

export const TILE = 38;
export const GAP = 12;
/** The most the words of a list of chats grow: at an iPhone's largest text a row still holds its name, state and time. */
export const MOST = 1.55;

export const openChat = (
  id: number,
  parent?: number | null,
  at?: number | null,
  inbox?: { group: string; title: string; upto: number },
) =>
  router.push({
    pathname: "/chat/[id]",
    params: {
      id,
      ...(parent ? { parent } : {}),
      ...(at ? { at: String(at), jump: String(Date.now()) } : {}),
      ...(inbox ? { inboxGroup: inbox.group, inboxTitle: inbox.title, inboxUpto: String(inbox.upto) } : {}),
    },
  });

/** In the title of a thread, switching threads replaces it on the phone stack. */
export function useOpenThread(parent: number, replace = false) {
  const choose = useContext(Choose);
  return useCallback((id: number) => {
    if (choose) choose({ id: String(id), parent: String(parent) });
    else if (replace) router.replace({ pathname: "/chat/[id]", params: { id, parent } });
    else openChat(id, parent);
  }, [choose, parent, replace]);
}

/** The chat with a bot that has none yet: empty, and made with its first message. */
export const openNewChat = (bot: string) => router.push({ pathname: "/chat/[id]", params: { id: "new", bot } });

export function Tile({ name, working, size = TILE }: { name: string; working: boolean; size?: number }) {
  const theme = useTheme();
  const scale = useScale();
  const px = size * scale;
  const part = px / TILE;
  const dot = Math.max(11 * part, 9 * scale);
  return (
    <View style={{ width: px, height: px }}>
      <View style={[s.tile, { borderRadius: 11 * part, backgroundColor: theme.surface2, borderColor: theme.borderColor }]}>
        <T allowFontScaling={false} weight="600" color="textSecondary" style={{ fontSize: 13.5 * part, lineHeight: 18 * part }}>
          {botInitials(name)}
        </T>
      </View>
      {working && <View style={{ position: "absolute", right: -3, bottom: -3, width: dot + 4, height: dot + 4, borderRadius: dot, borderWidth: 2, borderColor: theme.bg, backgroundColor: theme.textSecondary }} />}
    </View>
  );
}

export function Unread({ n }: { n: number }) {
  const theme = useTheme();
  const scale = useScale(MOST);
  return (
    <View accessibilityLabel={`${n} unread`} style={[s.unread, { minWidth: 22 * scale, height: 22 * scale, backgroundColor: theme.accentBlueBg, borderColor: theme.accentBlue + "66" }]}>
      <T size="small" weight="600" color="accentBlue" maxFontSizeMultiplier={MOST}>
        {n}
      </T>
    </View>
  );
}

/** Lists and the open conversation change together when the hub gets the answer. */
export function ThreadActions({ chat, onProblem }: { chat: Chat; onProblem: (problem: string) => void }) {
  const archived = !!chat.archived_at;
  const change = async () => {
    const r = await act({ type: "updateChat", chatId: chat.id, body: { archived: !archived } });
    onProblem(r.ok ? "" : r.error || (archived ? "Could not unarchive" : "Could not archive thread"));
  };
  return (
    <>
      {isThread(chat) && <MenuItem icon={actionIcons.rename} label="Rename" onPress={() => router.push({ pathname: "/rename-thread", params: { id: chat.id, title: chat.title } })} />}
      <MenuItem icon={actionIcons.archive} label={archived ? "Unarchive" : ACTION_WORDS.archive} onPress={() => void change()} />
    </>
  );
}

/** `inset`: the room before its name, where the dot of an unread one sits. */
export function ThreadRow({ t, now, inset = GUTTER, manage = false, selected = false, context, onPress }: { selected?: boolean; t: Chat; now: number; inset?: number; /** Held, it offers what Desktop's row does. */ manage?: boolean; /** In Archived, the chat it belongs to. */ context?: string; onPress: () => void }) {
  const theme = useTheme();
  const { conn, sync } = useSession();
  const me = conn.principal;
  const offline = sync.phase === "offline";
  const [menu, setMenu] = useState<number | null>(null);
  const [problem, setProblem] = useState("");
  const scale = useScale();
  const unread = t.unread > 0;
  const working = botState(t.status) === "working";
  const liveWorking = working && !offline;
  const title = isThread(t) ? displayThreadTitle(t) : chatTitle(t, me);
  const time = ago(t.updated_at, now);
  const held = manage && !isReadOnly(t, me);
  return (
    <>
      <Pressable
        accessibilityState={{ selected }}
        testID={isThread(t) ? `thread-${t.id}` : `archived-chat-${t.id}`}
        accessibilityRole="button"
        accessibilityLabel={[title, context ?? (t.archived_at && "Archived"), working && (offline ? "Was working" : "Working"), unread && `${t.unread} unread`, time].filter(Boolean).join(", ")}
        accessibilityActions={held ? [{ name: "longpress", label: isThread(t) ? "Thread actions" : "Chat actions" }] : undefined}
        onAccessibilityAction={held ? () => setMenu(200) : undefined}
        onPress={onPress}
        onLongPress={held ? (e) => setMenu(e.nativeEvent.pageY) : undefined}
        style={({ pressed }) => [s.thread, selected && { backgroundColor: theme.surface1 }, { minHeight: controlHeight.touch * scale }, pressed && s.pressed]}
      >
        <View style={[s.dot, { width: inset }]}>{unread && <Dot color="accentBlue" size={7} />}</View>
        <View style={s.fill}>
          <T numberOfLines={context || scale > 1.3 ? 2 : 1} maxFontSizeMultiplier={MOST} weight={unread ? "600" : "400"} color={context || unread ? "textPrimary" : t.archived_at ? "textTertiary" : "textSecondary"}>
            {title}
          </T>
          {context && <T size="sub" color="textTertiary" numberOfLines={1} maxFontSizeMultiplier={MOST}>{context}</T>}
        </View>
        {!context && t.archived_at && (
          <T size="sub" color="textTertiary" maxFontSizeMultiplier={MOST}>
            Archived
          </T>
        )}
        {liveWorking && <Mark working />}
        {unread && <Unread n={t.unread} />}
        <T size="sub" color="textTertiary" maxFontSizeMultiplier={MOST} weight={unread ? "600" : "400"}>
          {time}
        </T>
      </Pressable>
      {!!problem && (
        <T size="sub" color="statusDanger" accessibilityRole="alert" style={{ paddingLeft: inset, paddingRight: GUTTER }}>
          {problem}
        </T>
      )}
      {menu !== null && (
        <Menu label={title} at={menu} side="right" onClose={() => setMenu(null)}>
          <ThreadActions chat={t} onProblem={setProblem} />
        </Menu>
      )}
    </>
  );
}

/** Opens the page of all of a chat's threads. */
export function AllThreadsRow({ count, inset = GUTTER, onPress }: { count: number; inset?: number; onPress: () => void }) {
  const scale = useScale();
  const label = allThreadsLabel(count);
  return (
    <Pressable testID="all-threads" accessibilityRole="button" accessibilityLabel={label} onPress={onPress} style={({ pressed }) => [s.thread, { minHeight: controlHeight.touch * scale }, pressed && s.pressed]}>
      <View style={[s.dot, { width: inset }]}>
        <Glyph icon={actionIcons.search} size={15} />
      </View>
      <T size="body" color="textTertiary" maxFontSizeMultiplier={MOST} style={s.fill}>
        {label}
      </T>
    </Pressable>
  );
}

const s = StyleSheet.create({
  fill: { flex: 1 },
  pressed: { opacity: 0.6 },
  tile: { flex: 1, borderWidth: 1, alignItems: "center", justifyContent: "center" },
  unread: { borderRadius: 40, borderWidth: 1, paddingHorizontal: 6, alignItems: "center", justifyContent: "center" },
  thread: { flexDirection: "row", alignItems: "center", gap: 8, paddingRight: GUTTER, paddingVertical: 6 },
  dot: { alignItems: "flex-end", paddingRight: 10, marginRight: -8 },
});
