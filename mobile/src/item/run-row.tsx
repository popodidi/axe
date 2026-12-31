/** A run in a list; a tap opens it. */
import { isThread, type Chat } from "@axe-os/api-types";
import { ago, chatTitle, contextLabel, displayThreadTitle, duration, OUTCOME_LABEL, runOutcome } from "@axe-os/client-core";
import type { RunsListItem } from "@axe-os/data-hub";
import { useContext } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { Follow } from "../links";
import { Dot, Mark, useScale } from "../ui/glyphs";
import { T } from "../ui/text";

/** Where a bot's run answered: the thread, the chat, or what else woke it. */
export function runTitle(r: RunsListItem, chats: readonly Chat[], me: string): string {
  if (r.source !== "bot") return "";
  const c = chats.find((x) => r.context === `axe_chat:${x.id}`);
  return !c ? contextLabel(r.context) : isThread(c) ? displayThreadTitle(c) : chatTitle(c, me);
}

export function RunRow({ run, title, now, inset = 0 }: { /** The margin at both sides, where the list has none. */ inset?: number; run: RunsListItem; title: string; now: number }) {
  const scale = useScale();
  const go = useContext(Follow);
  const outcome = runOutcome(run);
  const failed = outcome === "failed";
  const took = duration(Math.max(0, (run.ended_at ? Date.parse(run.ended_at) : now) - Date.parse(run.started_at)));
  const words = [OUTCOME_LABEL[outcome], took].filter(Boolean).join(" · ");
  const doing = run.live ? run.current_activity : null;
  const time = ago(run.started_at, now);
  return (
    <Pressable testID={`run-${run.id}`} accessibilityRole="button" accessibilityLabel={[title, words, doing, time].filter(Boolean).join(", ")} onPress={() => go(`run:${run.source}/${run.id}`)} style={({ pressed }) => [s.row, { paddingHorizontal: inset }, pressed && s.pressed]}>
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

const s = StyleSheet.create({
  fill: { flex: 1 },
  pressed: { opacity: 0.6 },
  row: { flexDirection: "row", alignItems: "flex-start", gap: 10, paddingVertical: 10 },
  lead: { height: 24, alignItems: "center", justifyContent: "center" },
});
