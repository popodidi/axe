/**
 * Archived Inbox items on the phone: swipe left (or hold) to move a row back,
 * never swipe right so the system's swipe-back gesture always wins.
 */
import type { InboxGroup } from "@axe-os/api-types";
import { describeInboxGroup, mergeInboxEvents, type InboxRowModel } from "@axe-os/client-core";
import { colors } from "@axe-os/tokens";
import { useCallback, useEffect, useMemo, useState } from "react";
import { AccessibilityInfo, FlatList, LayoutAnimation, Platform, StyleSheet, UIManager, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { back } from "../back";
import { act, useNow, useSession, useView } from "../hooks";
import { InboxRow, useOpenInboxTarget, type ExtraEventsState } from "../inbox";
import { inboxActions, InboxToast } from "../inbox-actions";
import { session } from "../session";
import { GUTTER, useTheme } from "../theme";
import { Action, ConnNote, Fade, Header, Notice } from "../ui/parts";
import { T } from "../ui/text";

if (Platform.OS === "android" && UIManager.setLayoutAnimationEnabledExperimental) {
  UIManager.setLayoutAnimationEnabledExperimental(true);
}

const EVENT_PAGE = 20;

export default function InboxArchivedScreen() {
  const theme = useTheme();
  const light = theme === colors.light;
  const insets = useSafeAreaInsets();
  const { conn, sync } = useSession();
  const now = useNow();
  const view = useView({ kind: "inbox.list", archived: true });

  const [unfolded, setUnfolded] = useState<Set<string>>(() => new Set());
  const [extraByGroup, setExtraByGroup] = useState<Record<string, ExtraEventsState>>({});
  const [openSwipeRow, setOpenSwipeRow] = useState<string | null>(null);
  const [reduceMotion, setReduceMotion] = useState(false);

  useEffect(() => {
    let live = true;
    void AccessibilityInfo.isReduceMotionEnabled().then((v) => {
      if (live) setReduceMotion(v);
    });
    const sub = AccessibilityInfo.addEventListener?.("reduceMotionChanged", (v) => {
      if (live) setReduceMotion(v);
    });
    return () => {
      live = false;
      sub?.remove?.();
    };
  }, []);

  const animateLayout = useCallback(() => {
    if (reduceMotion) return;
    LayoutAnimation.configureNext({
      duration: 200,
      create: { type: LayoutAnimation.Types.easeInEaseOut, property: LayoutAnimation.Properties.opacity },
      update: { type: LayoutAnimation.Types.easeInEaseOut },
      delete: { type: LayoutAnimation.Types.easeInEaseOut, property: LayoutAnimation.Properties.opacity },
    });
  }, [reduceMotion]);

  const toggleStack = useCallback(
    (groupKey: string) => {
      animateLayout();
      setUnfolded((prev) => {
        const next = new Set(prev);
        if (next.has(groupKey)) next.delete(groupKey);
        else next.add(groupKey);
        return next;
      });
    },
    [animateLayout],
  );

  const loadMore = useCallback((groupKey: string, oldestId: number) => {
    setExtraByGroup((prev) => {
      const cur = prev[groupKey] ?? { events: [], hasMore: true, loading: false, error: null };
      if (cur.loading) return prev;
      return { ...prev, [groupKey]: { ...cur, loading: true, error: null } };
    });
    void act({ type: "listInboxEvents", group: groupKey, before: oldestId, limit: EVENT_PAGE, archived: true }).then((res) => {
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

  const openTarget = useOpenInboxTarget({ archived: true });
  const handleOpenRow = useCallback((row: InboxRowModel) => openTarget(row, row.openTarget), [openTarget]);

  const handleUnarchive = useCallback(
    (row: InboxRowModel) => {
      animateLayout();
      setOpenSwipeRow(null);
      void inboxActions.unarchive(row.group);
    },
    [animateLayout],
  );

  const groups = view?.groups ?? null;
  const rows = useMemo(
    () =>
      (groups ?? []).map((group: InboxGroup) => ({
        group,
        row: describeInboxGroup(group, { nowMs: now, archived: true }),
      })),
    [groups, now],
  );

  const offline = sync.phase === "offline" || conn.status === "offline";
  const loading = !groups && (!view || view.status === "idle" || view.status === "loading");
  const failed = !groups && view?.status === "error";

  const empty = offline && !groups ? (
    <Notice title="Not saved on this device" detail="Connect to load archived items." />
  ) : loading ? (
    <Notice title={conn.status === "connected" ? "Loading Archived…" : "Connecting…"} />
  ) : failed ? (
    <Notice title="Couldn't load Archived" detail={view?.error ?? "Request failed."}>
      <Action label="Try again" onPress={() => session.hub.touch("inbox", { force: true })} />
    </Notice>
  ) : (
    <Notice title="Nothing archived" detail="Items you archive stay here for 90 days." />
  );

  return (
    <View style={[s.fill, { paddingTop: insets.top }]}>
      <Header title="Archived" onBack={back} />
      <ConnNote conn={conn} onRetry={session.retry} />
      <View style={s.fill}>
        <FlatList
          testID="inbox-archived-list"
          data={rows}
          keyExtractor={({ group }) => group.group}
          onScrollBeginDrag={() => openSwipeRow && setOpenSwipeRow(null)}
          contentContainerStyle={[s.list, { paddingBottom: Math.max(insets.bottom, 16) + 64 }, rows.length === 0 && s.grow]}
          indicatorStyle={light ? "black" : "white"}
          renderItem={({ item: { group, row } }) => (
            <InboxRow
              group={group}
              row={row}
              now={now}
              archived
              unfolded={unfolded.has(row.group)}
              extra={extraByGroup[row.group]}
              openRowId={openSwipeRow}
              reduceMotion={reduceMotion}
              onOpenSwipeRow={setOpenSwipeRow}
              onToggleStack={toggleStack}
              onOpenRow={handleOpenRow}
              onOpenEvent={openTarget}
              onLoadMore={loadMore}
              onUnarchive={handleUnarchive}
            />
          )}
          ListFooterComponent={
            rows.length > 0 ? (
              <View style={s.footer}>
                <T size="sub" color="textTertiary" style={s.center}>
                  Kept for 90 days
                </T>
              </View>
            ) : undefined
          }
          ListEmptyComponent={empty}
        />
        <Fade />
        <InboxToast bottom={Math.max(insets.bottom, 16)} />
      </View>
    </View>
  );
}

const s = StyleSheet.create({
  fill: { flex: 1 },
  grow: { flexGrow: 1 },
  list: { paddingTop: 4 },
  footer: { paddingHorizontal: GUTTER, paddingTop: 20, paddingBottom: 12, alignItems: "center" },
  center: { textAlign: "center" },
});
