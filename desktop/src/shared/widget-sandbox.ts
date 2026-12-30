/**
 * Shared types, host-owned capability authorization, and MessagePort protocol
 * for sandboxed Tier-2 agent-generated canvas widgets (Phase 3 —
 * `axe-desktop-canvas-v1.md` §4, §8 D3).
 *
 * Zero Electron or React dependencies so Main, Preload, Renderer, and tests
 * share one authoritative contract.
 */
import type { TouchScope, ViewSnapshot, ViewSpec } from "@axe-os/data-hub";
import type { LinkModifiers, WidgetManifest, PaneBadge, ReadinessState, RequestedCapability, ResourceOpenRef } from "./canvas/contract";

/** Strict all-channel CSP enforced on every generated widget sandbox
 * (`'self'` styles: the Quiet `axe-widget://sandbox/tokens.css`). */
export const WIDGET_SANDBOX_CSP =
  "default-src 'none'; script-src 'self' blob:; style-src 'self' 'unsafe-inline'; img-src data:; connect-src 'none'; form-action 'none'; navigate-to 'none'; frame-src 'none'";

/** Max generated widget JS bundle size loaded from `blob:<sha256>` (2 MiB). */
export const MAX_WIDGET_BUNDLE_BYTES = 2 * 1024 * 1024;

/**
 * Strictly host-owned read-only `ViewSpec` kinds that Tier-2 generated
 * widgets may request. Sensitive private views (`form.detail`,
 * `chat.messages`, `chats.*`, `node.stt`) and all write `HubAction`s are
 * unconditionally excluded.
 *
 * Operations views, audited one by one (canvas widgets plan §3):
 * - `services.list`: the hub carries a summary only (name, owner, kind,
 *   schedule, node, labels, state, restarts, last exit); never a service's
 *   `env` (plain text, may hold secrets), `command`, `cwd`, folder or log path,
 *   or tunnel address.
 * - `node.metrics`: CPU, memory, disk, load and run counts per owner.
 * - `goals.list`: goal names, intent, state, bots and budget.
 * - `routines.list`: the hub carries a summary only (schedule, task title,
 *   owner, labels, next firing), never the task spec or `pre_check` command.
 * - `service.logs` stays excluded: a log tail is arbitrary process output.
 */
export const TIER2_ALLOWED_VIEW_KINDS: ReadonlySet<ViewSpec["kind"]> = new Set<ViewSpec["kind"]>([
  "stats.cost",
  "stats.history",
  "stats.attention",
  "stats.flow",
  "tasks.list",
  "task.detail",
  "task.events",
  "doc.detail",
  "doc.log",
  "doc.comments",
  "blob.meta",
  "tunnels.list",
  "tunnels.detail",
  "bots.list",
  "nodes.list",
  "runtimes.list",
  "services.list",
  "node.metrics",
  "goals.list",
  "routines.list",
]);

/** A snapshot as a widget gets it: of a runtime, its state and quota, not what
 * only the management view reads (its cost, its providers, the node's key). */
export function forWidget(s: ViewSnapshot): ViewSnapshot {
  if (s.kind !== "runtimes.list" || !s.view) return s;
  const { managed: _m, stale: _s, report_age_seconds: _r, can_set_display_name: _c, key: _k, ...view } = s.view;
  const runtimes = view.runtimes.map(({ meter: _me, out_of_credit: _o, spend_7d: _sp, providers: _p, install: _i, ...r }) => r);
  return { ...s, view: { ...view, runtimes } };
}

export type WidgetBounds = {
  x: number;
  y: number;
  width: number;
  height: number;
};

