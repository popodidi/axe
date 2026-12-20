/**
 * Host implementation of `CanvasBoxHost` (axe-desktop-canvas-v1.md §4.1) for
 * every mounted canvas pane.
 *
 * - Routes all data through `HubClient` (shared `@axe-os/data-hub` with
 *   dedupe, pause on `!visible`, and immediate unsubscribe on close/unmount).
 * - Delivers live config/bindings updates via `onConfigChange` without remount.
 * - Bounds persisted UI state (`getState`/`setState`) to <= 16 KiB JSON.
 * - Routes `openResource` through central `dispatchAppLink` anchored at `paneId`.
 */
import { useEffect, useLayoutEffect, useMemo, useRef } from "react";
import type { HubAction, HubActionResult, TouchScope, ViewSnapshotFor, ViewSpec } from "@axe-os/data-hub";
import type {
  CanvasBoxHost,
  PaneBadge,
  PaneConfigSnapshot,
  PaneInstance,
  ReadinessState,
  ResourceOpenRef,
} from "../../shared/canvas/contract";
import { useAxe } from "../api";
import { hubClientFor } from "../hub-client";
import { useWorkspaceStore } from "../workspace-store";
import { useLinkDispatch } from "./link-context";

function resourceRefToLink(ref: ResourceOpenRef): string | null {
  switch (ref.kind) {
    case "doc":
      return typeof ref.resource.path === "string" ? `doc:${ref.resource.path}` : null;
    case "task":
      return typeof ref.resource.taskId === "number" ? `task:${ref.resource.taskId}` : null;
    case "blob":
      return typeof ref.resource.sha256 === "string" ? `blob:${ref.resource.sha256}` : null;
    case "chat":
      return typeof ref.resource.chatId === "number" ? `chat:${ref.resource.chatId}` : null;
    case "browser":
      return typeof ref.resource.url === "string" ? ref.resource.url : null;
  }
}

