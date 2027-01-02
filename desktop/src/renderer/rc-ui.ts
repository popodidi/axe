/**
 * Remote control in the renderer: Main's RcHost (main/rc/rc-host.ts) has
 * validated a request against its schema; this reads or applies it with
 * the same store actions and profile saves as the keys, buttons and
 * Settings (hud-store.ts, workspace-store.ts, app.tsx), so the shell's
 * motion, focus, and canvas contract rules hold for remote changes too.
 */
import { useToast } from "@axe-os/ui";
import { useEffect } from "react";
import type { WidgetDataPaused } from "../shared/widget-sandbox";
import {
  authorizeTier2Capabilities,
  type PaneInstance,
  type ReadinessState,
  type WidgetBlockedEvent,
  type WidgetManifest,
  type WidgetRegistry,
} from "@axe-os/client-core";
import type { AxeApi, Result } from "../shared/ipc";
import { ruleSettings, type RuleData } from "../shared/notify-rules";
import type { CompanionSide } from "../shared/profiles";
import { RC_WAIT_MAX_MS, rcError, type RcUiCall, type RcUiReply, type RcWindow } from "../shared/rc";
import { RULES, SETTINGS_CLOSE, SETTINGS_OPEN } from "../shared/settings-rc";
import type { SettingsSection } from "../shared/settings-sections";
import { supportsWindow } from "../shared/widget-window";
import { collectPaneIds, findEnclosingSplit, hasPane, type SplitPosition } from "../shared/canvas/split-tree";
import { clampWidth, type Form, type HudStore } from "./hud-store";
import { hubCachedInboxCount } from "./hub-client";
import { changeRules, loadRules, onRulesChanged, type RulePatch } from "./notification-rules";
import { HIGHLIGHT_S } from "../shared/chat-rc";
import type { DraftStoreApi } from "./draft-store";
import { openLayout, readLayouts, saveLayout } from "./layouts";
import { actApp, appChanges, isAppPath, planApp, readApp, type RcAppContext } from "./rc-app";
import { draftMessage, openChat, rcApi, type RcApi } from "./rc-chat";
import { targetHidden } from "./rc-targets";
import { useRecorder, type Recorder } from "./recorder";
import type { PersistedWorkspace, TabRailPlacement, WorkspaceStoreApi } from "./workspace-store";

function redactBrowserUrl(raw: unknown): unknown {
  if (typeof raw !== "string") return raw;
  try {
    const u = new URL(raw);
    return `${u.origin}${u.pathname}`;
  } catch {
    return raw;
  }
}

function summarizeWorkspaceLayout(ws: WorkspaceStoreApi): Record<string, unknown> {
  const s = ws.getState();
  const panes: Record<string, unknown> = {};
  for (const [paneId, p] of Object.entries(s.panes)) {
    const reg = s.registry.get(p.widgetId);
    const bindings =
      p.widgetId === "axe.browser" && typeof p.bindings.url === "string"
        ? { ...p.bindings, url: redactBrowserUrl(p.bindings.url) }
        : p.bindings;
    panes[paneId] = {
      paneId: p.paneId,
      widgetId: p.widgetId,
      version: p.version,
      source: reg?.manifest.source ?? "store",
      configRev: p.configRev,
      bindings,
      readiness: s.readiness[paneId]?.state ?? "ready",
      ...(s.titles[paneId]?.title ? { title: s.titles[paneId].title } : {}),
    };
  }
  return {
    activeTabId: s.activeTabId,
    tabRail: s.tabRail,
    tabs: s.tabs.map((tab) => ({
      tabId: tab.id,
      title: tab.title,
      active: tab.id === s.activeTabId,
      paneCount: collectPaneIds(tab.root).length,
      paneIds: collectPaneIds(tab.root),
      focusedPaneId: tab.focusedPaneId,
      zoomedPaneId: tab.zoomedPaneId,
    })),
    root: s.root,
    paneIds: collectPaneIds(s.root),
    panes,
    focusedPaneId: s.focusedPaneId,
    zoomedPaneId: s.zoomedPaneId,
  };
}

/** Which resource a pane shows, from its bindings: never a page's own title. */
function paneShows({ bindings: b }: PaneInstance): string | undefined {
  if (typeof b.path === "string") return b.path;
  if (typeof b.url === "string") return URL.canParse(b.url) ? new URL(b.url).origin : undefined;
  if (typeof b.tunnelId === "string") return `tunnel ${b.tunnelId}`;
  if (typeof b.taskId === "number") return `task ${b.taskId}`;
  if (typeof b.chatId === "number") return `chat ${b.chatId}`;
  if (typeof b.sha256 === "string") return `blob ${b.sha256.slice(0, 8)}`;
  return undefined;
}

/** The window in short, as every remote-control answer carries it. */
export function windowSummary(store: HudStore, workspace?: WorkspaceStoreApi, settings?: Pick<RcSettingsUi, "current">): RcWindow {
  const s = store.getState();
  const ws = workspace?.getState();
  const section = settings?.current?.();
  return {
    chat: { form: s.form, side: s.side, width: s.width, open: s.chatId, thread: s.threadId },
    canvas: ws
      ? {
          tab: ws.activeTabId,
          tabs: ws.tabs.length,
          panes: collectPaneIds(ws.root).flatMap((id) => {
            const pane = ws.panes[id];
            if (!pane) return [];
            const shows = paneShows(pane);
            return [{ id, widget: pane.widgetId, ...(shows ? { shows } : {}), state: ws.readiness[id]?.state ?? "loading" }];
          }),
          focus: ws.focusedPaneId,
          zoom: ws.zoomedPaneId,
        }
      : null,
    over: s.preview ? "preview" : section !== undefined && section !== null ? `settings:${section}` : section === undefined && settings?.current ? "settings" : s.cmdk ? "search" : null,
  };
}

/** Settings as remote control reaches it: the dialog, and the notification rules on the server. */
export type RcSettingsUi = {
  open(section: string): boolean | void;
  /** False: the owner has unsaved edits there. */
  close(): boolean;
  /** The section shown; undefined: open, not on one yet; null: Settings is closed. */
  current?(): SettingsSection | null | undefined;
  loadRules(): Promise<Result<RuleData>>;
  changeRules(patch: RulePatch): Promise<Result<RuleData>>;
};

const byPath = (data: RuleData): Record<string, unknown> => Object.fromEntries(Object.entries(ruleSettings(data)).map(([k, v]) => [`${RULES}${k}`, v]));
const rulesError = (r: { status: number; error: string }) =>
  r.status === 400 ? rcError(400, "rc_invalid", r.error) : rcError(409, "rc_unavailable", `the notification rules did not answer: ${r.error}`.slice(0, 500));

