/**
 * React context for the central app-level link dispatcher (`link-router.ts`).
 * Every chat markdown link, ref chip, and canvas pane calls `useLinkDispatch()`
 * with `linkOptions(event)`; inside a pane, opened panes split beside it.
 */
import { createContext, useCallback, useContext, useMemo, type ReactNode } from "react";
import { useToast } from "@axe-os/ui";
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
  type OverviewWidgetId,
} from "../link-router";
import { useConnection } from "../use-connection";
import { useWorkspaceStore } from "../workspace-store";

export type LinkDispatcher = {
  openLink(target: string, opts?: AppLinkOptions): Promise<DispatchOutcome>;
  openControlPlane(opts?: OpenControlPlaneOptions): Promise<DispatchOutcome>;
  /** Focuses or opens a bundled overview pane (`axe.tasks`, `axe.cost`, `axe.runs`, `axe.attention`, `axe.services`, `axe.fleet`, `axe.goals`, `axe.pulse`). */
  openOverview(widgetId: OverviewWidgetId, opts?: OpenOverviewOptions): DispatchOutcome;
  originPaneId: string | null;
};

export const LinkDispatchContext = createContext<LinkDispatcher | null>(null);

export function LinkDispatchProvider({
  originPaneId = null,
  browserResolver,
  children,
}: {
  originPaneId?: string | null;
  browserResolver?: BrowserLinkResolver;
  children: ReactNode;
}) {
  const api = useAxe();
  const hud = useHudStore();
  const workspace = useWorkspaceStore();
  const conn = useConnection();
  const toast = useToast();

  const openLink = useCallback(
    async (target: string, opts: AppLinkOptions = {}) => {
      const res = await dispatchAppLink(
        target,
        { api, workspace, hud, serverHost: conn.host, serverUrl: conn.serverUrl, browserResolver },
        { originPaneId, ...opts },
      );
      if (!res.ok && res.reason === "external_refused") toast.error("Could not open in your browser", res.message);
      return res;
    },
    [api, workspace, hud, conn.host, conn.serverUrl, browserResolver, originPaneId, toast],
  );

  const openControlPlane = useCallback(
    (opts: OpenControlPlaneOptions = {}) =>
      dispatchControlPlane(
        { api, workspace, hud, serverHost: conn.host, serverUrl: conn.serverUrl, browserResolver },
        { originPaneId, ...opts },
      ),
    [api, workspace, hud, conn.host, conn.serverUrl, browserResolver, originPaneId],
  );

  const openOverview = useCallback(
    (widgetId: OverviewWidgetId, opts: OpenOverviewOptions = {}) =>
      dispatchOverview({ workspace, hud }, widgetId, { originPaneId, ...opts }),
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
