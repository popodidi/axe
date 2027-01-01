/** Any item, drawn by its kind, and one layer of a page that shows several: what lies under the top one stays as it was, out of sight and out of reach. */
import { widgetOf, type DescribedWidget } from "@axe-os/client-core";
import { useMemo, type ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import { itemOf, type Item } from "../links";
import { useTheme } from "../theme";
import { OverviewView } from "../tiles/overviews";
import { PulseView } from "../tiles/pulse";
import { BlobView } from "./blob";
import { DocView } from "./doc";
import { OtherView } from "./other";
import { RunView } from "./run";
import { StoreWidgetView } from "./store-widget";
import { SheetContext, type Sheet } from "./sheet";
import { TaskView } from "./task";
import { WidgetView } from "./widget";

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
    case "overview":
      return <OverviewView id={item.id} goal={item.goal} />;
    case "pulse":
      return <PulseView />;
    case "store":
      return <StoreWidgetView item={item} />;
    case "other":
      return <OtherView item={item} />;
  }
}

type LayerProps = { top: boolean; /** Something else is over it, though nothing in this page is. */ covered?: boolean; back?: () => void; close: () => void; full?: boolean };

export function Layer({ target, ...rest }: { target: string } & LayerProps) {
  const item = useMemo<Item>(() => itemOf(target) ?? { kind: "other", ref: target.slice(0, 200) }, [target]);
  return (
    <Over {...rest}>
      <ItemView item={item} />
    </Over>
  );
}

export function Over({ top, covered = false, back, close, full = false, children }: LayerProps & { children: ReactNode }) {
  const theme = useTheme();
  const shown = top && !covered;
  const sheet = useMemo<Sheet>(() => ({ shown, back, close, full }), [shown, back, close, full]);
  return (
    <SheetContext.Provider value={sheet}>
      <View
        style={[StyleSheet.absoluteFill, { backgroundColor: full ? theme.bg : theme.surface1 }]}
        pointerEvents={top ? "auto" : "none"}
        accessibilityElementsHidden={!top}
        importantForAccessibility={top ? "auto" : "no-hide-descendants"}
      >
        {children}
      </View>
    </SheetContext.Provider>
  );
}
