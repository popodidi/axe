import { useEffect, useRef } from "react";
import type { Root } from "react-dom/client";
import { storeManifestDocPath } from "../../shared/canvas/contract";
import { hubClientFor } from "../hub-client";
import type { AxeApi } from "../../shared/ipc";
import { supportsWindow, type WindowWidget } from "../../shared/widget-window";
import { AxeContext, useAxe } from "../api";
import { createWorkspaceStore, useWorkspaceStore, WorkspaceContext, type WorkspaceState } from "../workspace-store";
import { useCanvasBoxHost } from "./box-host";
import { LinkDispatchContext, useLinkDispatch, type LinkDispatcher } from "./link-context";
import { useItemMenus, useOpenLinkMenu } from "../link-menu";
import { PaneContent } from "./pane-renderer";
import styles from "./canvas-workspace.module.css";

function source(state: WorkspaceState, paneId: string) {
  return state.tabs.find((t) => Object.hasOwn(t.panes, paneId))?.panes[paneId];
}

// The canvas is the sole writer of persisted config. Restore only after it
// has hydrated and pruned invalid panes, including those in inactive tabs.
export function useWidgetWindows(profile: string | null, theme: WindowWidget["theme"]) {
  const api = useAxe();
  const store = useWorkspaceStore();
  const links = useLinkDispatch();
  useEffect(() => {
    if (!profile || !api.widgetWindows) return;
    let live = true;
    const pending = new Map<string, () => void>();
    const sync = (state: WorkspaceState, paneId: string) => {
      const pane = source(state, paneId);
      const manifest = pane && state.registry.get(pane.widgetId)?.manifest;
      const widget = pane && manifest && supportsWindow(manifest) && !state.removedWidgets[pane.widgetId] ? { pane, manifest, theme } : null;
      // A cached manifest can outlive a store deletion while Desktop was
      // closed. Share the canvas listing before restoring its native view.
      const path = widget?.manifest.source === "store" && storeManifestDocPath(widget.pane.manifestRef);
      if (path) {
        const client = hubClientFor(api);
        const spec = { kind: "docs.list" as const, prefix: path };
        const snap = client.getSnapshot(spec);
        if (snap.status !== "ready") {
          if (!pending.has(paneId)) pending.set(paneId, client.subscribe(spec, () => sync(store.getState(), paneId)));
          return;
        }
        if (!snap.docs.some((d) => d.path === path)) {
          state.setStoreWidgetRemoved(widget.manifest.id, true);
          api.syncWidgetWindow?.(profile, paneId, null, false);
          pending.get(paneId)?.();
          pending.delete(paneId);
          return;
        }
      }
      pending.get(paneId)?.();
      pending.delete(paneId);
      api.syncWidgetWindow?.(profile, paneId, widget, false);
    };
    const off = api.onWidgetRequest?.((event) => {
      if (event.profile !== profile) return;
      const { paneId, request } = event;
      const state = store.getState();
      const pane = source(state, paneId);
      if (!pane) return;
      if (request.type === "link") void links?.openLink(request.target, request.options);
      if (request.type === "configure") state.configurePane(paneId, request.patch);
      if (request.type === "removed") state.setStoreWidgetRemoved(pane.widgetId, true);
    });
    const refresh = (prev?: WorkspaceState) => {
      void api.widgetWindows?.(profile).then((ids) => {
        if (!live) return;
        const state = store.getState();
        for (const id of ids) {
          if (!prev || prev.removedWidgets !== state.removedWidgets || source(prev, id) !== source(state, id)) sync(state, id);
        }
      });
    };
    refresh();
    const unsubscribe = store.subscribe((next, prev) => {
      const changed = next.tabs.length !== prev.tabs.length || next.tabs.some((tab, i) => tab.panes !== prev.tabs[i].panes);
      if (changed || next.removedWidgets !== prev.removedWidgets) refresh(prev);
    });
    return () => {
      live = false;
      unsubscribe();
      off?.();
      for (const stop of pending.values()) stop();
    };
  }, [api, links, profile, store, theme]);
}

function WidgetContent({ pane, manifest, theme }: WindowWidget) {
  const containerRef = useRef<HTMLDivElement>(null);
  useItemMenus(useOpenLinkMenu(useLinkDispatch()?.openLink));
  const host = useCanvasBoxHost({
    pane, theme, containerRef, visible: true, focused: true,
    reducedMotion: matchMedia("(prefers-reduced-motion: reduce)").matches,
  });
  // The overviews leave their top space to the pane header, which is not
  // here. Pulse and store widgets bring their own.
  const paddingTop = manifest.source === "store" || manifest.id === "axe.pulse" ? undefined : "var(--space-snug)";
  return (
    <div ref={containerRef} className={styles.bodyInner} style={{ height: "100vh", paddingTop, background: "var(--canvas-pane-bg-focused)" }}>
      <PaneContent pane={pane} host={host} />
    </div>
  );
}

export function renderWidgetWindow(root: Root, api: AxeApi) {
  const workspace = createWorkspaceStore();
  const links: LinkDispatcher = {
    originPaneId: null,
    async openLink(target, options) {
      api.widgetRequest?.({ type: "link", target, options });
      return { ok: true, action: "portal", ref: target };
    },
    async openControlPlane() { return { ok: false, reason: "invalid_target" }; },
    openOverview() { return { ok: false, reason: "invalid_target" }; },
  };
  workspace.subscribe((state) => {
    if (Object.keys(state.removedWidgets).length) api.widgetRequest?.({ type: "removed" });
  });
  api.onWindowWidget?.((widget) => {
    const { manifest, pane, theme } = widget;
    if (theme === "light") document.documentElement.dataset.theme = theme;
    else delete document.documentElement.dataset.theme;
    document.title = manifest.title;
    const state = workspace.getState();
    if (manifest.source === "store") state.registry.registerStore(manifest);
    const panes = { [pane.paneId]: pane };
    workspace.setState({ panes, tabs: [{ ...state.tabs[0], panes }] });
    root.render(
      <AxeContext.Provider value={api}>
        <WorkspaceContext.Provider value={workspace}>
          <LinkDispatchContext.Provider value={links}>
            <WidgetContent {...widget} />
          </LinkDispatchContext.Provider>
        </WorkspaceContext.Provider>
      </AxeContext.Provider>,
    );
  });
}
