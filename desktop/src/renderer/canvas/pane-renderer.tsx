/**
 * Dispatches a mounted `canvas.widget.v1` `PaneInstance` to its host-owned
 * bundled preset renderer (`axe.doc`, `axe.blob`, `axe.task`, `axe.chat`,
 * `axe.browser`, `axe.tasks`, `axe.cost`, `axe.runs`, `axe.run`, `axe.attention`,
 * `axe.services`, `axe.fleet`, `axe.goals`, `axe.pulse`, `axe.terminal`).
 *
 * Non-bundled (`source: "store"`) widgets are schema-validated by the
 * shared contract in Phase 1, but generated execution is intentionally gated
 * until Phase 3.
 */
import { lazy, Suspense } from "react";
import type { CanvasBoxHost, PaneInstance } from "../../shared/canvas/contract";
import { useWorkspaceStore } from "../workspace-store";
import { AttentionPreset } from "./presets/attention-preset";
import { BlobPreset } from "./presets/blob-preset";
import { BrowserPreset } from "./presets/browser-preset";
import { ChatPreset } from "./presets/chat-preset";
import { CostPreset } from "./presets/cost-preset";
import { DocPreset } from "./presets/doc-preset";
import { FleetPreset } from "./presets/fleet-preset";
import { GeneratedWidgetPane } from "./presets/generated-widget-pane";
import { GoalsPreset } from "./presets/goals-preset";
import { PulsePreset } from "./presets/pulse-preset";
import { RunPreset } from "./presets/run-preset";
import { RunsPreset } from "./presets/runs-preset";
import { ServicesPreset } from "./presets/services-preset";
import { TaskPreset } from "./presets/task-preset";
import { TasksPreset } from "./presets/tasks-preset";
import styles from "./canvas-workspace.module.css";

// Its own chunk: the terminal emulator is large, and most windows never show one.
const TerminalPreset = lazy(() => import("./presets/terminal-preset"));

export function PaneContent({ pane, host }: { pane: PaneInstance; host: CanvasBoxHost }) {
  const workspace = useWorkspaceStore();
  switch (pane.widgetId) {
    case "axe.doc":
      return <DocPreset pane={pane} host={host} />;
    case "axe.blob":
      return <BlobPreset pane={pane} host={host} />;
    case "axe.task":
      return <TaskPreset pane={pane} host={host} />;
    case "axe.chat":
      return <ChatPreset pane={pane} host={host} />;
    case "axe.browser":
      return <BrowserPreset pane={pane} host={host} />;
    case "axe.tasks":
      return <TasksPreset pane={pane} host={host} />;
    case "axe.cost":
      return <CostPreset pane={pane} host={host} />;
    case "axe.runs":
      return <RunsPreset pane={pane} host={host} />;
    case "axe.run":
      return <RunPreset pane={pane} host={host} />;
    case "axe.attention":
      return <AttentionPreset pane={pane} host={host} />;
    case "axe.services":
      return <ServicesPreset pane={pane} host={host} />;
    case "axe.fleet":
      return <FleetPreset pane={pane} host={host} />;
    case "axe.goals":
      return <GoalsPreset pane={pane} host={host} />;
    case "axe.pulse":
      return <PulsePreset pane={pane} host={host} />;
    case "axe.terminal":
      return (
        <Suspense>
          <TerminalPreset pane={pane} host={host} />
        </Suspense>
      );
    default: {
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
  }
}
