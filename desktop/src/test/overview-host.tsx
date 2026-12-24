/**
 * Mounts a bundled overview preset in a real workspace store with a fake
 * canvas host whose hub answers each subscription from `respond`, for the
 * preset unit tests (jsdom).
 */
import { act, render } from "@testing-library/react";
import type { ComponentType } from "react";
import { vi } from "vitest";
import type { ViewSnapshotFor, ViewSpec } from "@axe-os/data-hub";
import type { CanvasBoxHost, PaneBadge, PaneInstance } from "../shared/canvas/contract";
import { AxeContext } from "../renderer/api";
import { HudContext, createHud } from "../renderer/hud-store";
import { WorkspaceContext, createWorkspaceStore, useWorkspace } from "../renderer/workspace-store";
import { ToastProvider } from "@axe-os/ui";
import { LinkDispatchProvider } from "../renderer/canvas/link-context";
import { MockApi } from "./mock-api";

if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

export function mountOverview(
  widgetId: string,
  Preset: ComponentType<{ pane: PaneInstance; host: CanvasBoxHost }>,
  respond: (spec: ViewSpec) => unknown,
  config: Record<string, unknown> = {},
) {
  const api = new MockApi();
  const hud = createHud({ form: "side", chatId: 1 });
  const store = createWorkspaceStore();
  const opened = store.getState().openAutoSplitPane({ widgetId, bindings: {}, config });
  if (!opened.ok) throw new Error(opened.error.message);
  const paneId = opened.value.pane.paneId;
  const specs: ViewSpec[] = [];
  const live = new Set<() => void>();
  const setTitle = vi.fn<(title: string, badge?: PaneBadge) => void>();
  const touch = vi.fn();

  const host = {
    paneId,
    windowId: "win-1",
    theme: "dark" as const,
    reducedMotion: false,
    focused: true,
    visible: true,
    hub: {
      subscribe: <S extends ViewSpec>(spec: S, cb: (snap: ViewSnapshotFor<S>) => void) => {
        specs.push(spec);
        const answer = () => {
          const snap = respond(spec);
          if (snap) cb(snap as ViewSnapshotFor<S>);
        };
        live.add(answer);
        answer();
        return () => void live.delete(answer);
      },
      touch,
    },
    getConfig: () => ({ configRev: 1, config: {}, bindings: {} }),
    onConfigChange: () => () => {},
    configurePane: (patch: Parameters<NonNullable<CanvasBoxHost["configurePane"]>>[0]) => store.getState().configurePane(paneId, patch),
    getState: () => store.getState().panes[paneId]?.uiState,
    setState: (next: Record<string, unknown>) => store.getState().setPaneUiState(paneId, next),
    openResource: () => {},
    setTitle,
    setReadiness: vi.fn(),
    onVisibilityChange: () => () => {},
    onResize: () => () => {},
  } as unknown as CanvasBoxHost;

  function Live() {
    const pane = useWorkspace((s) => s.tabs.flatMap((t) => Object.values(t.panes)).find((p) => p.paneId === paneId));
    return pane ? <Preset pane={pane} host={host} /> : null;
  }

  const utils = render(
    <AxeContext.Provider value={api}>
      <HudContext.Provider value={hud}>
        <WorkspaceContext.Provider value={store}>
          <ToastProvider>
            <LinkDispatchProvider originPaneId={paneId}>
              <Live />
            </LinkDispatchProvider>
          </ToastProvider>
        </WorkspaceContext.Provider>
      </HudContext.Provider>
    </AxeContext.Provider>,
  );
  /** Answers every open subscription again, after what `respond` reads changed. */
  const refresh = () => act(() => [...live].forEach((answer) => answer()));
  return { ...utils, api, hud, store, paneId, specs, setTitle, touch, refresh };
}
