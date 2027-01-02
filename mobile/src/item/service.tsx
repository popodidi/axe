/** A service, read only: state, what happened, its bot's chat, the last 100 log lines, and recent events (shared with Desktop I-6). */
import { describeServiceView, fullDate, SERVICE_LOG_LINES, serviceLogBlocks, type ItemBadgeTone } from "@axe-os/client-core";
import { controlHeight, kindIcons, radius } from "@axe-os/tokens";
import { useContext, useMemo } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { useNow, useView } from "../hooks";
import { Follow } from "../links";
import { useTheme, type Theme } from "../theme";
import { chevronIcon, Glyph } from "../ui/glyphs";
import { T } from "../ui/text";
import { rowsOf, type BlockContext } from "./blocks";
import { Fact, Rows, Top, missingOf, useSheet, type Row } from "./sheet";

const BADGE_COLOR: Record<ItemBadgeTone, keyof Theme> = {
  danger: "statusDanger",
  warning: "accentAmber",
  info: "accentBlue",
  neutral: "textTertiary",
};

const NOOP_CTX: BlockContext = { typed: {}, act: () => {}, type: () => {} };

export type ServiceViewConfig = {
  highlightEventId?: number;
  highlight?: string;
};

export function ServiceView({ name, config }: { name: string; config?: ServiceViewConfig }) {
  const theme = useTheme();
  const { shown } = useSheet();
  const follow = useContext(Follow);
  const now = useNow(shown ? 30_000 : null);

  const servicesSpec = useMemo(() => ({ kind: "services.list" as const }), []);
  const services = useView(servicesSpec, shown);
  const nodes = useView({ kind: "nodes.list" }, shown);
  const inbox = useView({ kind: "inbox.list" }, shown);

  const service = useMemo(() => (services?.services ?? []).find((s) => s.name === name) ?? null, [services, name]);
  const servicesReady = services?.status === "ready";
  const shouldReadLog = Boolean(name) && (!servicesReady || service !== null);
  const log = useView(shouldReadLog ? { kind: "service.logs", name, lines: SERVICE_LOG_LINES } : null, shown);

  const inboxEvents = useMemo(() => inbox?.groups?.find((g) => g.group === `service:${name}`)?.events ?? [], [inbox, name]);

  const model = useMemo(
    () =>
      describeServiceView({
        name,
        service,
        nodes: nodes?.nodes ?? [],
        nodesReady: nodes?.status === "ready",
        events: inboxEvents,
        nowMs: now,
      }),
    [name, service, nodes, inboxEvents, now],
  );

  const highlightEventId = typeof config?.highlightEventId === "number" ? config.highlightEventId : null;
  const highlightNeedle = typeof config?.highlight === "string" ? config.highlight.trim().toLowerCase() : null;

  const missing = missingOf(services, servicesReady, `Loading service ${name}…`, `Unable to open service ${name}`, "services");

  const rows = useMemo<Row[]>(() => {
    const out: Row[] = [];

    if (model.whatHappened) {
      const toneColor: keyof Theme =
        model.whatHappened.tone === "danger" ? "statusDanger" : model.whatHappened.tone === "warning" ? "accentAmber" : "textPrimary";
      out.push({
        key: "what-happened",
        el: () => (
          <View style={[s.callout, { backgroundColor: theme.surface2, borderColor: model.whatHappened!.tone === "danger" ? theme.statusDanger + "55" : theme.borderColor }]}>
            <T size="sub" weight="600" color={toneColor}>
              {model.whatHappened!.heading}
            </T>
            <T size="sub" color="textSecondary" selectable>
              {model.whatHappened!.detail}
            </T>
          </View>
        ),
      });
    }

    if (model.botName) {
      const bot = model.botName;
      out.push({
        key: "bot-chat",
        el: () => (
          <Pressable testID="service-open-bot" accessibilityRole="button" accessibilityLabel={`Open chat with ${bot}`} onPress={() => follow(`bot:${bot}`)} style={({ pressed }) => [s.linkRow, { backgroundColor: theme.surface2, borderColor: theme.borderColor }, pressed && s.pressed]}>
            <Glyph icon={kindIcons.chat} size={17} color="textSecondary" />
            <T weight="500" style={s.fill}>
              Open {bot} chat
            </T>
            <Glyph icon={chevronIcon} size={14} color="textTertiary" />
          </Pressable>
        ),
      });
    }

    if (model.found) {
      out.push({
        key: "facts",
        el: () => (
          <View style={s.facts}>
            {model.kindLabel && <Fact name="Kind" value={model.kindLabel} />}
            {model.schedule && <Fact name="Schedule" value={model.schedule} />}
            {model.nodeLabel && <Fact name="Node" value={model.nodeLabel} />}
            {model.timeText ? <Fact name="Status" value={model.timeText} /> : null}
            {(model.restarts > 0 || model.failures > 0) && <Fact name="Restarts" value={`${model.restarts} restarts · ${model.failures} failures`} />}
            {model.lastExit && <Fact name="Last exit" value={model.lastExit} />}
            {model.labels.length > 0 && <Fact name="Labels" value={model.labels.join(", ")} />}
          </View>
        ),
      });
    }

    if (model.recentEvents.length > 0) {
      out.push({
        key: "events-head",
        el: () => (
          <T size="sub" weight="600" color="textTertiary" accessibilityRole="header" style={s.sectionHead}>
            Recent events
          </T>
        ),
      });
      for (const ev of model.recentEvents) {
        const hit =
          (highlightEventId !== null && ev.id === highlightEventId) ||
          (highlightEventId === null && Boolean(highlightNeedle) && `${ev.title} ${ev.body}`.toLowerCase().includes(highlightNeedle!));
        out.push({
          key: `ev-${ev.id}`,
          el: () => (
            <View testID={hit ? `service-event-hit-${ev.id}` : `service-event-${ev.id}`} style={[s.eventRow, hit && { backgroundColor: theme.accentBlueBg, borderRadius: radius.sm, paddingHorizontal: 10 }]}>
              <View style={s.eventHead}>
                <T size="sub" weight="600" color="textPrimary" style={s.fill}>
                  {ev.title}
                </T>
                {ev.createdAt ? (
                  <T size="small" color="textTertiary">
                    {fullDate(ev.createdAt)}
                  </T>
                ) : null}
              </View>
              {ev.body ? (
                <T size="sub" color="textSecondary" selectable>
                  {ev.body}
                </T>
              ) : null}
            </View>
          ),
        });
      }
    }

    if (shouldReadLog) {
      out.push({
        key: "logs-head",
        el: () => (
          <T size="sub" weight="600" color="textTertiary" accessibilityRole="header" style={s.sectionHead}>
            Last {SERVICE_LOG_LINES} log lines
          </T>
        ),
      });
      const blocks = serviceLogBlocks(name, log ?? undefined);
      out.push(...rowsOf(blocks, NOOP_CTX));
    }

    return out;
  }, [model, theme, follow, highlightEventId, highlightNeedle, shouldReadLog, log, config?.highlight]);

  return (
    <>
      <Top
        item={{ kind: "service", name }}
        icon={<Glyph icon={kindIcons.services} size={20} color="textSecondary" />}
        title={model.title}
        state={{ label: model.badge.text, color: BADGE_COLOR[model.badge.tone] }}
      />
      {missing ?? <Rows testID="service-view" rows={rows} />}
    </>
  );
}

const s = StyleSheet.create({
  fill: { flex: 1 },
  pressed: { opacity: 0.6 },
  callout: { borderWidth: StyleSheet.hairlineWidth, borderRadius: radius.md, paddingHorizontal: 14, paddingVertical: 12, gap: 4 },
  linkRow: { flexDirection: "row", alignItems: "center", gap: 10, minHeight: controlHeight.touch, borderWidth: StyleSheet.hairlineWidth, borderRadius: radius.md, paddingHorizontal: 14, paddingVertical: 10 },
  facts: { gap: 8 },
  sectionHead: { paddingTop: 10 },
  eventRow: { gap: 2, paddingVertical: 6 },
  eventHead: { flexDirection: "row", alignItems: "baseline", gap: 8 },
});