function read(store: HudStore, paths: string[], workspace?: WorkspaceStoreApi): Record<string, unknown> {
  const s = store.getState();
  const all: Record<string, unknown> = {
    "companion.form": s.form,
    "companion.side": s.side,
    "companion.width": s.width,
    "companion.messages": { chatId: s.chatId, threadId: s.threadId },
  };
  if (workspace) {
    const ws = workspace.getState();
    all["workspace.layout"] = summarizeWorkspaceLayout(workspace);
    all["workspace.focus"] = ws.focusedPaneId;
    all["workspace.zoom"] = ws.zoomedPaneId;
    all["workspace.tabRail.placement"] = ws.tabRail.placement;
    all["workspace.tabRail.collapsed"] = ws.tabRail.collapsed;
  }
  return Object.fromEntries(paths.filter((p) => p in all).map((p) => [p, all[p]]));
}

function normalizePosition(raw: unknown): SplitPosition | "replace" | "auto" {
  switch (raw) {
    case "left":
      return "left";
    case "right":
      return "right";
    case "up":
    case "top":
      return "top";
    case "down":
    case "bottom":
      return "bottom";
    case "replace":
      return "replace";
    default:
      return "auto";
  }
}

/** Whether a pane is still open, in any tab. */
function paneOpen(s: ReturnType<WorkspaceStoreApi["getState"]>, paneId: string): boolean {
  return paneId in s.panes || s.tabs.some((t) => t.id !== s.activeTabId && paneId in t.panes);
}

/** Resolves once the pane settles, is closed, or the time is up. */
async function waitForPaneReady(ws: WorkspaceStoreApi, paneId: string, timeoutMs: number, maxMs = 5000): Promise<ReadinessState> {
  const capped = Math.min(Math.max(100, timeoutMs), maxMs);
  const current = ws.getState().readiness[paneId]?.state;
  if (current === "ready" || current === "error" || current === "stale") return current;
  return new Promise<ReadinessState>((resolve) => {
    let done = false;
    const finish = (state: ReadinessState) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      unsub();
      resolve(state);
    };
    const unsub = ws.subscribe((s) => {
      const st = s.readiness[paneId]?.state;
      if (st === "ready" || st === "error" || st === "stale") finish(st);
      else if (!paneOpen(s, paneId)) finish("loading");
    });
    const timer = setTimeout(() => {
      finish(ws.getState().readiness[paneId]?.state ?? "loading");
    }, capped);
  });
}

/** The bundled preset ids `reg` can open, each with the bindings it needs. */
function unknownWidgetHint(reg: WidgetRegistry): string {
  const ids = reg
    .list()
    .filter((w) => w.manifest.source === "bundled")
    .map(({ manifest: { id, bindingsSchema: b } }) => {
      const needs = b.required?.join(", ") ?? b.oneOf?.map((o) => o.required?.join(", ")).join(" or ");
      return needs ? `${id} (bindings: ${needs})` : id;
    });
  return `bundled widgets: ${ids.join(", ")}; for a store widget pass manifest=doc:<path>`;
}

async function ensureWidgetRegistered(
  ws: WorkspaceStoreApi,
  api: Pick<AxeApi, "widgetLoadManifest">,
  widgetId: string,
  manifestRef?: string,
  /** Refuses a manifest of another version, before it is registered. */
  version?: string,
): Promise<{ ok: true; replaced?: WidgetManifest } | { ok: false; error: ReturnType<typeof rcError> }> {
  const reg = ws.getState().registry;
  if (manifestRef) {
    if (widgetId.startsWith("axe.")) {
      return { ok: false, error: rcError(403, "rc_denied", `cannot override bundled preset ${widgetId} with a store manifest`) };
    }
    if (!api.widgetLoadManifest) {
      return { ok: false, error: rcError(501, "rc_unavailable", "widget manifest loading is unavailable") };
    }
    const loaded = await api.widgetLoadManifest(manifestRef);
    if (!loaded.ok) {
      return {
        ok: false,
        error: rcError(loaded.status || 400, loaded.status === 403 ? "rc_denied" : "rc_invalid", loaded.error),
      };
    }
    if (loaded.value.id !== widgetId) {
      return {
        ok: false,
        error: rcError(400, "rc_invalid", `manifest id ${loaded.value.id} does not match widget ${widgetId}`),
      };
    }
    if (version !== undefined && loaded.value.version !== version) {
      return {
        ok: false,
        error: rcError(400, "rc_invalid", `the store has ${widgetId} ${loaded.value.version}, not ${version}`),
      };
    }
    const replaced = reg.get(widgetId)?.manifest;
    const registered = reg.registerStore(loaded.value);
    if (!registered.ok) {
      return { ok: false, error: rcError(registered.error.status, registered.error.code, registered.error.message) };
    }
    return { ok: true, replaced };
  }
  if (!reg.get(widgetId)) {
    return { ok: false, error: rcError(400, "rc_invalid", `unknown widget ${widgetId}`, unknownWidgetHint(reg)) };
  }
  return { ok: true };
}

function resolveBackRef(id: unknown, createdIds: string[]): string | undefined {
  if (typeof id !== "string") return undefined;
  const m = /^\$(\d+)$/.exec(id);
  if (m) {
    const idx = Number(m[1]);
    return createdIds[idx];
  }
  return id;
}

