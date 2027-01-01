/** Archived chats and threads in one place, with the chat named under each thread. */
import { isThread } from "@axe-os/api-types";
import { chatTitle } from "@axe-os/client-core";
import { useMemo } from "react";
import { FlatList, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { back } from "../back";
import { useNow, useSession, useView } from "../hooks";
import { session } from "../session";
import { openChat, ThreadRow } from "../threads";
import { ConnNote, Fade, Header, Notice } from "../ui/parts";

export default function ArchivedScreen() {
  const { conn } = useSession();
  const view = useView({ kind: "chats.summary", archived: true });
  const now = useNow();
  const insets = useSafeAreaInsets();
  const rows = useMemo(() => {
    const chats = view?.chats ?? [];
    const byId = new Map(chats.map((c) => [c.id, c]));
    return chats.filter((c) => c.archived_at).map((chat) => {
      const parent = chat.parent_chat_id && byId.get(chat.parent_chat_id);
      return { chat, context: isThread(chat) ? chatTitle(parent || chat, conn.principal) : "Chat" };
    });
  }, [view, conn.principal]);
  return (
    <View style={[s.fill, { paddingTop: insets.top }]}>
      <Header title="Archived" onBack={back} />
      <ConnNote conn={conn} onRetry={session.retry} />
      <View style={s.fill}>
        <FlatList
          data={rows}
          keyExtractor={({ chat }) => String(chat.id)}
          renderItem={({ item: { chat, context } }) => <ThreadRow t={chat} now={now} manage context={context} onPress={() => openChat(chat.id, chat.parent_chat_id)} />}
          contentContainerStyle={[{ paddingTop: 8, paddingBottom: insets.bottom + 16 }, !rows.length && s.grow]}
          ListEmptyComponent={<Notice title={view?.error ? "Couldn't load archived chats" : view?.status === "ready" ? "No archived chats or threads" : "Loading…"} detail={view?.error ?? undefined} />}
        />
        <Fade />
      </View>
    </View>
  );
}

const s = StyleSheet.create({ fill: { flex: 1 }, grow: { flexGrow: 1 } });
