/** Server notice preview: full text with clickable URLs and Axe refs, and a link to its bot's chat if any. */
import { describeServerNoticeView, fullDate, type ItemBadgeTone } from "@axe-os/client-core";
import { controlHeight, kindIcons, radius } from "@axe-os/tokens";
import { useContext, useMemo } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { useView } from "../hooks";
import { Follow } from "../links";
import { useTheme, type Theme } from "../theme";
import { chevronIcon, Glyph } from "../ui/glyphs";
import { Block, readMarkdown } from "../ui/markdown";
import { T } from "../ui/text";
import { Loading, Rows, Top, useSheet, type Row } from "./sheet";

const BADGE_COLOR: Record<ItemBadgeTone, keyof Theme> = {
  danger: "statusDanger",
  warning: "accentAmber",
  info: "accentBlue",
  neutral: "textTertiary",
};

export function NoticeView({ eventId }: { eventId?: number }) {
  const theme = useTheme();
  const { shown } = useSheet();
  const follow = useContext(Follow);
  const inbox = useView({ kind: "inbox.list" }, shown);

  const notices = useMemo(() => {
    const group = inbox?.groups?.find((g) => g.group === "server" || g.kind === "server");
    const all = group?.events ?? [];
    if (eventId !== undefined) {
      const hit = all.filter((e) => e.id === eventId);
      if (hit.length > 0) return hit;
    }
    return all;
  }, [inbox, eventId]);

  const model = useMemo(() => describeServerNoticeView({ fallbackTitle: "Server", notices }), [notices]);

  const rows = useMemo<Row[]>(() => {
    if (!inbox || inbox.status === "idle" || (inbox.status === "loading" && notices.length === 0)) {
      return [{ key: "loading", el: () => <Loading label="Loading notice…" bare /> }];
    }
    const out: Row[] = [];
    if (model.botName) {
      const bot = model.botName;
      out.push({
        key: "bot-chat",
        el: () => (
          <Pressable testID="notice-open-bot" accessibilityRole="button" accessibilityLabel={`Open chat with ${bot}`} onPress={() => follow(`bot:${bot}`)} style={({ pressed }) => [s.linkRow, { backgroundColor: theme.surface2, borderColor: theme.borderColor }, pressed && s.pressed]}>
            <Glyph icon={kindIcons.chat} size={17} color="textSecondary" />
            <T weight="500" style={s.fill}>
              Open {bot} chat
            </T>
            <Glyph icon={chevronIcon} size={14} color="textTertiary" />
          </Pressable>
        ),
      });
    }
    if (model.items.length === 0) {
      out.push({ key: "empty", el: () => <T color="textTertiary">No server notice details available.</T> });
      return out;
    }
    for (const item of model.items) {
      const blocks = readMarkdown(item.markdownBody || item.body);
      const showTitle = model.items.length > 1 || item.title !== model.title;
      out.push({
        key: `notice-${item.id}`,
        el: () => (
          <View style={[s.card, { backgroundColor: theme.surface2, borderColor: item.severity === "high" ? theme.statusDanger + "55" : theme.borderColor }]}>
            {(showTitle || item.createdAt) ? (
              <View style={s.head}>
                {showTitle && (
                  <T weight="600" color={item.severity === "high" ? "statusDanger" : "textPrimary"} style={s.fill}>
                    {item.title}
                  </T>
                )}
                {item.createdAt ? (
                  <T size="small" color="textTertiary">
                    {fullDate(item.createdAt)}
                  </T>
                ) : null}
              </View>
            ) : null}
            {blocks.length > 0 ? (
              blocks.map((t, i) => <Block key={i} t={t} first={i === 0} />)
            ) : (
              <T color="textSecondary" selectable>
                {item.body}
              </T>
            )}
          </View>
        ),
      });
    }
    return out;
  }, [inbox, notices.length, model, theme, follow]);

  return (
    <>
      <Top
        icon={<Glyph icon={kindIcons.attention} size={20} color="textSecondary" />}
        title={model.title}
        state={model.badge ? { label: model.badge.text, color: BADGE_COLOR[model.badge.tone] } : undefined}
      />
      <Rows testID="notice-view" rows={rows} />
    </>
  );
}

const s = StyleSheet.create({
  fill: { flex: 1 },
  pressed: { opacity: 0.6 },
  linkRow: { flexDirection: "row", alignItems: "center", gap: 10, minHeight: controlHeight.touch, borderWidth: StyleSheet.hairlineWidth, borderRadius: radius.md, paddingHorizontal: 14, paddingVertical: 10 },
  card: { borderWidth: StyleSheet.hairlineWidth, borderRadius: radius.md, paddingHorizontal: 14, paddingVertical: 12, gap: 6 },
  head: { flexDirection: "row", alignItems: "baseline", gap: 8 },
});