async function runWorkspaceOp(
  op: string,
  args: Record<string, unknown>,
  ws: WorkspaceStoreApi,
  api: Pick<AxeApi, "widgetLoadManifest" | "browserAction" | "browserNavigate">,
  createdIds: string[] = [],
): Promise<{ ok: true; value: Record<string, unknown>; touchedPaneIds: string[]; createdPaneId?: string } | { ok: false; error: ReturnType<typeof rcError> }> {
  const s = ws.getState();

  switch (op) {
    case "pane.open":
    case "pane.split": {
      const widgetId = String(args.widget ?? "");
      const manifestRef = typeof args.manifest === "string" ? args.manifest : undefined;
      const ensured = await ensureWidgetRegistered(ws, api, widgetId, manifestRef);
      if (!ensured.ok) return ensured;

      const rawTarget = args.targetPaneId !== undefined ? resolveBackRef(args.targetPaneId, createdIds) : undefined;
      if (args.targetPaneId !== undefined && (!rawTarget || !hasPane(ws.getState().root, rawTarget))) {
        return { ok: false, error: rcError(400, "rc_invalid", `stale or unknown targetPaneId ${String(args.targetPaneId)}`) };
      }

      const bindings = (args.bindings && typeof args.bindings === "object" && !Array.isArray(args.bindings) ? args.bindings : {}) as Record<string, unknown>;
      const config = (args.config && typeof args.config === "object" && !Array.isArray(args.config) ? args.config : {}) as Record<string, unknown>;
      const pos = op === "pane.split" ? normalizePosition(args.position) : normalizePosition(args.position ?? "auto");
      const ratio = typeof args.ratio === "number" ? args.ratio : undefined;
      // Default focus=false on background opens when canvas already has panes (Rex pattern §6.1).
      const hasExisting = ws.getState().root !== null;
      const focus = typeof args.focus === "boolean" ? args.focus : !hasExisting;

      let paneId: string;
      let version: string;
      let configRev: number;

      if (pos === "auto") {
        const res = ws.getState().openAutoSplitPane({
          widgetId,
          bindings,
          config,
          originPaneId: rawTarget,
          manifestRef,
        });
        if (!res.ok) {
          return { ok: false, error: rcError(res.error.status, res.error.code, res.error.message) };
        }
        paneId = res.value.pane.paneId;
        version = res.value.pane.version;
        configRev = res.value.pane.configRev;
        if (!focus && hasExisting && s.focusedPaneId && hasPane(ws.getState().root, s.focusedPaneId)) {
          ws.getState().focusPane(s.focusedPaneId);
        }
      } else {
        const res = ws.getState().splitPaneManual({
          targetPaneId: rawTarget,
          position: pos,
          widgetId,
          bindings,
          config,
          ratio,
          focus,
          manifestRef,
        });
        if (!res.ok) {
          return { ok: false, error: rcError(res.error.status, res.error.code, res.error.message) };
        }
        paneId = res.value.pane.paneId;
        version = res.value.pane.version;
        configRev = res.value.pane.configRev;
      }

      let readiness = ws.getState().readiness[paneId]?.state ?? "loading";
      if (args.waitReady === true) {
        readiness = await waitForPaneReady(ws, paneId, typeof args.timeoutMs === "number" ? args.timeoutMs : 3000);
      }

      return {
        ok: true,
        value: { paneId, widgetId, version, configRev, readiness },
        touchedPaneIds: [paneId],
        createdPaneId: paneId,
      };
    }

    case "pane.resize": {
      const ratio = args.ratio;
      if (typeof ratio !== "number" || !Number.isFinite(ratio)) {
        return { ok: false, error: rcError(400, "rc_invalid", "ratio must be a number in [0.15, 0.85]") };
      }
      if (typeof args.splitId === "string") {
        ws.getState().resizeSplit(args.splitId, ratio);
        return { ok: true, value: { splitId: args.splitId, ratio }, touchedPaneIds: [] };
      }
      const paneId = resolveBackRef(args.paneId, createdIds);
      if (!paneId || !hasPane(ws.getState().root, paneId)) {
        return { ok: false, error: rcError(400, "rc_invalid", `stale or unknown paneId ${String(args.paneId)}`) };
      }
      const axis = args.axis === "vertical" ? "vertical" : "horizontal";
      const enc = findEnclosingSplit(ws.getState().root, paneId, axis);
      if (!enc) {
        return { ok: false, error: rcError(400, "rc_invalid", `pane ${paneId} has no enclosing ${axis} split`) };
      }
      ws.getState().resizeSplit(enc.splitId, ratio);
      return { ok: true, value: { splitId: enc.splitId, paneId, ratio }, touchedPaneIds: [paneId] };
    }

    case "pane.move": {
      const paneId = resolveBackRef(args.paneId, createdIds);
      const targetPaneId = resolveBackRef(args.targetPaneId, createdIds);
      if (!paneId || !hasPane(ws.getState().root, paneId)) {
        return { ok: false, error: rcError(400, "rc_invalid", `stale or unknown paneId ${String(args.paneId)}`) };
      }
      if (!targetPaneId || !hasPane(ws.getState().root, targetPaneId)) {
        return { ok: false, error: rcError(400, "rc_invalid", `stale or unknown targetPaneId ${String(args.targetPaneId)}`) };
      }
      ws.getState().swapPanes(paneId, targetPaneId);
      return { ok: true, value: { paneId, targetPaneId }, touchedPaneIds: [paneId, targetPaneId] };
    }

    case "pane.navigate": {
      const paneId = resolveBackRef(args.paneId, createdIds);
      if (!paneId || !ws.getState().panes[paneId]) {
        return { ok: false, error: rcError(400, "rc_invalid", `stale or unknown paneId ${String(args.paneId)}`) };
      }
      const inst = ws.getState().panes[paneId];
      if (typeof args.action === "string") {
        if (inst.widgetId !== "axe.browser") {
          return { ok: false, error: rcError(400, "rc_invalid", `navigation action ${args.action} only applies to axe.browser panes`) };
        }
        if (api.browserAction) {
          const r = await api.browserAction(paneId, args.action as "back" | "forward" | "reload" | "stop");
          if (!r.ok) return { ok: false, error: rcError(r.status || 400, "rc_invalid", r.error) };
        }
        return { ok: true, value: { paneId, action: args.action }, touchedPaneIds: [paneId] };
      }
      const nextBindings: Record<string, unknown> = {};
      for (const k of ["url", "tunnelId", "path", "version", "taskId", "sha256", "chatId"] as const) {
        if (args[k] !== undefined) nextBindings[k] = args[k];
      }
      if (Object.keys(nextBindings).length === 0) {
        return { ok: false, error: rcError(400, "rc_invalid", "navigate requires a binding field or action") };
      }
      const mode = inst.widgetId === "axe.browser" && (nextBindings.url !== undefined || nextBindings.tunnelId !== undefined) ? "replace" : "patch";
      const res = ws.getState().configurePane(paneId, { mode, bindings: nextBindings });
      if (!res.ok) {
        return { ok: false, error: rcError(res.error.status, res.error.code, res.error.message) };
      }
      let readiness = ws.getState().readiness[paneId]?.state ?? "loading";
      if (args.waitReady === true) {
        readiness = await waitForPaneReady(ws, paneId, typeof args.timeoutMs === "number" ? args.timeoutMs : 3000);
      }
      return {
        ok: true,
        value: { paneId, configRev: res.value.instance.configRev, applied: res.value.applied, readiness },
        touchedPaneIds: [paneId],
      };
    }

    case "pane.configure": {
      const paneId = resolveBackRef(args.paneId, createdIds);
      if (!paneId || !ws.getState().panes[paneId]) {
        return { ok: false, error: rcError(400, "rc_invalid", `stale or unknown paneId ${String(args.paneId)}`) };
      }
      const inst = ws.getState().panes[paneId];
      let nextVersion = typeof args.version === "string" ? args.version : undefined;
      let nextEntryRef: string | undefined;
      let replaced: WidgetManifest | undefined;
      const current = ws.getState().registry.get(inst.widgetId)?.manifest;
      // A version alone means the pane's own manifest, re-read: the version and the bundle change together.
      const own = nextVersion !== undefined && current?.source === "store" ? inst.manifestRef : undefined;
      const manifestRef = typeof args.manifest === "string" ? args.manifest : own;
      if (manifestRef === undefined && nextVersion !== undefined && current && nextVersion !== current.version) {
        return { ok: false, error: rcError(400, "rc_invalid", `${inst.widgetId} is at version ${current.version}, not ${nextVersion}`) };
      }
      if (manifestRef !== undefined) {
        const ensured = await ensureWidgetRegistered(ws, api, inst.widgetId, manifestRef, typeof args.manifest === "string" ? undefined : nextVersion);
        if (!ensured.ok) return ensured;
        replaced = ensured.replaced;
        const loaded = ws.getState().registry.get(inst.widgetId)?.manifest;
        nextVersion = loaded?.version ?? nextVersion;
        if (loaded?.entry.kind === "blob") nextEntryRef = loaded.entry.ref;
      }
      const mode = args.mode === "replace" ? "replace" : "patch";
      const res = ws.getState().configurePane(paneId, {
        mode,
        ifConfigRev: typeof args.ifConfigRev === "number" ? args.ifConfigRev : undefined,
        config: args.config && typeof args.config === "object" && !Array.isArray(args.config) ? (args.config as Record<string, unknown>) : undefined,
        bindings: args.bindings && typeof args.bindings === "object" && !Array.isArray(args.bindings) ? (args.bindings as Record<string, unknown>) : undefined,
        version: nextVersion,
        entryRef: nextEntryRef,
      });
      if (!res.ok) {
        // The pane keeps its version, so the widget keeps its manifest.
        if (replaced) ws.getState().registry.registerStore(replaced);
        const extra = res.error.code === "rc_conflict" ? { rev: res.error.currentRev } : undefined;
        return { ok: false, error: rcError(res.error.status, res.error.code, res.error.message, undefined, extra) };
      }
      if (args.uiState && typeof args.uiState === "object" && !Array.isArray(args.uiState)) {
        ws.getState().setPaneUiState(paneId, { ...ws.getState().panes[paneId]?.uiState, ...(args.uiState as Record<string, unknown>) });
      }
      return {
        ok: true,
        value: {
          paneId,
          widgetId: res.value.instance.widgetId,
          version: res.value.instance.version,
          ...(res.value.instance.entryRef ? { entryRef: res.value.instance.entryRef } : {}),
          configRev: res.value.instance.configRev,
          applied: res.value.applied,
        },
        touchedPaneIds: [paneId],
      };
    }

    case "pane.close": {
      const paneId = resolveBackRef(args.paneId, createdIds);
      if (!paneId || !ws.getState().panes[paneId]) {
        return { ok: false, error: rcError(400, "rc_invalid", `stale or unknown paneId ${String(args.paneId)}`) };
      }
      ws.getState().closePane(paneId);
      return { ok: true, value: { paneId, closed: true }, touchedPaneIds: [] };
    }

    case "focus": {
      const paneId = args.paneId === null ? null : resolveBackRef(args.paneId, createdIds);
      if (paneId !== null && (!paneId || !hasPane(ws.getState().root, paneId))) {
        return { ok: false, error: rcError(400, "rc_invalid", `stale or unknown paneId ${String(args.paneId)}`) };
      }
      ws.getState().focusPane(paneId);
      return { ok: true, value: { focusedPaneId: paneId }, touchedPaneIds: paneId ? [paneId] : [] };
    }

    case "zoom": {
      const paneId = args.paneId === null ? null : resolveBackRef(args.paneId, createdIds);
      if (paneId !== null && (!paneId || !hasPane(ws.getState().root, paneId))) {
        return { ok: false, error: rcError(400, "rc_invalid", `stale or unknown paneId ${String(args.paneId)}`) };
      }
      ws.getState().setZoom(paneId);
      return { ok: true, value: { zoomedPaneId: paneId }, touchedPaneIds: paneId ? [paneId] : [] };
    }

    case "tab.create": {
      const title = typeof args.title === "string" ? args.title : null;
      const activate = typeof args.activate === "boolean" ? args.activate : true;
      const tab = ws.getState().createTab({ title, activate });
      return {
        ok: true,
        value: { tabId: tab.id, title: tab.title, active: ws.getState().activeTabId === tab.id },
        touchedPaneIds: [],
        createdPaneId: tab.id,
      };
    }

    case "tab.select": {
      const tabId = resolveBackRef(args.tabId, createdIds);
      if (!tabId || !ws.getState().selectTab(tabId)) {
        return { ok: false, error: rcError(400, "rc_invalid", `stale or unknown tabId ${String(args.tabId)}`) };
      }
      return { ok: true, value: { activeTabId: tabId }, touchedPaneIds: [] };
    }

    case "tab.close": {
      const tabId = args.tabId !== undefined ? resolveBackRef(args.tabId, createdIds) : ws.getState().activeTabId;
      if (!tabId || !ws.getState().tabs.some((t) => t.id === tabId)) {
        return { ok: false, error: rcError(400, "rc_invalid", `stale or unknown tabId ${String(args.tabId)}`) };
      }
      ws.getState().closeTab(tabId);
      return { ok: true, value: { closedTabId: tabId, activeTabId: ws.getState().activeTabId }, touchedPaneIds: [] };
    }

    case "tab.rename": {
      const tabId = resolveBackRef(args.tabId, createdIds);
      const title = args.title === null ? null : typeof args.title === "string" ? args.title : null;
      if (!tabId || !ws.getState().renameTab(tabId, title)) {
        return { ok: false, error: rcError(400, "rc_invalid", `stale or unknown tabId ${String(args.tabId)}`) };
      }
      const updated = ws.getState().tabs.find((t) => t.id === tabId);
      return { ok: true, value: { tabId, title: updated?.title ?? null }, touchedPaneIds: [] };
    }

    case "tab.move": {
      const tabId = resolveBackRef(args.tabId, createdIds);
      if (!tabId || !ws.getState().tabs.some((t) => t.id === tabId)) {
        return { ok: false, error: rcError(400, "rc_invalid", `stale or unknown tabId ${String(args.tabId)}`) };
      }
      if (typeof args.index !== "number" || !Number.isInteger(args.index) || args.index < 0) {
        return { ok: false, error: rcError(400, "rc_invalid", "index must be 0 or more") };
      }
      ws.getState().moveTab(tabId, Math.min(args.index, ws.getState().tabs.length - 1));
      return { ok: true, value: { tabId, index: ws.getState().tabs.findIndex((t) => t.id === tabId) }, touchedPaneIds: [] };
    }

    case "tabRail.set": {
      if (args.placement !== undefined) {
        if (args.placement !== "top" && args.placement !== "left" && args.placement !== "right" && args.placement !== "bottom") {
          return { ok: false, error: rcError(400, "rc_invalid", `invalid tab rail placement ${String(args.placement)}`) };
        }
        ws.getState().setTabRailPlacement(args.placement);
      }
      if (args.collapsed !== undefined) {
        if (typeof args.collapsed !== "boolean") {
          return { ok: false, error: rcError(400, "rc_invalid", "collapsed must be a boolean") };
        }
        ws.getState().setTabRailCollapsed(args.collapsed);
      }
      return { ok: true, value: { tabRail: ws.getState().tabRail }, touchedPaneIds: [] };
    }

    default:
      return { ok: false, error: rcError(400, "rc_invalid", `unknown workspace op ${op}`) };
  }
}

