/**
 * The sheet over a chat that shows one opened item, with Back for what was
 * opened inside it. The chat stays as it is underneath: its place, its draft.
 */
import { widgetOf, type DescribedWidget } from "@axe-os/client-core";
import { router, useLocalSearchParams, useNavigation } from "expo-router";
import { useCallback, useEffect, useMemo, useState } from "react";
import { BackHandler, Platform, StyleSheet, useWindowDimensions, View } from "react-native";
import { initialWindowMetrics, SafeAreaInsetsContext, useSafeAreaInsets } from "react-native-safe-area-context";
import { openChat } from "../threads";
import { useSession } from "../hooks";
import { BlobView } from "../item/blob";
import { DocView } from "../item/doc";
import { OtherView } from "../item/other";
import { RunView } from "../item/run";
import { Grabber, SheetContext, type Sheet } from "../item/sheet";
import { TaskView } from "../item/task";
import { WidgetView } from "../item/widget";
import { Follow, follow, itemOf, type Item } from "../links";
import { DETENTS } from "../sheet-size";
import { useTheme } from "../theme";

function ItemView({ item }: { item: Item }) {
  switch (item.kind) {
    case "task":
      return <TaskView id={item.id} />;
    case "run":
      return <RunView item={item} source={item.source} runId={item.runId} />;
    case "doc":
      return <DocView item={item} />;
    case "blob":
      return <BlobView item={item} />;
    case "widget":
      return <WidgetView entry={widgetOf(item.id) as DescribedWidget} />;
    case "other":
      return <OtherView item={item} />;
  }
}

const close = () => (router.canGoBack() ? router.back() : router.replace("/"));

/** Android lays a sheet out at its full height, also while half of it is shown. */
function useShownHeight(): number | undefined {
  const { height } = useWindowDimensions();
  const nav = useNavigation();
  const [at, setAt] = useState(0);
  useEffect(() => {
    const on = nav.addListener as unknown as (type: string, cb: (e: { data: { index: number; stable: boolean } }) => void) => () => void;
    return on("sheetDetentChange", ({ data }) => data.stable && setAt(data.index));
  }, [nav]);
  // At its fullest it ends below the status bar.
  const full = height - (initialWindowMetrics?.insets.top ?? 0);
  return Platform.OS === "android" ? Math.min(height * (DETENTS[at] ?? 1), full) : undefined;
}

export default function Open() {
  const { to = "" } = useLocalSearchParams<{ to: string }>();
  const theme = useTheme();
  const { ready, server, conn } = useSession();
  const [stack, setStack] = useState<string[]>([to]);
  const height = useShownHeight();
  const insets = useSafeAreaInsets();
  // Android draws its navigation buttons over the sheet: what is shown ends above them, at every height.
  const buttons = Platform.OS === "android" ? insets.bottom : 0;
  const inner = useMemo(() => ({ ...insets, bottom: insets.bottom - buttons }), [insets, buttons]);
  const nav = useNavigation();

  const signedIn = !!server && conn.status !== "unauthorized";
  useEffect(() => {
    if (ready && !signedIn) router.replace("/");
  }, [ready, signedIn]);

  const back = useCallback(() => setStack((s) => (s.length > 1 ? s.slice(0, -1) : s)), []);
  const deep = stack.length > 1;
  useEffect(() => {
    if (!deep) return;
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      back();
      return true;
    });
    return () => sub.remove();
  }, [back, deep]);

  const go = useCallback(
    (target: string) =>
      void follow(target, {
        push: (t) => setStack((s) => [...s, t]),
        toChat: (id, parent) => {
          const { routes, index } = nav.getState() as { routes: { name: string; params?: { id?: string | number } }[]; index: number };
          const under = routes[index - 1];
          close();
          if (under?.name !== "chat/[id]" || Number(under.params?.id) !== id) openChat(id, parent);
        },
      }),
    [nav],
  );

  if (!ready || !signedIn) return null;
  return (
    <Follow.Provider value={go}>
      {/* iOS stretches a list it finds right under the sheet, or by way of first children, over the whole sheet, header and all.
          A view of its own here (a background alone is none) and an empty first child keep it from ours. */}
      <View collapsable={false} style={[height ? { height } : s.fill, { backgroundColor: theme.surface1, paddingBottom: buttons }]}>
        {Platform.OS === "ios" && <View collapsable={false} />}
        <Grabber />
        <SafeAreaInsetsContext.Provider value={inner}>
          <View style={s.fill}>
            {stack.map((target, i) => (
              <Layer key={`${i}:${target}`} target={target} shown={i === stack.length - 1} back={i > 0 ? back : undefined} />
            ))}
          </View>
        </SafeAreaInsetsContext.Provider>
      </View>
    </Follow.Provider>
  );
}

/** One opened item; what lies under the top one stays as it was, out of sight and out of reach. */
function Layer({ target, shown, back }: { target: string; shown: boolean; back?: () => void }) {
  const theme = useTheme();
  const sheet = useMemo<Sheet>(() => ({ shown, back, close }), [shown, back]);
  const item = useMemo<Item>(() => itemOf(target) ?? { kind: "other", ref: target.slice(0, 200) }, [target]);
  return (
    <SheetContext.Provider value={sheet}>
      <View
        style={[StyleSheet.absoluteFill, { backgroundColor: theme.surface1 }]}
        pointerEvents={shown ? "auto" : "none"}
        accessibilityElementsHidden={!shown}
        importantForAccessibility={shown ? "auto" : "no-hide-descendants"}
      >
        <ItemView item={item} />
      </View>
    </SheetContext.Provider>
  );
}

const s = StyleSheet.create({ fill: { flex: 1 } });
