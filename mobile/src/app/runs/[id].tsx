/** The runs of a chat's bot, in all its chats; of a chat of several bots, the runs in it. */
import { botsOf } from "@axe-os/api-types";
import { chatTitle } from "@axe-os/client-core";
import { useLocalSearchParams } from "expo-router";
import { FlatList, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { back } from "../../back";
import { useNow, useSession, useView } from "../../hooks";
import { RunRow, runTitle } from "../../item/run-row";
import { session } from "../../session";
import { GUTTER } from "../../theme";
import { ConnNote, Fade, Header, Notice } from "../../ui/parts";

const LIMIT = 100;

export default function RunsScreen() {
  const id = Number(useLocalSearchParams<{ id: string }>().id);
  const { conn } = useSession();
  const chats = useView({ kind: "chats.summary" })?.chats ?? [];
  const chat = chats.find((c) => c.id === id);
  const bots = chat ? botsOf(chat) : [];
  const threads = useView(chat ? { kind: "chat.threads", parentChatId: id, archived: true, limit: 200 } : null)?.chats ?? [];
  const view = useView(!chat ? null : bots.length === 1 ? { kind: "runs.list", source: "bot", bot: bots[0], limit: LIMIT } : { kind: "runs.list", source: "bot", context: `axe_chat:${id}`, limit: LIMIT });
  const now = useNow();
  const insets = useSafeAreaInsets();
  const runs = view?.runs ?? [];
  const known = [...threads, ...chats];
  return (
    <View style={[s.fill, { paddingTop: insets.top }]}>
      <Header title="Runs" subtitle={chat && chatTitle(chat, conn.principal)} onBack={back} />
      <ConnNote conn={conn} onRetry={session.retry} />
      {runs.length ? (
        <View style={s.fill}>
          <FlatList testID="runs" data={runs} keyExtractor={(r) => String(r.id)} renderItem={({ item }) => <RunRow run={item} title={runTitle(item, known, conn.principal)} now={now} inset={GUTTER} />} contentContainerStyle={{ paddingTop: 8, paddingBottom: insets.bottom + 16 }} />
          <Fade />
        </View>
      ) : (
        <Notice title={view?.status === "error" ? "Unable to load runs" : view?.status === "ready" ? "No runs yet." : conn.status === "connected" ? "Loading…" : ""} detail={view?.error ?? undefined} />
      )}
    </View>
  );
}

const s = StyleSheet.create({
  fill: { flex: 1 },
});
