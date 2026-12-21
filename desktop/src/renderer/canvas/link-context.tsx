/**
 * React context for the central app-level link dispatcher (`link-router.ts`).
 * Every chat markdown link, ref chip, and canvas pane calls `useLinkDispatch()`.
 */
import { createContext, useCallback, useContext, useMemo, type ReactNode } from "react";
import { useAxe } from "../api";
import { useHudStore } from "../hud-store";
import {
  dispatchAppLink,
  openControlPlane as dispatchControlPlane,
  openOverview as dispatchOverview,
  type AppLinkOptions,
  type BrowserLinkResolver,
  type DispatchOutcome,
  type OpenControlPlaneOptions,
  type OpenOverviewOptions,
  type OverviewComponentId,
} from "../link-router";
import { useConnection } from "../use-connection";
import { useWorkspaceStore } from "../workspace-store";

export type LinkDispatcher = {
  openLink(target: string, opts?: AppLinkOptions): Promise<DispatchOutcome>;
  openControlPlane(opts?: OpenControlPlaneOptions): Promise<DispatchOutcome>;
  /** Focuses or opens a bundled overview pane (`axe.tasks`, `axe.cost`, `axe.runs`, `axe.attention`, `axe.services`, `axe.fleet`, `axe.goals`). */
  openOverview(componentId: OverviewComponentId, opts?: OpenOverviewOptions): DispatchOutcome;
  originPaneId: string | null;
};

const LinkDispatchContext = createContext<LinkDispatcher | null>(null);

export function LinkDispatchProvider({
  originPaneId = null,
  browserResolver,
  defaultPreview = false,
  children,
}: {
  originPaneId?: string | null;
  browserResolver?: BrowserLinkResolver;
  /** When true (e.g. inside PreviewModal), links without explicit pane/tab/external intent replace the active preview. */
  defaultPreview?: boolean;
  children: ReactNode;
}) {
  const api = useAxe();
  const hud = useHudStore();
  const workspace = useWorkspaceStore();
  const conn = useConnection();

  const openLink = useCallback(
    (target: string, opts: AppLinkOptions = {}) => {
      const shouldPreview =
        opts.preview !== undefined
          ? opts.preview
          : defaultPreview && !opts.newTab && !opts.splitPlacement && !opts.explicitExternal && !opts.download;
      return dispatchAppLink(
        target,
        { api, workspace, hud, serverHost: conn.host, serverUrl: conn.serverUrl, browserResolver },
        { originPaneId: opts.originPaneId ?? originPaneId, ...opts, ...(shouldPreview ? { preview: true } : {}) },
      );
    },
    [api, workspace, hud, conn.host, conn.serverUrl, browserResolver, originPaneId, defaultPreview],
  );

  const openControlPlane = useCallback(
    (opts: OpenControlPlaneOptions = {}) =>
      dispatchControlPlane(
        { api, workspace, hud, serverHost: conn.host, serverUrl: conn.serverUrl, browserResolver },
        { originPaneId: opts.originPaneId ?? originPaneId, ...opts },
      ),
    [api, workspace, hud, conn.host, conn.serverUrl, browserResolver, originPaneId],
  );

  const openOverview = useCallback(
    (componentId: OverviewComponentId, opts: OpenOverviewOptions = {}) =>
      dispatchOverview({ workspace, hud }, componentId, { originPaneId: opts.originPaneId ?? originPaneId, ...opts }),
    [workspace, hud, originPaneId],
  );

  const value = useMemo<LinkDispatcher>(
    () => ({ openLink, openControlPlane, openOverview, originPaneId }),
    [openLink, openControlPlane, openOverview, originPaneId],
  );
  return <LinkDispatchContext.Provider value={value}>{children}</LinkDispatchContext.Provider>;
}

/** Returns the active app-level link dispatcher, or null when mounted outside Providers. */
export function useLinkDispatch(): LinkDispatcher | null {
  return useContext(LinkDispatchContext);
}