export function useCanvasBoxHost({
  pane,
  theme,
  reducedMotion,
  focused,
  visible,
  containerRef,
}: {
  pane: PaneInstance;
  theme: "dark" | "light";
  reducedMotion: boolean;
  focused: boolean;
  visible: boolean;
  containerRef: React.RefObject<HTMLDivElement | null>;
}): CanvasBoxHost {
  const api = useAxe();
  const workspace = useWorkspaceStore();
  const links = useLinkDispatch();
  const paneId = pane.paneId;

  const stateRef = useRef({
    theme,
    reducedMotion,
    focused,
    visible,
    config: pane.config,
    bindings: pane.bindings,
    configRev: pane.configRev,
  });

  const configListenersRef = useRef(new Set<(next: PaneConfigSnapshot) => void>());
  const visibilityListenersRef = useRef(new Set<(v: boolean) => void>());
  const focusListenersRef = useRef(new Set<(f: boolean) => void>());
  const resizeListenersRef = useRef(new Set<(rect: { width: number; height: number }) => void>());
  const hubSubsRef = useRef(new Set<{ spec: ViewSpec; listener: () => void; unsub: () => void }>());

  // Sync reactive host state and notify listeners synchronously before paint so
  // native child WebContentsViews detach immediately when switching away from a tab.
  useLayoutEffect(() => {
    const prev = stateRef.current;
    const configChanged = prev.configRev !== pane.configRev || prev.config !== pane.config || prev.bindings !== pane.bindings;
    const visChanged = prev.visible !== visible;
    const focusChanged = prev.focused !== focused;

    stateRef.current = {
      theme,
      reducedMotion,
      focused,
      visible,
      config: pane.config,
      bindings: pane.bindings,
      configRev: pane.configRev,
    };

    if (configChanged) {
      const snap: PaneConfigSnapshot = { configRev: pane.configRev, config: pane.config, bindings: pane.bindings };
      for (const cb of configListenersRef.current) cb(snap);
    }
    if (visChanged) {
      const client = hubClientFor(api);
      for (const sub of hubSubsRef.current) {
        client.setListenerPaused(sub.spec, sub.listener, !visible);
      }
      for (const cb of visibilityListenersRef.current) cb(visible);
    }
    if (focusChanged) {
      for (const cb of focusListenersRef.current) cb(focused);
    }
  }, [api, theme, reducedMotion, focused, visible, pane.config, pane.bindings, pane.configRev]);

  // Observe container resize for host.onResize.
  useEffect(() => {
    const el = containerRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect;
      if (!rect) return;
      for (const cb of resizeListenersRef.current) {
        cb({ width: Math.round(rect.width), height: Math.round(rect.height) });
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [containerRef]);

  // Clean up all hub subscriptions and listeners immediately when pane unmounts.
  useEffect(() => {
    const subs = hubSubsRef.current;
    const cfgListeners = configListenersRef.current;
    const visListeners = visibilityListenersRef.current;
    const focListeners = focusListenersRef.current;
    const resListeners = resizeListenersRef.current;
    return () => {
      for (const s of subs) s.unsub();
      subs.clear();
      cfgListeners.clear();
      visListeners.clear();
      focListeners.clear();
      resListeners.clear();
    };
  }, [paneId]);

  return useMemo<CanvasBoxHost>(() => {
    const client = hubClientFor(api);
    const entry = workspace.getState().registry.get(pane.componentId);
    const trustTier = entry?.trustTier ?? 2;

    return {
      get paneId() {
        return paneId;
      },
      windowId: "main",
      get theme() {
        return stateRef.current.theme;
      },
      get reducedMotion() {
        return stateRef.current.reducedMotion;
      },
      get focused() {
        return stateRef.current.focused;
      },
      get visible() {
        return stateRef.current.visible;
      },
      hub: {
        subscribe<S extends ViewSpec>(spec: S, onSnapshot: (snap: ViewSnapshotFor<S>, rev: number) => void) {
          const listener = () => {
            onSnapshot(client.getSnapshot(spec), client.getRev(spec));
          };
          const unsub = client.subscribe(spec, listener);
          const rec = { spec, listener, unsub };
          hubSubsRef.current.add(rec);
          if (!stateRef.current.visible) {
            client.setListenerPaused(spec, listener, true);
          }
          // Deliver initial cached snapshot synchronously.
          onSnapshot(client.getSnapshot(spec), client.getRev(spec));
          return () => {
            if (!hubSubsRef.current.delete(rec)) return;
            unsub();
          };
        },
        touch(scope: TouchScope, opts?: { force?: boolean }) {
          api.hubTouch(scope, opts);
        },
        ...(trustTier === 1
          ? {
              action<A extends HubAction>(a: A): Promise<HubActionResult<A>> {
                return api.hubAction(a);
              },
            }
          : {}),
      },
      setReadiness(state: ReadinessState, detail?: string) {
        workspace.getState().setPaneReadiness(paneId, state, detail);
      },
      setTitle(title: string, badge?: PaneBadge) {
        workspace.getState().setPaneTitle(paneId, title, badge);
      },
      onResize(cb) {
        resizeListenersRef.current.add(cb);
        return () => void resizeListenersRef.current.delete(cb);
      },
      onVisibilityChange(cb) {
        visibilityListenersRef.current.add(cb);
        return () => void visibilityListenersRef.current.delete(cb);
      },
      openResource(ref: ResourceOpenRef) {
        const target = resourceRefToLink(ref);
        if (target && links) {
          void links.openLink(target, { originPaneId: paneId });
        }
      },
      getConfig<C = Record<string, unknown>>() {
        return {
          configRev: stateRef.current.configRev,
          config: stateRef.current.config as C,
          bindings: stateRef.current.bindings,
        };
      },
      onConfigChange<C = Record<string, unknown>>(cb: (next: PaneConfigSnapshot<C>) => void) {
        const fn = cb as (next: PaneConfigSnapshot) => void;
        configListenersRef.current.add(fn);
        return () => void configListenersRef.current.delete(fn);
      },
      configurePane(patch) {
        workspace.getState().configurePane(paneId, patch);
      },
      getState<T>() {
        return workspace.getState().panes[paneId]?.uiState as T | undefined;
      },
      setState<T>(next: T) {
        if (next && typeof next === "object" && !Array.isArray(next)) {
          workspace.getState().setPaneUiState(paneId, next as Record<string, unknown>);
        }
      },
      setKeyboardCapture() {
        // Reserved for deferred Terminal follow-up (§7); host always retains ⌘., ⌘K, ⌘W.
      },
      onFocusChange(cb) {
        focusListenersRef.current.add(cb);
        return () => void focusListenersRef.current.delete(cb);
      },
    };
  }, [api, workspace, links, paneId, pane.componentId]);
}
