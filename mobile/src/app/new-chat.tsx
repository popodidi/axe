/** New chat: the bots, those without a chat first. Each has one main chat, so this is the short way there. */
import { newChatBots, type NewChatBot } from "@axe-os/client-core";
import { actionIcons } from "@axe-os/tokens";
import { router } from "expo-router";
import { useMemo, useState } from "react";
import { FlatList, Keyboard, KeyboardAvoidingView, Platform, Pressable, StyleSheet, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { back } from "../back";
import { useSession, useSignedIn, useView } from "../hooks";
import { SheetFrame } from "../item/frame";
import { missingOf, Problem, SheetContext, Top } from "../item/sheet";
import { session } from "../session";
import { BOTS_DETENTS } from "../sheet-size";
import { GUTTER, useTheme } from "../theme";
import { openChat, openNewChat, Tile } from "../threads";
import { composeIcon, Glyph, useScale } from "../ui/glyphs";
import { T } from "../ui/text";

const ROW = 56;
/** More bots than the sheet shows at once get a filter. */
const FEW = 8;
const sheet = { shown: true, close: back };

function pick(b: NewChatBot) {
  Keyboard.dismiss();
  back();
  if (b.chatId === null) openNewChat(b.name);
  else openChat(b.chatId);
}

function Bot({ b }: { b: NewChatBot }) {
  const scale = useScale();
  const more = [b.chatId === null && "New", b.paused && "Paused"].filter(Boolean).join(" · ");
  return (
    <Pressable testID={`bot-${b.name}`} accessibilityRole="button" accessibilityLabel={[b.name, b.chatId === null && "New", b.paused && "Paused"].filter(Boolean).join(", ")} onPress={() => pick(b)} style={({ pressed }) => [s.row, { minHeight: ROW * scale }, pressed && s.pressed]}>
      <Tile name={b.name} working={false} />
      <T size="row" numberOfLines={scale > 1.3 ? 2 : 1} style={s.fill}>
        {b.name}
      </T>
      {!!more && (
        <T size="sub" color="textTertiary">
          {more}
        </T>
      )}
    </Pressable>
  );
}

function Bots() {
  const theme = useTheme();
  const { bottom } = useSafeAreaInsets();
  const me = useSession().conn.principal;
  const bots = useView({ kind: "bots.list" });
  const chats = useView({ kind: "chats.summary" });
  const [query, setQuery] = useState("");
  const all = useMemo(() => newChatBots(bots?.bots ?? [], chats?.chats ?? [], me), [bots, chats, me]);
  const found = useMemo(() => (query.trim() ? newChatBots(bots?.bots ?? [], chats?.chats ?? [], me, query) : all), [all, bots, chats, me, query]);
  if (bots?.refused && !bots.bots.length) return <Problem text="Your API key does not allow reading this server's bots." onRetry={() => session.hub.touch("bots", { force: true })} />;
  // Which bots have a chat is known with the chats.
  const missing = missingOf(bots, !!bots && (bots.status === "ready" || bots.bots.length > 0), "Loading bots…", "Couldn't load the bots", "bots") ?? missingOf(chats, !!chats && (chats.status === "ready" || chats.chats.length > 0), "Loading bots…", "Couldn't load your chats", "chats");
  if (missing) return missing;
  return (
    <>
      {all.length > FEW && (
        <View style={[s.filter, { backgroundColor: theme.surface2 }]}>
          <Glyph icon={actionIcons.search} />
          <TextInput
            testID="bots-filter"
            accessibilityLabel="Filter bots"
            placeholder="Filter bots…"
            placeholderTextColor={theme.textTertiary}
            selectionColor={theme.accentBlue}
            value={query}
            onChangeText={setQuery}
            autoCapitalize="none"
            autoCorrect={false}
            returnKeyType="search"
            clearButtonMode="while-editing"
            maxFontSizeMultiplier={2}
            style={[s.input, { color: theme.textPrimary }]}
          />
        </View>
      )}
      <FlatList
        testID="bots"
        data={found}
        keyExtractor={(b) => b.name}
        renderItem={({ item }) => <Bot b={item} />}
        style={s.fill}
        nestedScrollEnabled
        initialNumToRender={12}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        contentContainerStyle={{ paddingBottom: Math.max(bottom, 16) }}
        ListEmptyComponent={
          <View style={s.none}>
            <T accessibilityLiveRegion="polite" color="textSecondary">
              {all.length ? `No bots matching “${query.trim()}”` : "There are no bots on this server yet. One that is added appears here."}
            </T>
          </View>
        }
      />
    </>
  );
}

export default function NewChatSheet() {
  const signedIn = useSignedIn(() => router.replace("/"));
  if (!signedIn) return null;
  return (
    <SheetContext.Provider value={sheet}>
      <SheetFrame detents={BOTS_DETENTS}>
        <Top icon={<Glyph icon={composeIcon} size={20} color="textSecondary" />} title="New chat" subtitle="Pick a bot to write to" />
        <KeyboardAvoidingView behavior="padding" enabled={Platform.OS === "ios"} style={s.fill}>
          <Bots />
        </KeyboardAvoidingView>
      </SheetFrame>
    </SheetContext.Provider>
  );
}

const s = StyleSheet.create({
  fill: { flex: 1 },
  pressed: { opacity: 0.6 },
  row: { flexDirection: "row", alignItems: "center", gap: 12, paddingHorizontal: GUTTER, paddingVertical: 6 },
  filter: { flexDirection: "row", alignItems: "center", gap: 10, marginHorizontal: 16, marginBottom: 6, borderRadius: 26, paddingHorizontal: 16, minHeight: 48 },
  input: { flex: 1, fontSize: 17, paddingVertical: 10 },
  none: { paddingHorizontal: GUTTER, paddingVertical: 12 },
});
