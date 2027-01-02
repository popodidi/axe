/**
 * Draws a mounted `canvas.widget.v1` `PaneInstance`: a built-in widget of the
 * shared `WIDGETS` list as its blocks (`described-widget.tsx`) or with its own
 * preset (`CUSTOM`), a store widget in its sandbox.
 */
import { lazy, Suspense, type ComponentType } from "react";
import { type CanvasBoxHost, type CustomWidgetId, type CustomWidgets, type PaneInstance, widgetOf } from "@axe-os/client-core";
import { useWorkspaceStore } from "../workspace-store";
import { DescribedWidget } from "./described-widget";
import { AttentionPreset } from "./presets/attention-preset";
import { BlobPreset } from "./presets/blob-preset";
import { BrowserPreset } from "./presets/browser-preset";
import { ChatPreset } from "./presets/chat-preset";
import { CostPreset } from "./presets/cost-preset";
import { DocPreset } from "./presets/doc-preset";
import { GeneratedWidgetPane } from "./presets/generated-widget-pane";
import { GoalsPreset } from "./presets/goals-preset";
import { PulsePreset } from "./presets/pulse-preset";
import { RoutinePreset } from "./presets/routine-preset";
import { RunPreset } from "./presets/run-preset";
import { ServicePreset } from "./presets/service-preset";
import { TaskPreset } from "./presets/task-preset";
import styles from "./canvas-workspace.module.css";

// Its own chunk: the terminal emulator is large, and most windows never show one.
const TerminalPreset = lazy(() => import("./presets/terminal-preset"));

type Preset = ComponentType<{ pane: PaneInstance; host: CanvasBoxHost }>;

/** The widgets that are not made of blocks. Each has its component here, or this does not compile. */
const CUSTOM: CustomWidgets<Preset> = {
  "axe.doc": DocPreset,
  "axe.blob": BlobPreset,
  "axe.task": TaskPreset,
  "axe.service": ServicePreset,
  "axe.routine": RoutinePreset,
  "axe.chat": ChatPreset,
  "axe.browser": BrowserPreset,
  "axe.cost": CostPreset,
  "axe.run": RunPreset,
  "axe.attention": AttentionPreset,
  "axe.goals": GoalsPreset,
  "axe.pulse": PulsePreset,
  "axe.terminal": TerminalPreset,
};

export function PaneContent({ pane, host }: { pane: PaneInstance; host: CanvasBoxHost }) {
  const workspace = useWorkspaceStore();
  const widget = widgetOf(pane.widgetId);
  if (widget && !widget.custom) return <DescribedWidget entry={widget} pane={pane} host={host} />;
  const Custom = CUSTOM[pane.widgetId as CustomWidgetId];
  if (widget && Custom !== "desktop-only")
    return (
      <Suspense>
        <Custom pane={pane} host={host} />
      </Suspense>
    );
  const reg = workspace.getState().registry.get(pane.widgetId);
  if (reg && reg.manifest.source === "store" && reg.trustTier === 2) {
    return <GeneratedWidgetPane pane={pane} host={host} />;
  }
  return (
    <div className={styles.unsupported} role="status">
      Widget <code>{pane.widgetId}</code> is not registered.
    </div>
  );
}