export type WidgetBlockedEvent = {
  kind: "network" | "navigation" | "popup" | "capability" | "link";
  detail: string;
  at: number;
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

/** Messages sent from Main host -> sandboxed widget over MessagePort. */
export type HostToSandboxMessage =
  | {
      type: "init";
      paneId: string;
      windowId: string;
      theme: "dark" | "light";
      reducedMotion: boolean;
      focused: boolean;
      visible: boolean;
      configRev: number;
      config: Record<string, unknown>;
      bindings: Record<string, unknown>;
      uiState?: Record<string, unknown>;
      authorizedViews: string[];
      bundleCode: string;
    }
  | {
      type: "config";
      configRev: number;
      config: Record<string, unknown>;
      bindings: Record<string, unknown>;
    }
  | {
      type: "env";
      theme?: "dark" | "light";
      reducedMotion?: boolean;
      focused?: boolean;
      visible?: boolean;
    }
  | {
      type: "hub_snapshot";
      subId: string;
      snapshot: ViewSnapshot;
      rev: number;
    }
  | {
      type: "hub_denied";
      subId: string;
      code: "rc_denied";
      message: string;
    };

/** Messages sent from sandboxed widget -> Main host over MessagePort. */
export type SandboxToHostMessage =
  | { type: "ready_port" }
  | { type: "hub_subscribe"; subId: string; spec: ViewSpec }
  | { type: "hub_unsubscribe"; subId: string }
  | { type: "hub_touch"; scope: TouchScope; force?: boolean }
  | { type: "set_readiness"; state: ReadinessState; detail?: string }
  | { type: "set_title"; title: string; badge?: PaneBadge }
  | { type: "open_resource"; ref: ResourceOpenRef; modifiers?: LinkModifiers }
  | { type: "set_state"; next: Record<string, unknown> }
  | { type: "runtime_error"; message: string };

/**
 * Computes host-authorized read-only capabilities for a Tier-2 manifest.
 * A manifest may request capabilities, but the host decides which are granted.
 */
export function authorizeTier2Capabilities(manifest: WidgetManifest): RequestedCapability[] {
  const seen = new Set<string>();
  const out: RequestedCapability[] = [];
  for (const cap of manifest.requestedCapabilities) {
    if (cap.access !== "read") continue;
    if (!TIER2_ALLOWED_VIEW_KINDS.has(cap.view as ViewSpec["kind"])) continue;
    if (seen.has(cap.view)) continue;
    seen.add(cap.view);
    out.push({ view: cap.view, access: "read" });
  }
  return out;
}

/** A positive whole number of days, else `undefined` (dropped from the spec). */
const dayCount = (v: unknown) => (typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : undefined);

/** Validates that a `ViewSpec` object is well-formed and allowed for this widget. */
export function validateTier2ViewSpec(
  raw: unknown,
  authorizedViews: ReadonlySet<string>,
): { ok: true; spec: ViewSpec } | { ok: false; message: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, message: "view spec must be an object" };
  }
  const r = raw as Record<string, unknown>;
  const kind = r.kind;
  if (typeof kind !== "string") {
    return { ok: false, message: "view spec kind must be a string" };
  }
  if (!TIER2_ALLOWED_VIEW_KINDS.has(kind as ViewSpec["kind"]) || !authorizedViews.has(kind)) {
    return { ok: false, message: `view ${kind} is not authorized for this widget` };
  }
  switch (kind) {
    case "stats.cost":
      return {
        ok: true,
        spec: {
          kind,
          ...(typeof r.since === "string" ? { since: r.since } : {}),
          ...(typeof r.until === "string" ? { until: r.until } : {}),
          ...(typeof r.breakdown === "string" ? { breakdown: r.breakdown } : {}),
          ...(typeof r.stepDays === "number" && Number.isSafeInteger(r.stepDays) && r.stepDays > 0
            ? { stepDays: r.stepDays }
            : {}),
        },
      };
    case "stats.history":
    case "stats.flow":
      return {
        ok: true,
        spec: {
          kind,
          ...(typeof r.since === "string" ? { since: r.since } : {}),
          ...(typeof r.until === "string" ? { until: r.until } : {}),
        },
      };
    case "stats.attention":
      return {
        ok: true,
        spec: {
          kind,
          ...(typeof r.since === "string" ? { since: r.since } : {}),
          ...(typeof r.until === "string" ? { until: r.until } : {}),
          ...(typeof r.bot === "string" ? { bot: r.bot } : {}),
          ...(dayCount(r.stepDays) !== undefined ? { stepDays: dayCount(r.stepDays) } : {}),
          ...(typeof r.tz === "string" && r.tz && r.tz.length <= 64 ? { tz: r.tz } : {}),
          ...(dayCount(r.heatmapDays) !== undefined ? { heatmapDays: dayCount(r.heatmapDays) } : {}),
        },
      };
    case "tasks.list":
      return {
        ok: true,
        spec: {
          kind,
          ...(typeof r.state === "string" ? { state: r.state } : {}),
          ...(typeof r.owner === "string" ? { owner: r.owner } : {}),
          ...(typeof r.label === "string" ? { label: r.label } : {}),
          ...(typeof r.node === "string" ? { node: r.node } : {}),
          ...(typeof r.repo === "string" ? { repo: r.repo } : {}),
          ...(typeof r.q === "string" ? { q: r.q } : {}),
          ...(r.sort === "updated" || r.sort === "created" || r.sort === "id" ? { sort: r.sort } : {}),
          ...(typeof r.limit === "number" && Number.isSafeInteger(r.limit) && r.limit > 0 ? { limit: r.limit } : {}),
        },
      };
    case "task.detail":
    case "task.events":
      if (typeof r.taskId !== "number" || !Number.isSafeInteger(r.taskId) || r.taskId < 1) {
        return { ok: false, message: `${kind} requires a positive integer taskId` };
      }
      return { ok: true, spec: { kind, taskId: r.taskId } };
    case "doc.detail":
    case "doc.comments":
      if (typeof r.path !== "string" || !r.path.trim() || r.path.length > 512) {
        return { ok: false, message: `${kind} requires a non-empty path` };
      }
      return {
        ok: true,
        spec: {
          kind,
          path: r.path,
          ...(typeof r.version === "string" ? { version: r.version } : {}),
        },
      };
    case "doc.log":
      if (typeof r.path !== "string" || !r.path.trim() || r.path.length > 512) {
        return { ok: false, message: "doc.log requires a non-empty path" };
      }
      return { ok: true, spec: { kind, path: r.path } };
    case "blob.meta":
      if (typeof r.sha256 !== "string" || !/^[0-9a-fA-F]{64}$/.test(r.sha256)) {
        return { ok: false, message: "blob.meta requires a 64-hex sha256" };
      }
      return { ok: true, spec: { kind, sha256: r.sha256.toLowerCase() } };
    case "tunnels.list":
      return { ok: true, spec: { kind } };
    case "tunnels.detail":
      if (typeof r.tunnelId !== "string" || !r.tunnelId.trim() || r.tunnelId.length > 128) {
        return { ok: false, message: "tunnels.detail requires a tunnelId" };
      }
      return { ok: true, spec: { kind, tunnelId: r.tunnelId } };
    case "bots.list":
    case "nodes.list":
      return { ok: true, spec: { kind } };
    case "runtimes.list":
      return { ok: true, spec: { kind, ...(typeof r.node === "string" && r.node ? { node: r.node.slice(0, 128) } : {}) } };
    case "services.list":
    case "routines.list":
      return {
        ok: true,
        spec: {
          kind,
          ...(typeof r.owner === "string" && r.owner ? { owner: r.owner.slice(0, 128) } : {}),
          ...(typeof r.label === "string" && r.label ? { label: r.label.slice(0, 128) } : {}),
        },
      };
    case "goals.list":
      return {
        ok: true,
        spec: {
          kind,
          ...(typeof r.state === "string" && r.state ? { state: r.state.slice(0, 32) } : {}),
          ...(typeof r.bot === "string" && r.bot ? { bot: r.bot.slice(0, 128) } : {}),
          ...(typeof r.label === "string" && r.label ? { label: r.label.slice(0, 128) } : {}),
        },
      };
    case "node.metrics": {
      const ranges = ["1h", "6h", "24h", "7d", "14d", "30d"] as const;
      const range = ranges.find((x) => x === r.range);
      if (r.range !== undefined && !range) return { ok: false, message: "node.metrics range must be 1h, 6h, 24h, 7d, 14d or 30d" };
      return {
        ok: true,
        spec: {
          kind,
          ...(typeof r.node === "string" && r.node ? { node: r.node.slice(0, 128) } : {}),
          ...(range ? { range } : {}),
        },
      };
    }
    default:
      return { ok: false, message: `unsupported view ${kind}` };
  }
}