/** Resolves once the window has drawn what the page holds now; at once while it is hidden and draws nothing. */
function drawn(): Promise<void> {
  if (document.hidden) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      document.removeEventListener("visibilitychange", done);
      resolve();
    };
    document.addEventListener("visibilitychange", done);
    // The first callback runs before a frame is drawn, the second after it.
    requestAnimationFrame(() => requestAnimationFrame(done));
  });
}

async function measureScreenshotTarget(
  target: string,
  waitReady: boolean,
  timeoutMs: number,
  store: HudStore,
  workspace?: WorkspaceStoreApi,
): Promise<RcUiReply> {
  if (typeof document === "undefined") {
    return { ok: false, error: rcError(409, "rc_unavailable", "no renderer document available") };
  }
  // The picture is of the last drawn frame, which may still have a dialog that has just closed.
  await drawn();
  const hud = store.getState();
  const isModalOccluding =
    hud.cmdk ||
    !!hud.preview ||
    !!document.querySelector('[role="dialog"], [role="alertdialog"], [data-testid="rc-consent-dialog"]');

  let el: Element | null = null;
  let paneId: string | undefined;

  if (target === "app") {
    el = document.documentElement;
  } else if (target === "canvas") {
    if (isModalOccluding || hud.form === "full") {
      return { ok: false, error: rcError(409, "rc_occluded", "canvas is occluded by a modal or expanded companion") };
    }
    el = document.querySelector('[data-testid="workspace"]');
  } else if (target === "companion") {
    if (hud.form === "hidden") {
      return { ok: false, error: rcError(409, "rc_occluded", "companion is currently hidden") };
    }
    el = document.querySelector('[data-testid="companion"], [data-testid="hud-card"], [data-testid="chat-surface"]');
  } else if (target.startsWith("pane:")) {
    paneId = target.slice("pane:".length);
    const wsState = workspace?.getState();
    if (!workspace || !wsState || !paneId) {
      return { ok: false, error: rcError(400, "rc_invalid", `unknown or stale paneId ${paneId}`) };
    }
    if (!wsState.panes[paneId]) {
      const inInactiveTab = wsState.tabs.some((t) => t.id !== wsState.activeTabId && paneId! in t.panes);
      if (inInactiveTab) {
        return { ok: false, error: rcError(409, "rc_occluded", `pane ${paneId} is in an inactive tab`) };
      }
      return { ok: false, error: rcError(400, "rc_invalid", `unknown or stale paneId ${paneId}`) };
    }
    if (isModalOccluding || hud.form === "full") {
      return { ok: false, error: rcError(409, "rc_occluded", `pane ${paneId} is occluded by a modal or overlay`) };
    }
    if (wsState.zoomedPaneId && wsState.zoomedPaneId !== paneId) {
      return { ok: false, error: rcError(409, "rc_occluded", `pane ${paneId} is hidden while ${wsState.zoomedPaneId} is zoomed`) };
    }
    if (waitReady) {
      const st = await waitForPaneReady(workspace, paneId, timeoutMs);
      if (st === "loading") {
        return { ok: false, error: rcError(409, "rc_not_ready", `pane ${paneId} did not become ready within ${timeoutMs} ms`) };
      }
    } else if (wsState.readiness[paneId]?.state === "loading") {
      return { ok: false, error: rcError(409, "rc_not_ready", `pane ${paneId} is still loading`) };
    }
    el = document.querySelector(`[data-testid="canvas-pane-${paneId}"]`);
    if (!el) {
      return { ok: false, error: rcError(409, "rc_occluded", `pane ${paneId} is currently hidden`) };
    }
  } else {
    return { ok: false, error: rcError(400, "rc_invalid", `unknown screenshot target ${target}`, "use app, canvas, companion, or pane:<paneId>") };
  }

  if (!el) {
    return { ok: false, error: rcError(409, "rc_occluded", `screenshot target ${target} is not visible`) };
  }

  const r = el.getBoundingClientRect();
  const rect = {
    x: Math.max(0, Math.round(r.left)),
    y: Math.max(0, Math.round(r.top)),
    width: Math.max(0, Math.round(r.width)),
    height: Math.max(0, Math.round(r.height)),
  };
  if (rect.width <= 0 || rect.height <= 0) {
    return { ok: false, error: rcError(409, "rc_occluded", `screenshot target ${target} has zero visible bounds`) };
  }

  // Sealed-form & secret input redaction (fail-closed): find every visible sealed
  // element intersecting the target rect.
  const sealedEls = document.querySelectorAll(
    '[data-sealed-form], [data-testid="sealed-form-card"], [data-testid="sealed-note"], input[type="password"]',
  );
  const redactedRects: { x: number; y: number; width: number; height: number }[] = [];
  for (const node of sealedEls) {
    // Check if the node is visibly rendered; fail closed if a sealed form is marked
    // unredacted/opaque or cannot be cleanly measured.
    if (node.hasAttribute("data-sealed-unmaskable")) {
      return {
        ok: false,
        error: rcError(409, "rc_redacted_blocked", "target contains a sealed form that cannot be cleanly masked"),
      };
    }
    const sr = node.getBoundingClientRect();
    if (sr.width <= 0 || sr.height <= 0) continue;
    const ix1 = Math.max(rect.x, Math.floor(sr.left));
    const iy1 = Math.max(rect.y, Math.floor(sr.top));
    const ix2 = Math.min(rect.x + rect.width, Math.ceil(sr.right));
    const iy2 = Math.min(rect.y + rect.height, Math.ceil(sr.bottom));
    if (ix2 > ix1 && iy2 > iy1) {
      redactedRects.push({
        x: ix1 - rect.x,
        y: iy1 - rect.y,
        width: ix2 - ix1,
        height: iy2 - iy1,
      });
    }
  }

  return {
    ok: true,
    value: {
      rect,
      dpr: typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1,
      ...(paneId ? { paneId } : {}),
      redactedRects,
    },
  };
}

