/** The runs of a chat's bot, in all its chats; of a chat of several bots, the runs in it. */
import { botsOf, isThread } from "@axe-os/api-types";
import { ago, chatTitle, contextLabel, displayThreadTitle, duration, OUTCOME_LABEL, runOutcome } from "@axe-os/client-core";
import type { RunsListItem } from "@axe-os/data-hub";
import { useLocalSearchParams } from "expo-router";
import { FlatList, Pressable, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { back } from "../../back";
import { useNow, useSession, useView } from "../../hooks";
import { follow } from "../../links";
import { session } from "../../session";
import { GUTTER } from "../../theme";
import { Dot, Mark, useScale } from "../../ui/glyphs";
import { ConnNote, Fade, Header, Notice } from "../../ui/parts";
import { T } from "../../ui/text";

const LIMIT = 100;

function Row({ run, title, now }: { run: RunsListItem; title: string; now: number }) {
  const scale = useScale();
  const outcome = runOutcome(run);
  const failed = outcome === "failed";
  const took = duration(Math.max(0, (run.ended_at ? Date.parse(run.ended_at) : now) - Date.parse(run.started_at)));
  const words = [OUTCOME_LABEL[outcome], took].filter(Boolean).join(" · ");
  const doing = run.live ? run.current_activity : null;
  const time = ago(run.started_at, now);
  return (
    <Pressable testID={`run-${run.id}`} accessibilityRole="button" accessibilityLabel={[title, words, doing, time].filter(Boolean).join(", ")} onPress={() => void follow(`run:${run.source}/${run.id}`)} style={({ pressed }) => [s.row, pressed && s.pressed]}>
      <View style={[s.lead, { width: 20 * scale }]}>{outcome === "running" ? <Mark working size={16} /> : <Dot color={failed ? "statusDanger" : "textTertiary"} size={7} />}</View>
      <View style={s.fill}>
        <T numberOfLines={scale > 1.3 ? 2 : 1}>{title}</T>
        <T size="sub" color={failed ? "statusDanger" : "textTertiary"} numberOfLines={1}>
          {words}
        </T>
        {!!doing && (
          <T size="sub" color="textTertiary" numberOfLines={1}>
            {doing}
          </T>
        )}
      </View>
      <T size="sub" color="textTertiary">
        {time}
      </T>
    </Pressable>
  );
}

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
  const title = (r: RunsListItem) => {
    if (r.source !== "bot") return "";
    const c = [...threads, ...chats].find((x) => r.context === `axe_chat:${x.id}`);
    return !c ? contextLabel(r.context) : isThread(c) ? displayThreadTitle(c) : chatTitle(c, conn.principal);
  };
  return (
    <View style={[s.fill, { paddingTop: insets.top }]}>
      <Header title="Runs" subtitle={chat && chatTitle(chat, conn.principal)} onBack={back} />
      <ConnNote conn={conn} onRetry={session.retry} />
      {runs.length ? (
        <View style={s.fill}>
          <FlatList testID="runs" data={runs} keyExtractor={(r) => String(r.id)} renderItem={({ item }) => <Row run={item} title={title(item)} now={now} />} contentContainerStyle={{ paddingTop: 8, paddingBottom: insets.bottom + 16 }} />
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
  pressed: { opacity: 0.6 },
  row: { flexDirection: "row", alignItems: "flex-start", gap: 10, paddingHorizontal: GUTTER, paddingVertical: 10 },
  lead: { height: 24, alignItems: "center", justifyContent: "center" },
});
