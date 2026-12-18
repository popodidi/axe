/**
 * React context for the central app-level link dispatcher (`link-router.ts`).
 * Every chat markdown link, ref chip, and canvas pane calls `useLinkDispatch()`.
 */
import { createContext, useCallback, useContext, useMemo, type ReactNode } from "react";
import { useAxe } from "../api";
import { useHudStore } from "../hud-store";
import {
  dispatchAppLink,
  type AppLinkOptions,
  type BrowserLinkResolver,
  type DispatchOutcome,
} from "../link-router";
import { useConnection } from "../use-connection";
import { useWorkspaceStore } from "../workspace-store";

export type LinkDispatcher = {
  openLink(target: string, opts?: AppLinkOptions): Promise<DispatchOutcome>;
  originPaneId: string | null;
};

const LinkDispatchContext = createContext<LinkDispatcher | null>(null);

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

  const openLink = useCallback(
    (target: string, opts: AppLinkOptions = {}) =>
      dispatchAppLink(
        target,
        { api, workspace, hud, serverHost: conn.host, browserResolver },
        { originPaneId: opts.originPaneId ?? originPaneId, ...opts },
      ),
    [api, workspace, hud, conn.host, browserResolver, originPaneId],
  );

  const value = useMemo<LinkDispatcher>(() => ({ openLink, originPaneId }), [openLink, originPaneId]);
  return <LinkDispatchContext.Provider value={value}>{children}</LinkDispatchContext.Provider>;
}

/** Returns the active app-level link dispatcher, or null when mounted outside Providers. */
export function useLinkDispatch(): LinkDispatcher | null {
  return useContext(LinkDispatchContext);
}
