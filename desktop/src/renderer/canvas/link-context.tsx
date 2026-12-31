/**
 * React context for the central app-level link dispatcher (`link-router.ts`).
 * Every chat markdown link, ref chip, and canvas pane calls `useLinkDispatch()`
 * with `linkOptions(event)`; inside a pane, opened panes split beside it.
 */
import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from "react";
import { Button, useToast } from "@axe-os/ui";
import { useAxe } from "../api";
import { useHudStore } from "../hud-store";
import {
  dispatchAppLink,
  prefersBrowser,
  openControlPlane as dispatchControlPlane,
  openOverview as dispatchOverview,
  type AppLinkOptions,
  type BrowserLinkResolver,
  type DispatchOutcome,
  type OpenControlPlaneOptions,
  type OpenOverviewOptions,
  type OverviewWidgetId,
} from "../link-router";
import { useItemMenus, useOpenLinkMenu, type OpenLinkMenu } from "../link-menu";
import { ProfilesContext } from "../profiles";
import { useConnection } from "../use-connection";
import { useWorkspaceStore } from "../workspace-store";

export type LinkDispatcher = {
  prefersBrowser?(target: string): boolean;
  openLink(target: string, opts?: AppLinkOptions): Promise<DispatchOutcome>;
  openControlPlane(opts?: OpenControlPlaneOptions): Promise<DispatchOutcome>;
  /** Focuses or opens a bundled overview pane, or opens a Terminal. */
  openOverview(widgetId: OverviewWidgetId, opts?: OpenOverviewOptions): DispatchOutcome;
  /** Shows the right-click menu of a link or picture that is not in the window's own page. */
  linkMenu?: OpenLinkMenu;
  originPaneId: string | null;
};

export type SayRefused = (title: string, message: string, target?: string) => void;

/** Why a link did not open, and the way to take it elsewhere. */
function RefusedLink({ message, copy }: { message: string; copy: () => void }) {
  const [copied, setCopied] = useState(false);
  return (
    <>
      {message}{" "}
      <Button data-command="clipboard.copy" data-control="link-copy" variant="link" onClick={() => (copy(), setCopied(true))}>
        {copied ? "Copied" : "Copy link"}
      </Button>
    </>
  );
}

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
  const webLinks = useContext(ProfilesContext)?.app.webLinks;
  const toast = useToast();

  const sayRefused = useCallback<SayRefused>(
    (title, message, target) => toast.error(title, target === undefined ? message : <RefusedLink message={message} copy={() => void api.copyText(target)} />),
    [api, toast],
  );

  const openLink = useCallback(
    async (target: string, opts: AppLinkOptions = {}) => {
      const res = await dispatchAppLink(
        target,
        { api, workspace, hud, webLinks, serverHost: conn.host, serverUrl: conn.serverUrl, browserResolver },
        { originPaneId, ...opts },
      );
      if (!res.ok && res.reason === "external_refused") sayRefused("Could not open in your browser", res.message, target);
      else if (!res.ok && (res.reason === "unsafe_protocol" || res.reason === "invalid_target"))
        sayRefused("Axe cannot open this link", res.reason === "unsafe_protocol" ? "Axe opens web links, email addresses and its own items." : "It is not a complete address.", target);
      return res;
    },
    [api, workspace, hud, webLinks, conn.host, conn.serverUrl, browserResolver, originPaneId, sayRefused],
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

  const linkMenu = useOpenLinkMenu(openLink, conn.serverUrl, sayRefused);

  const value = useMemo<LinkDispatcher>(
    () => ({
      openLink, openControlPlane, openOverview, linkMenu, originPaneId,
      prefersBrowser: (target) => prefersBrowser(target, { webLinks, serverUrl: conn.serverUrl, serverHost: conn.host }),
    }),
    [openLink, openControlPlane, openOverview, linkMenu, originPaneId, webLinks, conn.serverUrl, conn.host],
  );
  // The window's own provider answers the right-clicks in it.
  useItemMenus(originPaneId === null ? linkMenu : null);
  return <LinkDispatchContext.Provider value={value}>{children}</LinkDispatchContext.Provider>;
}

/** Returns the active app-level link dispatcher, or null when mounted outside Providers. */
export function useLinkDispatch(): LinkDispatcher | null {
  return useContext(LinkDispatchContext);
}
