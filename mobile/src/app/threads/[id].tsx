/** All threads of a chat: Desktop's page in its chat list, with the filter and the archived ones. */
import { chatTitle, noThreads, pluralThreads } from "@axe-os/client-core";
import { actionIcons, colors, controlHeight, headerIcons } from "@axe-os/tokens";
import { useLocalSearchParams } from "expo-router";
import { useState } from "react";
import { FlatList, KeyboardAvoidingView, Platform, Pressable, StyleSheet, Switch, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { back } from "../../back";
import { useAllThreads, useKeyboardShown, useNow, useSession, useView } from "../../hooks";
import { session } from "../../session";
import { GUTTER, useTheme } from "../../theme";
import { openChat, ThreadRow, Tile } from "../../threads";
import { Glyph } from "../../ui/glyphs";
import { ConnNote, Fade, Notice } from "../../ui/parts";
import { T } from "../../ui/text";

export default function ThreadsScreen() {
  const id = Number(useLocalSearchParams<{ id: string }>().id);
  const theme = useTheme();
  const { conn } = useSession();
  const [query, setQuery] = useState("");
  const [archived, setArchived] = useState(false);
  const { threads, more, next, loading, loadingMore, error } = useAllThreads(id, query, archived);
  const chat = useView({ kind: "chats.summary" })?.chats.find((c) => c.id === id);
  const now = useNow();
  const insets = useSafeAreaInsets();
  const keyboard = useKeyboardShown();
  const title = chat ? chatTitle(chat, conn.principal) : "";
  // How many are archived is known once they are all loaded; a filter does not change it.
  const [put, setPut] = useState(0);
  const all = archived && !query.trim() && !loading && !next ? threads.filter((t) => t.archived_at).length : put;
  if (all !== put) setPut(all);
  const total = Math.max(chat?.thread_summary?.total ?? 0, archived ? 0 : threads.length);
  const count = pluralThreads(total) + (archived && put ? `, ${put} archived` : "");
  const says = loading ? "Loading threads…" : (error ?? noThreads(query));
  return (
    <KeyboardAvoidingView behavior="padding" style={[s.fill, { paddingTop: insets.top }]}>
      <View style={s.header}>
        <Pressable accessibilityRole="button" accessibilityLabel="Back" onPress={back} style={({ pressed }) => [s.back, { backgroundColor: theme.surface1 }, pressed && s.pressed]}>
          <Glyph icon={headerIcons.back} color="textPrimary" size={20} />
        </Pressable>
        <Tile name={title} working={false} />
        <View style={s.fill}>
          <T weight="600" numberOfLines={1} accessibilityRole="header">
            {title}
          </T>
          <T size="small" color="textTertiary" numberOfLines={1}>
            {count}
          </T>
        </View>
      </View>
      <ConnNote conn={conn} onRetry={session.retry} />
      <View style={[s.filter, { backgroundColor: theme.surface2 }]}>
        <Glyph icon={actionIcons.search} />
        <TextInput
          accessibilityLabel={`Filter threads in ${title}`}
          placeholder={`Filter ${title} threads…`}
          placeholderTextColor={theme.textTertiary}
          selectionColor={theme.accentBlue}
          value={query}
          onChangeText={setQuery}
          autoCapitalize="none"
          autoCorrect={false}
          returnKeyType="search"
          clearButtonMode="while-editing"
          style={[s.input, { color: theme.textPrimary }]}
        />
      </View>
      <View style={s.fill}>
        <FlatList
          testID="threads"
          data={threads}
          keyExtractor={(t) => String(t.id)}
          renderItem={({ item: t }) => <ThreadRow t={t} now={now} inset={GUTTER + 14} onPress={() => openChat(t.id, id)} />}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="on-drag"
          contentContainerStyle={[s.list, !threads.length && s.grow]}
          onEndReached={more}
          onEndReachedThreshold={0.6}
          ListEmptyComponent={<Notice title={says} />}
          ListFooterComponent={
            loadingMore ? (
              <T size="sub" color="textTertiary" style={s.more}>
                Loading more…
              </T>
            ) : undefined
          }
        />
        <Fade />
      </View>
      <View style={[s.archived, { paddingBottom: keyboard ? 0 : insets.bottom }]}>
        <T style={s.fill} accessible={false} onPress={() => setArchived(!archived)}>
          Include archived
        </T>
        <Switch accessibilityLabel="Include archived" value={archived} onValueChange={setArchived} trackColor={{ true: theme.accentTeal, false: theme.surface3 }} thumbColor={Platform.OS === "android" ? colors.light.surface1 : undefined} />
      </View>
    </KeyboardAvoidingView>
  );
}

const s = StyleSheet.create({
  fill: { flex: 1 },
  grow: { flexGrow: 1 },
  pressed: { opacity: 0.6 },
  header: { flexDirection: "row", alignItems: "center", gap: 12, paddingHorizontal: 16, paddingVertical: 8 },
  back: { width: controlHeight.touch, height: controlHeight.touch, borderRadius: 22, alignItems: "center", justifyContent: "center" },
  filter: { flexDirection: "row", alignItems: "center", gap: 10, marginHorizontal: 16, marginTop: 4, marginBottom: 4, borderRadius: 26, paddingHorizontal: 16, minHeight: 48 },
  input: { flex: 1, fontSize: 17, paddingVertical: 10 },
  list: { paddingVertical: 8 },
  more: { textAlign: "center", paddingVertical: 12 },
  archived: { flexDirection: "row", alignItems: "center", gap: 12, minHeight: 56, paddingHorizontal: GUTTER },
});
