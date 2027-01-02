/**
 * The phone's Inbox tab: the same list, order, wording, and unfolding stacks as Desktop,
 * backed by `@axe-os/client-core` and `@axe-os/data-hub` (cached in SQLite for instant
 * offline opening).
 */
import type { InboxGroup, InboxNotification } from "@axe-os/api-types";
import {
  describeInboxEvent,
  describeInboxGroup,
  mergeInboxEvents,
  moreInboxEventsLabel,
  splitInboxGroups,
  type InboxOpenTarget,
  type InboxRowModel,
  type InboxTone,
} from "@axe-os/client-core";
import type { InboxListSnapshot } from "@axe-os/data-hub";
import { actionIcons, colors, controlHeight, kindIcons, radius, refIcons, stateIcons, type Icon } from "@axe-os/tokens";
import { useCallback, useContext, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { AccessibilityInfo, FlatList, LayoutAnimation, Platform, Pressable, StyleSheet, UIManager, useWindowDimensions, View } from "react-native";
import { act, useSession } from "./hooks";
import { openSheet } from "./links";
import { Choose } from "./pane";
import { session } from "./session";
import { GUTTER, useTheme, type Theme } from "./theme";
import { GAP, MOST, openChat, TILE } from "./threads";
import { Dot, Glyph, useScale } from "./ui/glyphs";
import { Action, Notice } from "./ui/parts";
import { T } from "./ui/text";

if (Platform.OS === "android" && UIManager.setLayoutAnimationEnabledExperimental) {
  UIManager.setLayoutAnimationEnabledExperimental(true);
}

const ROW = 64;
const EVENT_PAGE = 20;
const LARGE_TEXT_BREAKPOINT = 1.45;
const PILL_HIT = { top: 10, bottom: 10, left: 10, right: 10 } as const;

type ExtraEventsState = {
  events: InboxNotification[];
  hasMore: boolean;
  loading: boolean;
  error: string | null;
};

type InboxLine =
  | { key: string; kind: "row"; group: InboxGroup; row: InboxRowModel }
  | { key: "earlier-header"; kind: "earlier" };

function toneColor(tone: InboxTone, fallback: keyof Theme = "textSecondary"): keyof Theme {
  if (tone === "danger") return "statusDanger";
  if (tone === "warning") return "accentAmber";
  return fallback;
}

function rowIcon(row: InboxRowModel): Icon {
  switch (row.kind) {
    case "task": {
      const p = (row.prefix ?? "").toLowerCase();
      if (row.isWaiting || p === "escalated") return stateIcons.escalated;
      if (p === "blocked") return stateIcons.blocked;
      if (p === "done") return kindIcons.task;
      if (p === "pending") return stateIcons.pending;
      return kindIcons.task;
    }
    case "service":
      return kindIcons.services;
    case "routine":
      return refIcons.routine;
    case "runtime":
      return kindIcons.terminal;
    case "node":
      return kindIcons.fleet;
    case "server":
      return kindIcons.attention;
    default:
      return kindIcons.chat;
  }
}

/** Left icon tile with Look A peeking stack edges (1 edge for 2 events, 2 edges for 3+). */
function InboxTile({ row, unfolded }: { row: InboxRowModel; unfolded: boolean }) {
  const theme = useTheme();
  const scale = useScale(1.45);
  const px = Math.round(TILE * scale);
  const part = px / TILE;
  const r = Math.round(11 * part);
  const depth = unfolded ? 0 : row.stackDepth;
  const iconTone = toneColor(row.tone, row.inNewSection ? "textSecondary" : "textTertiary");
  const isThread = row.kind === "thread";
  const badgePx = Math.round(16 * part);

  return (
    <View style={[s.tileWrap, { width: px, height: px + (depth === 2 ? 7 : depth === 1 ? 4 : 0) }]}>
      {depth >= 2 && (
        <View
          style={[
            s.stackEdge,
            {
              width: px - 10,
              height: px - 4,
              left: 5,
              top: 9,
              borderRadius: Math.max(r - 3, 6),
              backgroundColor: theme.surface1,
              borderColor: theme.borderColor,
            },
          ]}
        />
      )}
      {depth >= 1 && (
        <View
          style={[
            s.stackEdge,
            {
              width: px - 5,
              height: px - 2,
              left: 2.5,
              top: 5,
              borderRadius: Math.max(r - 2, 7),
              backgroundColor: theme.surface2,
              borderColor: theme.borderColor,
            },
          ]}
        />
      )}
      <View
        style={[
          s.tile,
          {
            width: px,
            height: px,
            borderRadius: r,
            backgroundColor: theme.surface2,
            borderColor: row.tone === "danger" ? theme.statusDanger + "44" : row.tone === "warning" ? theme.accentAmber + "44" : theme.borderColor,
          },
        ]}
      >
        {row.monogram ? (
          <T allowFontScaling={false} weight="600" color={row.inNewSection ? "textPrimary" : "textSecondary"} style={{ fontSize: 13.5 * part, lineHeight: 18 * part }}>
            {row.monogram}
          </T>
        ) : (
          <Glyph icon={rowIcon(row)} size={18} color={iconTone} />
        )}
      </View>
      {isThread && (
        <View
          style={[
            s.threadBadge,
            {
              width: badgePx,
              height: badgePx,
              borderRadius: badgePx / 2,
              backgroundColor: theme.surface3,
              borderColor: theme.bg,
            },
          ]}
        >
          <Glyph icon={kindIcons.thread} size={10} color="textSecondary" />
        </View>
      )}
    </View>
  );
}

/** Stack count pill with chevron (e.g. `3 ⌄` / `3 ⌃`). */
function StackPill({
  row,
  unfolded,
  onPress,
}: {
  row: InboxRowModel;
  unfolded: boolean;
  onPress: () => void;
}) {
  const theme = useTheme();
  const scale = useScale(MOST);
  const accent = row.isUnread || row.isWaiting;
  return (
    <Pressable
      testID={`inbox-stack-pill-${row.group}`}
      accessibilityRole="button"
      accessibilityLabel={`${unfolded ? "Fold" : "Unfold"} ${row.stackBadge} events of ${row.title}`}
      accessibilityState={{ expanded: unfolded }}
      hitSlop={PILL_HIT}
      onPress={onPress}
      style={({ pressed }) => [
        s.pill,
        {
          minHeight: Math.round(24 * scale),
          backgroundColor: accent ? theme.accentBlueBg : theme.surface2,
          borderColor: accent ? theme.accentBlue + "55" : theme.borderColor,
        },
        pressed && s.pressed,
      ]}
    >
      <T size="small" weight="600" color={accent ? "accentBlue" : "textSecondary"} maxFontSizeMultiplier={MOST} style={s.tabular}>
        {row.stackBadge}
      </T>
      <Glyph icon={actionIcons.chevronDown} size={12} color={accent ? "accentBlue" : "textSecondary"} rotate={unfolded ? "180deg" : undefined} />
    </Pressable>
  );
}

function InboxRow({
  group,
  row,
  now,
  unfolded,
  extra,
  onToggleStack,
  onOpenRow,
  onOpenEvent,
  onLoadMore,
}: {
  group: InboxGroup;
  row: InboxRowModel;
  now: number;
  unfolded: boolean;
  extra: ExtraEventsState | undefined;
  onToggleStack: (groupKey: string) => void;
  onOpenRow: (row: InboxRowModel) => void;
  onOpenEvent: (row: InboxRowModel, target: InboxOpenTarget) => void;
  onLoadMore: (groupKey: string, oldestId: number) => void;
}) {
  const { fontScale } = useWindowDimensions();
  const largeText = fontScale >= LARGE_TEXT_BREAKPOINT;
  const scale = useScale(1.45);
  const tileWidth = Math.round(TILE * scale);

  const mergedEvents = useMemo(
    () => (unfolded ? mergeInboxEvents(row.events, extra?.events ?? []) : []),
    [unfolded, row.events, extra?.events],
  );
  const hasMore = extra ? extra.hasMore : row.hasMore;
  const moreLabel = unfolded ? moreInboxEventsLabel(row, mergedEvents.length, hasMore) : null;

  const isChatOrThread = row.kind === "chat" || row.kind === "thread";
  const prefixColor: keyof Theme =
    row.prefixTone !== "neutral"
      ? toneColor(row.prefixTone)
      : isChatOrThread && row.inNewSection
        ? "textPrimary"
        : row.inNewSection
          ? "textSecondary"
          : "textTertiary";
  const summaryColor: keyof Theme = row.inNewSection ? "textSecondary" : "textTertiary";

  const meta = (
    <View style={largeText ? s.metaInline : s.metaSide}>
      {row.time ? (
        <T size="sub" color="textTertiary" maxFontSizeMultiplier={MOST} style={s.tabular}>
          {row.time}
        </T>
      ) : null}
      {row.isStack ? (
        <StackPill row={row} unfolded={unfolded} onPress={() => onToggleStack(row.group)} />
      ) : row.isUnread || row.isWaiting ? (
        <View style={s.dotWrap} accessibilityElementsHidden importantForAccessibility="no">
          <Dot color="accentBlue" size={8} />
        </View>
      ) : null}
    </View>
  );

  const actions = row.isStack
    ? [{ name: "toggle", label: unfolded ? "Fold events" : "Unfold events" }]
    : undefined;

  return (
    <View testID={`inbox-item-${row.group}`}>
      <View style={[s.row, { minHeight: Math.round(ROW * Math.min(scale, 1.3)) }]}>
        {row.isStack ? (
          <Pressable
            testID={`inbox-stack-toggle-${row.group}`}
            accessibilityRole="button"
            accessibilityLabel={`${unfolded ? "Fold" : "Unfold"} ${row.stackBadge} events of ${row.title}`}
            accessibilityState={{ expanded: unfolded }}
            hitSlop={6}
            onPress={() => onToggleStack(row.group)}
            style={({ pressed }) => [s.tileBtn, pressed && s.pressed]}
          >
            <InboxTile row={row} unfolded={unfolded} />
          </Pressable>
        ) : (
          <View style={s.tileBtn}>
            <InboxTile row={row} unfolded={false} />
          </View>
        )}

        <Pressable
          testID={`inbox-row-${row.group}`}
          accessibilityRole="button"
          accessibilityLabel={row.accessibleLabel}
          accessibilityActions={actions}
          onAccessibilityAction={
            row.isStack
              ? ({ nativeEvent }) => {
                  if (nativeEvent.actionName === "toggle") onToggleStack(row.group);
                }
              : undefined
          }
          onPress={() => onOpenRow(row)}
          style={({ pressed }) => [s.rowMain, pressed && s.pressed]}
        >
          <View style={s.rowBody}>
            <T
              size="row"
              numberOfLines={1}
              maxFontSizeMultiplier={MOST}
              weight={row.isUnread || row.isWaiting ? "600" : "500"}
              color={row.inNewSection ? "textPrimary" : "textSecondary"}
            >
              {row.title}
            </T>
            {unfolded && row.unfoldedSubtitle ? (
              <T size="sub" numberOfLines={1} maxFontSizeMultiplier={MOST} weight={row.prefixTone !== "neutral" ? "500" : "400"} color={prefixColor}>
                {row.unfoldedSubtitle}
              </T>
            ) : (
              <T size="sub" numberOfLines={row.maxLines} maxFontSizeMultiplier={MOST} color={summaryColor}>
                {row.prefix ? (
                  <>
                    <T size="sub" weight={row.prefixTone !== "neutral" || isChatOrThread ? "500" : "400"} color={prefixColor} maxFontSizeMultiplier={MOST}>
                      {row.prefix}
                    </T>
                    {row.summary ? ` · ${row.summary}` : ""}
                  </>
                ) : (
                  row.summary
                )}
              </T>
            )}
            {largeText && meta}
          </View>
        </Pressable>

        {!largeText && meta}
      </View>

      {unfolded && (
        <View testID={`inbox-stack-events-${row.group}`} style={s.drawer}>
          {mergedEvents.map((ev) => {
            const evModel = describeInboxEvent(group, ev, { nowMs: now });
            const dotColor: keyof Theme =
              evModel.tone === "danger"
                ? "statusDanger"
                : evModel.tone === "warning"
                  ? "accentAmber"
                  : evModel.isUnread
                    ? "accentBlue"
                    : "textTertiary";
            return (
              <Pressable
                key={ev.id}
                testID={`inbox-event-${ev.id}`}
                accessibilityRole="button"
                accessibilityLabel={evModel.accessibleLabel}
                onPress={() => onOpenEvent(row, evModel.openTarget)}
                style={({ pressed }) => [s.eventRow, pressed && s.pressed]}
              >
                <View style={[s.eventDotCol, { width: tileWidth }]}>
                  <Dot color={dotColor} size={6} />
                </View>
                <T size="sub" numberOfLines={2} maxFontSizeMultiplier={MOST} color={evModel.isUnread ? "textPrimary" : "textSecondary"} style={s.fill}>
                  {evModel.text}
                </T>
                {evModel.time ? (
                  <T size="small" color="textTertiary" maxFontSizeMultiplier={MOST} style={s.tabular}>
                    {evModel.time}
                  </T>
                ) : null}
              </Pressable>
            );
          })}

          {moreLabel && (
            <Pressable
              testID={`inbox-stack-more-${row.group}`}
              accessibilityRole="button"
              accessibilityLabel={extra?.loading ? "Loading more events" : `Load ${moreLabel}`}
              disabled={extra?.loading}
              onPress={() => {
                const oldest = mergedEvents[mergedEvents.length - 1];
                if (oldest) onLoadMore(row.group, oldest.id);
              }}
              style={({ pressed }) => [s.moreRow, { paddingLeft: GUTTER + tileWidth + GAP }, pressed && s.pressed]}
            >
              <T size="sub" weight="500" color="textTertiary" maxFontSizeMultiplier={MOST}>
                {extra?.loading ? "Loading…" : moreLabel}
              </T>
            </Pressable>
          )}

          {extra?.error && (
            <T size="small" color="statusDanger" accessibilityRole="alert" style={{ paddingLeft: GUTTER + tileWidth + GAP, paddingRight: GUTTER, paddingBottom: 6 }}>
              {extra.error}
            </T>
          )}
        </View>
      )}
    </View>
  );
}

export function InboxTab({
  inbox,
  supported,
  now,
  visible,
  padBottom,
  listRef,
}: {
  inbox: InboxListSnapshot | null;
  supported: boolean;
  now: number;
  visible: boolean;
  padBottom: number;
  listRef: RefObject<FlatList<InboxLine> | null>;
}) {
  const theme = useTheme();
  const light = theme === colors.light;
  const { conn, sync } = useSession();
  const choose = useContext(Choose);

  // Groups just read during this visit keep their place in New until the user leaves the Inbox tab.
  const [pinnedRead, setPinnedRead] = useState<Set<string>>(() => new Set());
  const [unfolded, setUnfolded] = useState<Set<string>>(() => new Set());
  const [extraByGroup, setExtraByGroup] = useState<Record<string, ExtraEventsState>>({});
  const reduceMotion = useRef(false);

  useEffect(() => {
    let live = true;
    void AccessibilityInfo.isReduceMotionEnabled().then((v) => {
      if (live) reduceMotion.current = v;
    });
    return () => {
      live = false;
    };
  }, []);

  // Clear pinned just-read groups when leaving the Inbox tab so they settle into Earlier on return.
  useEffect(() => {
    if (!visible) {
      setPinnedRead((prev) => (prev.size > 0 ? new Set() : prev));
    }
  }, [visible]);

  const toggleStack = useCallback((groupKey: string) => {
    if (!reduceMotion.current) {
      LayoutAnimation.configureNext({
        duration: 200,
        create: { type: LayoutAnimation.Types.easeInEaseOut, property: LayoutAnimation.Properties.opacity },
        update: { type: LayoutAnimation.Types.easeInEaseOut },
        delete: { type: LayoutAnimation.Types.easeInEaseOut, property: LayoutAnimation.Properties.opacity },
      });
    }
    setUnfolded((prev) => {
      const next = new Set(prev);
      if (next.has(groupKey)) next.delete(groupKey);
      else next.add(groupKey);
      return next;
    });
  }, []);

  const loadMore = useCallback((groupKey: string, oldestId: number) => {
    setExtraByGroup((prev) => {
      const cur = prev[groupKey] ?? { events: [], hasMore: true, loading: false, error: null };
      if (cur.loading) return prev;
      return { ...prev, [groupKey]: { ...cur, loading: true, error: null } };
    });
    void act({ type: "listInboxEvents", group: groupKey, before: oldestId, limit: EVENT_PAGE }).then((res) => {
      setExtraByGroup((prev) => {
        const cur = prev[groupKey] ?? { events: [], hasMore: true, loading: false, error: null };
        if (!res.ok) {
          return { ...prev, [groupKey]: { ...cur, loading: false, error: res.error || "Could not load more events" } };
        }
        return {
          ...prev,
          [groupKey]: {
            events: mergeInboxEvents(cur.events, res.value.events),
            hasMore: res.value.next !== null,
            loading: false,
            error: null,
          },
        };
      });
    });
  }, []);

  const openTarget = useCallback(
    (row: InboxRowModel, target: InboxOpenTarget) => {
      const isWritableChat = target.kind === "chat" && !target.readOnly;
      const isThreadTarget = target.kind === "thread";

      if (row.isUnread) {
        setPinnedRead((prev) => {
          if (prev.has(row.group)) return prev;
          const next = new Set(prev);
          next.add(row.group);
          return next;
        });
        // Non-chat items and read-only bot-to-bot chats mark read at once;
        // writable chats and threads mark themselves read when opened.
        if (!isWritableChat && !isThreadTarget && row.latestEventId > 0) {
          void act({ type: "readInbox", group: row.group, upto: row.latestEventId });
        }
      }

      if (target.kind === "thread") {
        if (choose) {
          choose({
            id: String(target.chatId),
            ...(target.parentChatId ? { parent: String(target.parentChatId) } : {}),
            ...(target.messageId ? { at: String(target.messageId), jump: String(Date.now()) } : {}),
          });
        } else {
          openChat(target.chatId, target.parentChatId, target.messageId);
        }
        return;
      }

      if (target.kind === "chat") {
        if (choose) {
          choose({
            id: String(target.chatId),
            ...(target.messageId ? { at: String(target.messageId), jump: String(Date.now()) } : {}),
          });
        } else {
          openChat(target.chatId, null, target.messageId);
        }
        return;
      }

      if (target.kind === "ref") {
        void openSheet(target.ref, target.view);
        return;
      }

      const firstId = target.notices.length === 1 ? target.notices[0]!.id : undefined;
      void openSheet(firstId ? `inbox:server:${firstId}` : "inbox:server");
    },
    [choose],
  );

  const handleOpenRow = useCallback((row: InboxRowModel) => openTarget(row, row.openTarget), [openTarget]);

  const groups = inbox?.groups ?? null;
  const lines = useMemo<InboxLine[]>(() => {
    if (!groups || groups.length === 0) return [];
    const { newGroups, earlierGroups } = splitInboxGroups(groups, pinnedRead);
    const out: InboxLine[] = newGroups.map((g) => ({
      key: g.group,
      kind: "row",
      group: g,
      row: describeInboxGroup(g, { nowMs: now, pinnedRead: pinnedRead.has(g.group) }),
    }));
    if (earlierGroups.length > 0) {
      out.push({ key: "earlier-header", kind: "earlier" });
      for (const g of earlierGroups) {
        out.push({
          key: g.group,
          kind: "row",
          group: g,
          row: describeInboxGroup(g, { nowMs: now }),
        });
      }
    }
    return out;
  }, [groups, pinnedRead, now]);

  const unsupported = !supported || (inbox?.status === "ready" && inbox.groups === null);
  const offline = sync.phase === "offline" || conn.status === "offline";
  const loading = !unsupported && !groups && (!inbox || inbox.status === "idle" || inbox.status === "loading");
  const failed = !unsupported && !groups && inbox?.status === "error";

  const empty = unsupported ? (
    <Notice title="Update the server for Inbox" detail="This server does not support Inbox yet." />
  ) : offline && !groups ? (
    <Notice title="Not saved on this device" detail="Connect to load your Inbox." />
  ) : loading ? (
    <Notice title={conn.status === "connected" ? "Loading Inbox…" : "Connecting…"} />
  ) : failed ? (
    <Notice title="Couldn't load Inbox" detail={inbox.error ?? "Request failed."}>
      <Action label="Try again" onPress={() => session.hub.touch("inbox", { force: true })} />
    </Notice>
  ) : (
    <Notice title="Nothing new" detail="Messages from your bots, finished tasks and problems show up here." />
  );

  return (
    <FlatList
      ref={listRef}
      testID="inbox-list"
      data={unsupported ? [] : lines}
      keyExtractor={(l) => l.key}
      contentContainerStyle={[s.list, { paddingBottom: padBottom }, (unsupported || lines.length === 0) && s.grow]}
      indicatorStyle={light ? "black" : "white"}
      renderItem={({ item }) =>
        item.kind === "earlier" ? (
          <View style={s.section}>
            <T size="sub" weight="500" color="textTertiary" accessibilityRole="header">
              Earlier
            </T>
          </View>
        ) : (
          <InboxRow
            group={item.group}
            row={item.row}
            now={now}
            unfolded={unfolded.has(item.row.group)}
            extra={extraByGroup[item.row.group]}
            onToggleStack={toggleStack}
            onOpenRow={handleOpenRow}
            onOpenEvent={openTarget}
            onLoadMore={loadMore}
          />
        )
      }
      ListEmptyComponent={empty}
    />
  );
}

const s = StyleSheet.create({
  fill: { flex: 1 },
  grow: { flexGrow: 1 },
  pressed: { opacity: 0.6 },
  tabular: { fontVariant: ["tabular-nums"] },
  list: { paddingTop: 4 },
  section: { paddingHorizontal: GUTTER, paddingTop: 20, paddingBottom: 6 },
  row: { flexDirection: "row", alignItems: "flex-start", paddingHorizontal: GUTTER, paddingVertical: 10, gap: GAP },
  tileBtn: { paddingTop: 2 },
  tileWrap: { position: "relative" },
  tile: { borderWidth: 1, alignItems: "center", justifyContent: "center" },
  stackEdge: { position: "absolute", borderWidth: 1 },
  threadBadge: { position: "absolute", right: -3, bottom: -3, borderWidth: 2, alignItems: "center", justifyContent: "center" },
  rowMain: { flex: 1, minHeight: controlHeight.touch },
  rowBody: { flex: 1, gap: 2 },
  metaSide: { alignItems: "flex-end", gap: 6, paddingTop: 2 },
  metaInline: { flexDirection: "row", alignItems: "center", gap: 10, paddingTop: 6 },
  dotWrap: { paddingVertical: 4, paddingHorizontal: 2 },
  pill: { flexDirection: "row", alignItems: "center", gap: 3, borderRadius: radius.pill, borderWidth: 1, paddingHorizontal: 8, paddingVertical: 2 },
  drawer: { paddingBottom: 6 },
  eventRow: { flexDirection: "row", alignItems: "center", paddingHorizontal: GUTTER, paddingVertical: 8, minHeight: controlHeight.touch, gap: GAP },
  eventDotCol: { alignItems: "center", justifyContent: "center" },
  moreRow: { minHeight: controlHeight.touch, justifyContent: "center", paddingRight: GUTTER, paddingVertical: 6 },
});
