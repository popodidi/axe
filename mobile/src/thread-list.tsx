/** All threads of a chat: Desktop's page in its chat list, with the filter and the archived ones. */
import { chatTitle, noThreads, pluralThreads } from "@axe-os/client-core";
import { actionIcons, colors, controlHeight, headerIcons } from "@axe-os/tokens";
import { useState } from "react";
import { FlatList, KeyboardAvoidingView, Platform, StyleSheet, Switch, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useWindowControls } from "./pane";
import { useAllThreads, useKeyboardShown, useNow, useSession, useView } from "./hooks";
import { session } from "./session";
import { GUTTER, useTheme } from "./theme";
import { ThreadRow, Tile } from "./threads";
import { Glyph } from "./ui/glyphs";
import { ConnNote, Fade, Notice, Round } from "./ui/parts";
import { boxName } from "./ui/field";
import { T } from "./ui/text";

export function ThreadList({ id, onBack, onPick, inline }: { inline?: boolean; id: number; onBack: () => void; onPick: (thread: number) => void }) {
  const floating = useWindowControls();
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
    <KeyboardAvoidingView enabled={!inline} behavior="padding" style={[s.fill, { paddingTop: insets.top }]}>
      <View style={[s.header, floating && { paddingLeft: 24 + controlHeight.touch }]}>
        <Round icon={headerIcons.back} label="Back" onPress={onBack} />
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
          accessibilityLabel={boxName(`Filter threads in ${title}`, query)}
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
          renderItem={({ item: t }) => <ThreadRow manage t={t} now={now} inset={GUTTER + 14} onPress={() => onPick(t.id)} />}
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
  header: { flexDirection: "row", alignItems: "center", gap: 12, paddingHorizontal: 16, paddingVertical: 8 },
  filter: { flexDirection: "row", alignItems: "center", gap: 10, marginHorizontal: 16, marginTop: 4, marginBottom: 4, borderRadius: 26, paddingHorizontal: 16, minHeight: 48 },
  input: { flex: 1, fontSize: 17, paddingVertical: 10 },
  list: { paddingVertical: 8 },
  more: { textAlign: "center", paddingVertical: 12 },
  archived: { flexDirection: "row", alignItems: "center", gap: 12, minHeight: 56, paddingHorizontal: GUTTER },
});
