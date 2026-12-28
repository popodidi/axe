import type { Display, Rectangle } from "electron";
import { CH } from "../shared/ipc";

export type Placement = { paneId: string; widgetId: string; bounds: Rectangle; display: number; fullScreen: boolean };

export function readPlacements(value: unknown): Placement[] {
  const saved = value as { version?: number; windows?: unknown };
  if (saved?.version !== 1 || !Array.isArray(saved.windows)) return [];
  const unique = new Map<string, Placement>();
  for (const item of saved.windows) {
    const b = item?.bounds;
    if (typeof item?.paneId !== "string" || !/^[\w-]{1,64}$/.test(item.paneId) || typeof item.widgetId !== "string" ||
        !Number.isSafeInteger(item.display) || typeof item.fullScreen !== "boolean" || !b ||
        ![b.x, b.y, b.width, b.height].every(Number.isSafeInteger) || b.width <= 0 || b.height <= 0) continue;
    unique.set(item.paneId, item);
  }
  return [...unique.values()];
}

type Screen = Pick<Display, "id" | "workArea">;
export function visibleBounds(saved: Placement, displays: Screen[], primary: Screen): Rectangle {
  const area = (displays.find((d) => d.id === saved.display) ?? primary).workArea;
  const b = saved.bounds;
  const width = Math.min(area.width, Math.max(480, b.width));
  const height = Math.min(area.height, Math.max(300, b.height));
  return {
    width, height,
    x: Math.max(area.x, Math.min(b.x, area.x + area.width - width)),
    y: Math.max(area.y, Math.min(b.y, area.y + area.height - height)),
  };
}

const reads = new Set<string>([CH.hubSubscribe, CH.hubUnsubscribe, CH.hubResync, CH.hubSetPaused, CH.widgetRequest, CH.linkMenu]);
const native = new Set<string>([CH.widgetMount, CH.widgetUpdateConfig, CH.widgetUpdateEnv, CH.widgetSetBounds, CH.widgetDestroy]);
export function allowsWidgetIpc(owner: { id: string; store: boolean } | undefined, channel: string, args: unknown[]) {
  return !!owner && (reads.has(channel) || (!owner.store && channel === CH.hubTouch) || (owner.store && native.has(channel) && args[0] === owner.id));
}

export function closeFocusedWidget<W extends { close(): void }>(windows: Iterable<{ win: W }>, focused: W | null) {
  for (const { win } of windows) {
    if (win === focused) {
      win.close();
      return true;
    }
  }
  return false;
}