/**
 * Tier-2 sandbox diagnostics for `workspace.pane.inspect`: Main's live view
 * state, or `unmounted` when no sandbox runs for the pane (an inactive tab,
 * a mount that never started, or a build without generated widgets).
 */
async function inspectSandbox(
  api: Pick<AxeApi, "widgetInspect">,
  inst: PaneInstance,
): Promise<{ status: string; error: string | null; entryRef: string | null; blockedEvents: WidgetBlockedEvent[]; dataPaused: WidgetDataPaused | null }> {
  const live = api.widgetInspect ? await api.widgetInspect(inst.paneId) : null;
  if (live?.ok && live.value) {
    return {
      status: live.value.status,
      error: live.value.error,
      entryRef: live.value.entryRef || inst.entryRef || null,
      blockedEvents: live.value.blockedEvents,
      dataPaused: live.value.dataPaused,
    };
  }
  return {
    status: "unmounted",
    error: live && !live.ok ? live.error : null,
    entryRef: inst.entryRef ?? null,
    blockedEvents: [],
    dataPaused: null,
  };
}

/**
 * The canvas as the last remote-control change left it, and the first of
 * those changes with none of the owner's own after it: Undo there never
 * takes a change of the owner's with it.
 */
const canvasRuns = new WeakMap<WorkspaceStoreApi, { revision: number; change: number; from: number }>();
type CanvasBefore = { canvas: PersistedWorkspace; revision: number };

