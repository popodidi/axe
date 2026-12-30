/**
 * What Desktop's Main and renderer say to each other about a sandboxed Tier-2
 * widget: its view's place, state and events. What a widget may do and the
 * messages it sends are shared with the phone (`@axe-os/client-core`
 * widget-sandbox.ts, widget-session.ts).
 */
import type { LinkModifiers, PaneBadge, ReadinessState, ResourceOpenRef, WidgetBlockedEvent, WidgetManifest } from "@axe-os/client-core";

export type WidgetBounds = {
  x: number;
  y: number;
  width: number;
  height: number;
};

export type WidgetPaneStatus = "loading" | "ready" | "error" | "crashed";

export type WidgetPaneState = {
  paneId: string;
  widgetId: string;
  version: string;
  status: WidgetPaneStatus;
  error: string | null;
  readiness: ReadinessState;
  readinessDetail?: string;
  title?: string;
  badge?: PaneBadge;
  attached: boolean;
  visible: boolean;
  osProcessId: number | null;
  authorizedViews: string[];
  activeSubscriptions: number;
  pausedSubscriptions: number;
  blockedEvents: WidgetBlockedEvent[];
};

/** Most recent blocked events `workspace.pane.inspect` returns per pane. */
export const MAX_INSPECT_BLOCKED_EVENTS = 10;

/**
 * Why a live widget gets no data for now: Axe's window is hidden or
 * minimized, the pane is out of sight (its tab is not shown, another pane is
 * zoomed), or something in the window covers it.
 */
export type WidgetDataPaused = "window_hidden" | "pane_hidden" | "covered";

/** Live sandbox diagnostics for one mounted pane (`workspace.pane.inspect`). */
export type WidgetPaneDiagnostics = {
  status: WidgetPaneStatus;
  error: string | null;
  /** The `blob:<sha256>` bundle the sandbox is running. */
  entryRef: string;
  /** Newest last, at most `MAX_INSPECT_BLOCKED_EVENTS`. */
  blockedEvents: WidgetBlockedEvent[];
  activeSubscriptions: number;
  /** Null while data flows, and for a widget that failed. */
  dataPaused: WidgetDataPaused | null;
};

export type WidgetMountOptions = {
  manifest: WidgetManifest;
  configRev: number;
  config: Record<string, unknown>;
  bindings: Record<string, unknown>;
  uiState?: Record<string, unknown>;
  theme: "dark" | "light";
  reducedMotion: boolean;
  focused: boolean;
  visible: boolean;
  bounds: WidgetBounds;
  /** Shown in the Preview Modal: drawn above it while the canvas's widget
   * views are hidden (modal occlusion), Esc / ⌘W there close the modal. */
  overlay?: boolean;
};

export type WidgetEvent =
  | { type: "state"; state: WidgetPaneState }
  | { type: "open_resource"; paneId: string; ref: ResourceOpenRef; modifiers?: LinkModifiers }
  | { type: "ui_state"; paneId: string; uiState: Record<string, unknown> }
  | { type: "focus"; paneId: string }
  /** Esc or ⌘W pressed inside an overlay (Preview Modal) widget view. */
  | { type: "escape"; paneId: string }
  /** `evicted`: Main dropped the view itself (`destroyAll` on a client
   * reconnect); the pane, if still mounted, mounts a new one. */
  | { type: "destroyed"; paneId: string; evicted?: boolean };