/** Validates that a `TouchScope` is permitted by this widget's authorized views. */
export function isTouchScopeAuthorized(scope: unknown, authorizedViews: ReadonlySet<string>): scope is TouchScope {
  if (typeof scope === "string") {
    switch (scope) {
      case "stats":
        return (
          authorizedViews.has("stats.cost") ||
          authorizedViews.has("stats.history") ||
          authorizedViews.has("stats.attention") ||
          authorizedViews.has("stats.flow")
        );
      case "tasks":
        return authorizedViews.has("tasks.list") || authorizedViews.has("task.detail") || authorizedViews.has("task.events");
      case "docs":
        return authorizedViews.has("doc.detail") || authorizedViews.has("doc.log") || authorizedViews.has("doc.comments");
      case "blobs":
        return authorizedViews.has("blob.meta");
      case "tunnels":
        return authorizedViews.has("tunnels.list") || authorizedViews.has("tunnels.detail");
      case "bots":
        return authorizedViews.has("bots.list");
      case "nodes":
        return authorizedViews.has("nodes.list") || authorizedViews.has("node.metrics");
      case "services":
        return authorizedViews.has("services.list");
      case "goals":
        return authorizedViews.has("goals.list");
      case "routines":
        return authorizedViews.has("routines.list");
      case "runtimes":
        return authorizedViews.has("runtimes.list");
      default:
        return false;
    }
  }
  if (!scope || typeof scope !== "object" || Array.isArray(scope)) return false;
  const kind = (scope as { kind?: unknown }).kind;
  if (typeof kind !== "string") return false;
  if (kind === "stats") return isTouchScopeAuthorized("stats", authorizedViews);
  return authorizedViews.has(kind);
}

/** Validates an `openResource` payload coming from an untrusted widget sandbox. */
export function validateOpenResourceRef(raw: unknown): ResourceOpenRef | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const kind = r.kind;
  if (kind !== "doc" && kind !== "task" && kind !== "blob" && kind !== "chat" && kind !== "browser") return null;
  if (!r.resource || typeof r.resource !== "object" || Array.isArray(r.resource)) return null;
  return { kind, resource: r.resource as Record<string, unknown> };
}

/** The modifiers the sandbox says were held with the click that called `openResource`. */
export function validateLinkModifiers(raw: unknown): LinkModifiers {
  if (!raw || typeof raw !== "object") return {};
  const m = raw as Record<string, unknown>;
  const held = (["metaKey", "ctrlKey", "shiftKey", "altKey"] as const).filter((k) => m[k] === true);
  return Object.fromEntries(held.map((k) => [k, true]));
}
