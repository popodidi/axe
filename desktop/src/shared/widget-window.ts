import type { ConfigureInput, PaneInstance, WidgetManifest } from "@axe-os/client-core";

export type WindowWidget = {
  pane: PaneInstance;
  manifest: WidgetManifest;
  theme: "light" | "dark";
};

export type WidgetRequest =
  | { type: "link"; target: string; options?: { userGesture?: boolean; pane?: boolean; newTab?: boolean; altKey?: boolean; view?: { config?: Record<string, unknown>; uiState?: Record<string, unknown> } } }
  | { type: "configure"; patch: ConfigureInput }
  | { type: "removed" };

export function supportsWindow(manifest?: WidgetManifest) {
  return manifest?.source === "store" || /^axe\.(tasks|runs|cost|attention|services|fleet|goals|pulse|terminal)$/.test(manifest?.id ?? "");
}