const canvasBefore = (ws: WorkspaceStoreApi): CanvasBefore => ({ canvas: ws.getState().serialize(), revision: ws.getState().revision });

function canvasChanged(ws: WorkspaceStoreApi, before: CanvasBefore): { ok: true; undoWorkspace: unknown } {
  const run = canvasRuns.get(ws);
  const change = (run?.change ?? 0) + 1;
  canvasRuns.set(ws, { revision: ws.getState().revision, change, from: run && run.revision === before.revision ? run.from : change });
  return { ok: true, undoWorkspace: { ...before.canvas, change } };
}

/** Whether the owner changed the canvas after the change that `snapshot` is from. */
function ownerChangedSince(ws: WorkspaceStoreApi, snapshot: unknown): boolean {
  const run = canvasRuns.get(ws);
  const change = (snapshot as { change?: unknown } | null)?.change;
  return !!run && (run.revision !== ws.getState().revision || (typeof change === "number" && change < run.from));
}

export async function applyRc(
  call: RcUiCall,
  store: HudStore,
  api: Pick<AxeApi, "updateProfile" | "widgetLoadManifest" | "widgetInspect" | "browserAction" | "browserNavigate">,
  profile: string | undefined,
  toast?: (text: string) => void,
  workspace?: WorkspaceStoreApi,
  settings?: RcSettingsUi,
  chats?: { api: RcApi; drafts: DraftStoreApi; recorder: Recorder },
): Promise<RcUiReply> {
  const app: RcAppContext | null = chats ? { api: chats.api, hud: store, workspace, settings, recorder: chats.recorder } : null;
  const s = store.getState();
  switch (call.op) {
    case "read": {
      const value = read(store, call.paths, workspace);
      const own = call.paths.filter(isAppPath);
      if (app && own.length) Object.assign(value, await readApp(app, own));
      if (chats && call.paths.includes("workspace.layouts")) value["workspace.layouts"] = (await readLayouts(chats.api)).map(({ name, at, canvas }) => ({ name, at, tabs: canvas.tabs.length }));
      const rules = call.paths.filter((p) => p.startsWith(RULES));
      if (rules.length && settings) {
        const r = await settings.loadRules();
        // A read of the whole window still answers without them.
        if (!r.ok && rules.length === call.paths.length) return { ok: false, error: rulesError(r) };
        const all = r.ok ? byPath(r.value) : {};
        for (const p of rules) if (p in all) value[p] = all[p];
      }
      return { ok: true, value };
    }
    case "apply": {
      const p = call.patch;
      // What can be refused goes first, so a refused call changes nothing.
      for (const k of ["workspace.focus", "workspace.zoom"]) {
        const pid = p[k];
        if (typeof pid === "string" && workspace && !hasPane(workspace.getState().root, pid)) {
          return { ok: false, error: rcError(400, "rc_invalid", `stale or unknown paneId ${pid}`) };
        }
      }
      const own = Object.keys(p).filter(isAppPath);
      const plan = own.length ? (app ? await planApp(app, p) : { ok: false as const, error: rcError(409, "rc_unavailable", "this window has none of that") }) : null;
      if (plan && !plan.ok) return plan;
      const rules = Object.entries(p).filter(([k]) => k.startsWith(RULES));
      let ruleValues: Record<string, unknown> = {};
      if (rules.length) {
        if (!settings) return { ok: false, error: rcError(409, "rc_unavailable", "no Settings in this window") };
        const r = await settings.changeRules(Object.fromEntries(rules.map(([k, v]) => [k.slice(RULES.length), v])));
        if (!r.ok) return { ok: false, error: rulesError(r) };
        const all = byPath(r.value);
        ruleValues = Object.fromEntries(rules.map(([k]) => [k, all[k]]));
      }
      const saved: { companionSide?: CompanionSide; sideWidth?: number; railWidth?: number } = {};
      if (p["companion.side"] !== undefined) {
        saved.companionSide = p["companion.side"] as CompanionSide;
        s.setSide(saved.companionSide);
      }
      if (p["companion.width"] !== undefined) {
        saved.sideWidth = clampWidth(p["companion.width"] as number);
        s.setWidth(saved.sideWidth);
      }
      if (p["companion.form"] !== undefined) s.setForm(p["companion.form"] as Form);
      const failed = plan && (await plan.value((width) => (saved.railWidth = width)));
      if (failed) return { ok: false, error: failed };
      if (p["workspace.focus"] !== undefined && workspace) {
        workspace.getState().focusPane(p["workspace.focus"] as string | null);
      }
      if (p["workspace.zoom"] !== undefined && workspace) {
        workspace.getState().setZoom(p["workspace.zoom"] as string | null);
      }
      if (p["workspace.tabRail.placement"] !== undefined && workspace) {
        workspace.getState().setTabRailPlacement(p["workspace.tabRail.placement"] as TabRailPlacement);
      }
      if (p["workspace.tabRail.collapsed"] !== undefined && workspace) {
        workspace.getState().setTabRailCollapsed(Boolean(p["workspace.tabRail.collapsed"]));
      }
      if (Object.keys(saved).length && profile) {
        const r = await api.updateProfile(profile, saved);
        if (!r.ok) return { ok: false, error: rcError(409, "rc_unavailable", `saving the profile failed: ${r.error}`) };
      }
      return { ok: true, value: { ...read(store, Object.keys(p), workspace), ...(app && own.length ? await readApp(app, own) : {}), ...ruleValues } };
    }
    case "restore_workspace": {
      if (!workspace) return { ok: false, error: rcError(409, "rc_unavailable", "no workspace store in this window") };
      if (ownerChangedSince(workspace, call.snapshot)) {
        const text = "You changed the canvas after that, so it was left as it is";
        toast?.(text);
        return { ok: false, error: rcError(409, "rc_conflict", text) };
      }
      workspace.getState().restore(call.snapshot);
      const run = canvasRuns.get(workspace);
      if (run) run.revision = workspace.getState().revision;
      return {
        ok: true,
        value: read(
          store,
          ["workspace.layout", "workspace.focus", "workspace.zoom", "workspace.tabRail.placement", "workspace.tabRail.collapsed"],
          workspace,
        ),
      };
    }
    case "window":
      return { ok: true, value: windowSummary(store, workspace, settings) };
    case "point": {
      const hidden = targetHidden(call.at);
      return hidden ? { ok: false, error: hidden } : { ok: true, value: {} };
    }
    case "wait_pane": {
      if (!workspace || !paneOpen(workspace.getState(), call.paneId)) return { ok: false, error: rcError(400, "rc_invalid", `stale or unknown paneId ${call.paneId}`) };
      const state = await waitForPaneReady(workspace, call.paneId, call.timeoutMs, RC_WAIT_MAX_MS);
      if (!paneOpen(workspace.getState(), call.paneId)) return { ok: false, error: rcError(409, "rc_not_ready", `pane ${call.paneId} was closed`) };
      const detail = workspace.getState().readiness[call.paneId]?.detail;
      return { ok: true, value: { paneId: call.paneId, state, ...(detail ? { detail } : {}) } };
    }
    case "screenshot_measure":
      return measureScreenshotTarget(call.target, call.waitReady, call.timeoutMs, store, workspace);
    case "act": {
      const done = app && (await actApp(app, call.name, call.args));
      if (done) return done;
      if (settings && call.name === SETTINGS_OPEN.name) {
        if (settings.open(String(call.args.section)) === false) return { ok: false, error: rcError(409, "rc_unavailable", "the owner is logging in a runtime or switching its bots", "wait until that is done") };
        return { ok: true, value: {} };
      }
      if (settings && call.name === SETTINGS_CLOSE.name) {
        if (settings.close()) return { ok: true, value: {} };
        return { ok: false, error: rcError(409, "rc_unavailable", "Settings has unsaved edits", "the owner saves or discards them first") };
      }
      if (call.name === "ui.toast") {
        const text = typeof call.args.text === "string" ? call.args.text : "";
        toast?.(text);
        return { ok: true, value: {} };
      }
      if (call.name === "ui.highlight") {
        const at = String(call.args.at);
        const hidden = targetHidden(at);
        if (hidden) return { ok: false, error: hidden };
        const seconds = typeof call.args.seconds === "number" ? call.args.seconds : HIGHLIGHT_S.default;
        s.pointAt({ at, caption: typeof call.args.caption === "string" ? call.args.caption : null, seconds });
        return { ok: true, value: { at, seconds } };
      }
      if (chats && call.name === "chat.open") return openChat(chats.api, store, call.args.chat as number, call.args.message as number | undefined);
      if (chats && call.name === "chat.draft") return draftMessage(chats.api, store, chats.drafts, profile ?? "none", call.args.text as string);
      if (!workspace) {
        return { ok: false, error: rcError(404, "rc_unknown", `no action ${call.name} in this window`) };
      }
      if (call.name === "workspace.pane.inspect") {
        const paneId = String(call.args.paneId ?? "");
        const wsState = workspace.getState();
        const inst = wsState.panes[paneId];
        if (!inst) {
          return { ok: false, error: rcError(400, "rc_invalid", `stale or unknown paneId ${paneId}`) };
        }
        const reg = wsState.registry.get(inst.widgetId);
        const requestedCapabilities = reg?.manifest.requestedCapabilities ?? [];
        const authorizedCapabilities =
          reg?.manifest.source === "store" ? authorizeTier2Capabilities(reg.manifest) : requestedCapabilities;
        const sandbox = !reg || reg.manifest.source === "store" ? await inspectSandbox(api, inst) : null;
        const bindings =
          inst.widgetId === "axe.browser" && typeof inst.bindings.url === "string"
            ? { ...inst.bindings, url: redactBrowserUrl(inst.bindings.url) }
            : inst.bindings;
        return {
          ok: true,
          value: {
            paneId: inst.paneId,
            widgetId: inst.widgetId,
            version: inst.version,
            source: reg?.manifest.source ?? "store",
            trustTier: reg?.trustTier ?? 2,
            configRev: inst.configRev,
            config: inst.config,
            bindings,
            ...(inst.manifestRef ? { manifestRef: inst.manifestRef } : {}),
            requestedCapabilities,
            authorizedCapabilities,
            readiness: wsState.readiness[paneId]?.state ?? "ready",
            ...(wsState.readiness[paneId]?.detail ? { readinessDetail: wsState.readiness[paneId].detail } : {}),
            ...(wsState.titles[paneId] ? { title: wsState.titles[paneId].title, badge: wsState.titles[paneId].badge } : {}),
            ...(inst.uiState ? { uiState: inst.uiState } : {}),
            ...(sandbox ?? {}),
          },
        };
      }
      if (call.name === "workspace.pane.window") {
        const pane = workspace.getState().panes[String(call.args.paneId)];
        const manifest = pane && workspace.getState().registry.get(pane.widgetId)?.manifest;
        if (!pane || !manifest) return { ok: false, error: rcError(400, "rc_invalid", `stale or unknown paneId ${String(call.args.paneId)}`) };
        if (!chats?.api.syncWidgetWindow || !supportsWindow(manifest)) return { ok: false, error: rcError(409, "rc_unavailable", "this pane has no window of its own") };
        chats.api.syncWidgetWindow(profile ?? "none", pane.paneId, { pane, manifest, theme: document.documentElement.dataset.theme === "light" ? "light" : "dark" }, true);
        return { ok: true, value: { paneId: pane.paneId } };
      }
      if (call.name === "workspace.undo" || call.name === "workspace.redo") {
        const undo = call.name === "workspace.undo";
        const before = canvasBefore(workspace);
        if (!workspace.getState()[undo ? "undo" : "redo"]()) return { ok: false, error: rcError(409, "rc_unavailable", `there is no canvas change to ${undo ? "undo" : "redo"}`) };
        return { ...canvasChanged(workspace, before), value: { undo: workspace.getState().history.undo.length, redo: workspace.getState().history.redo.length } };
      }
      if (chats && call.name === "workspace.layouts.save") return saveLayout(chats.api, workspace, String(call.args.name));
      if (chats && call.name === "workspace.layouts.open") {
        const before = canvasBefore(workspace);
        const r = await openLayout(chats.api, workspace, String(call.args.name));
        return r.ok ? { ...canvasChanged(workspace, before), value: r.value } : r;
      }
      if (call.name === "workspace.batch") {
        const ops = Array.isArray(call.args.ops) ? (call.args.ops as Record<string, unknown>[]) : [];
        const atomic = call.args.atomic !== false;
        const before = canvasBefore(workspace);
        const createdIds: string[] = [];
        const results: Record<string, unknown>[] = [];
        const touched = new Set<string>();
        const { history } = workspace.getState();
        for (let i = 0; i < ops.length; i++) {
          const item = ops[i];
          const opName = String(item.op ?? "");
          const r = await runWorkspaceOp(opName, item, workspace, api, createdIds);
          if (!r.ok) {
            if (atomic) {
              workspace.getState().restore(before.canvas);
              workspace.setState({ history });
            }
            return { ok: false, error: rcError(r.error.status, r.error.code, `batch op[${i}] (${opName}): ${r.error.message}`, r.error.hint) };
          }
          createdIds.push(r.createdPaneId ?? "");
          results.push(r.value);
          for (const pid of r.touchedPaneIds) touched.add(pid);
        }
        // One batch, one step for Undo.
        workspace.getState().asOneStep(history.undo.length);
        return {
          ...canvasChanged(workspace, before),
          value: { count: results.length, results, paneIds: createdIds.filter(Boolean) },
          touchedPaneIds: [...touched],
        };
      }
      if (call.name.startsWith("workspace.pane.") || call.name.startsWith("workspace.tab.")) {
        const op = call.name.slice("workspace.".length);
        const before = canvasBefore(workspace);
        const r = await runWorkspaceOp(op, call.args, workspace, api);
        if (!r.ok) return r;
        return {
          ...canvasChanged(workspace, before),
          value: r.value,
          touchedPaneIds: r.touchedPaneIds,
        };
      }
      return { ok: false, error: rcError(404, "rc_unknown", `no action ${call.name} in this window`) };
    }
  }
}

/** Answers Main's remote-control calls and reports companion + workspace state changes
 * (from `axe rc set` or local UI interactions) while the shell is mounted. */
export function useRcUi(api: AxeApi, store: HudStore, profile: string | undefined, workspace?: WorkspaceStoreApi, dialog?: Pick<RcSettingsUi, "open" | "close" | "current">, drafts?: DraftStoreApi) {
  const toast = useToast();
  const recorder = useRecorder();
  useEffect(() => {
    const settings = dialog && { ...dialog, loadRules: () => loadRules(api), changeRules: (patch: RulePatch) => changeRules(api, patch) };
    const own = rcApi(api);
    const offCall = api.onRcCall((id, call) => {
      void applyRc(call, store, own, profile, (t) => toast.info(t), workspace, settings, drafts && { api: own, drafts, recorder })
        .catch((e: unknown) => ({ ok: false as const, error: rcError(400, "rc_error", e instanceof Error ? e.message : "failed") }))
        .then((reply) => api.rcReply(id, reply));
    });
    const offRules = onRulesChanged(api, (data) => api.rcState(byPath(data)));
    const offStore = store.subscribe((s, prev) => {
      const patch: Record<string, unknown> = {};
      if (s.form !== prev.form) patch["companion.form"] = s.form;
      if (s.side !== prev.side) patch["companion.side"] = s.side;
      if (s.width !== prev.width) patch["companion.width"] = s.width;
      Object.assign(patch, appChanges(s, prev, hubCachedInboxCount(api)));
      if (Object.keys(patch).length) api.rcState(patch);
    });
    const offWorkspace = workspace?.subscribe((cur, prev) => {
      const patch: Record<string, unknown> = {};
      if (
        cur.tabs !== prev.tabs ||
        cur.activeTabId !== prev.activeTabId ||
        cur.tabRail !== prev.tabRail ||
        cur.root !== prev.root ||
        cur.panes !== prev.panes ||
        cur.readiness !== prev.readiness ||
        cur.focusedPaneId !== prev.focusedPaneId ||
        cur.zoomedPaneId !== prev.zoomedPaneId
      ) {
        patch["workspace.layout"] = summarizeWorkspaceLayout(workspace);
      }
      if (cur.focusedPaneId !== prev.focusedPaneId) patch["workspace.focus"] = cur.focusedPaneId;
      if (cur.zoomedPaneId !== prev.zoomedPaneId) patch["workspace.zoom"] = cur.zoomedPaneId;
      if (cur.tabRail.placement !== prev.tabRail.placement) patch["workspace.tabRail.placement"] = cur.tabRail.placement;
      if (cur.tabRail.collapsed !== prev.tabRail.collapsed) patch["workspace.tabRail.collapsed"] = cur.tabRail.collapsed;
      if (Object.keys(patch).length) api.rcState(patch);
    });
    return () => {
      offCall();
      offRules();
      offStore();
      offWorkspace?.();
    };
  }, [api, store, profile, toast, workspace, dialog, drafts, recorder]);
}
