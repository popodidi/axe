/**
 * Right-click on a link, picture or file: the system menu (Main draws it, and
 * copies, saves or opens in the browser; `main/context-menu.ts`). Open and
 * Open in canvas are the click and the Cmd+click of the very thing.
 *
 * A link is an `<a href>`, or anything that names its target in `data-link`
 * (rows, chips and pictures that open an item, and an address the DOM holds
 * re-encoded). `data-item` makes it a picture (`image`) or a `file` of the
 * server, whose bytes `data-link` names and `data-name` calls; `data-shown`
 * marks the item a pane or the preview is about.
 */
import { useCallback, useEffect, useLayoutEffect, useRef } from "react";
import type { LinkMenuPick, MenuLink } from "../shared/ipc";
import { useAxe } from "./api";
import type { LinkDispatcher, SayRefused } from "./canvas/link-context";
import { menuLink, refusedLink } from "./link-router";

export type LinkAt = { target: string; element: Element; more?: Pick<MenuLink, "item" | "shown"> };

/** The link at `at`, with its target as it was written, and the picture or file there. */
export function linkAt(at: EventTarget | null): LinkAt | null {
  if (!(at instanceof Element)) return null;
  const shown = at.closest("[data-item][data-link]");
  // A picture inside a link opens the link; a file's own Download is the file.
  const around = at.closest("a[href]");
  const element = (around && !shown?.contains(around) ? around : shown) ?? at.closest("[data-link], [data-mention-ref]");
  const target = element?.getAttribute("data-link") ?? element?.getAttribute("data-mention-ref") ?? element?.getAttribute("href");
  if (!element || !target) return null;
  if (!shown) return { target, element };
  const name = shown.getAttribute("data-name");
  return {
    target,
    element,
    more: {
      item: { kind: shown.getAttribute("data-item") === "image" ? "image" : "file", source: shown.getAttribute("data-link")!, ...(name ? { name } : {}) },
      ...(shown.hasAttribute("data-shown") ? { shown: shown.closest("[data-preview-modal]") ? "preview" : "pane" } : {}),
    },
  };
}

/** What in `element` opens it on a click, if anything does. */
const clicked = (element: Element | undefined) =>
  element?.isConnected ? (element.matches('[data-command="link.open"]') ? element : element.querySelector('[data-command="link.open"]')) : null;

const FAILED: Partial<Record<LinkMenuPick["act"], string>> = { copy: "Could not copy the link", image: "Could not copy the image" };

export type LinkMenuAsk = Pick<MenuLink, "item" | "shown" | "selected" | "clicked"> & { element?: Element };
/** Opens the menu of what `target` names (none: a stored page's picture); false when that is nothing to open or copy. */
export type OpenLinkMenu = (target: string | undefined, ask?: LinkMenuAsk) => boolean;

export function useOpenLinkMenu(openLink: LinkDispatcher["openLink"] | undefined, serverUrl?: string, refused?: SayRefused): OpenLinkMenu {
  const api = useAxe();
  return useCallback(
    (target, { element, ...ask } = {}) => {
      const link = target === undefined ? null : menuLink(target, serverUrl);
      if ((!link && !ask.clicked) || !api.linkMenu) return false;
      void api.linkMenu({ ...link, ...ask }).then((res) => {
        if (!res.ok || !res.value) return;
        const { act, error, url } = res.value;
        const to = link ? target! : url;
        if (act === "open" || act === "pane") {
          const pane = act === "pane";
          const at = clicked(element);
          if (at) at.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, metaKey: pane }));
          else if (to) void openLink?.(to, { ...(pane ? { pane } : {}), ...(ask.item?.name ? { name: ask.item.name } : {}) });
        } else if (error && act === "browser" && refusedLink(to ?? "")) void openLink?.(to!);
        // One that Axe never opens says why where the link would show, above any page on the canvas.
        else if (error && act === "browser") refused?.("Could not open in your browser", error, to);
        else if (error) refused?.(FAILED[act] ?? (ask.item?.kind === "file" ? "Could not save the file" : "Could not save the image"), error, act === "copy" ? to : undefined);
      });
      return true;
    },
    [api, openLink, refused, serverUrl],
  );
}

/** Answers right-clicks on every link, picture and file of the window with `open`; null: another provider does. */
export function useLinkMenu(open: OpenLinkMenu | null): void {
  const now = useRef(open);
  useLayoutEffect(() => {
    now.current = open;
  });
  const on = open !== null;
  useEffect(() => {
    if (!on) return;
    const listen = (e: MouseEvent) => {
      const link = e.defaultPrevented ? null : linkAt(e.target);
      if (!link) return;
      const { target, element, more } = link;
      const selection = getSelection();
      const over = selection && !selection.isCollapsed && selection.containsNode(more ? (e.target as Element) : element, true) ? selection.toString() : "";
      if (now.current?.(target, { ...more, element, ...(over ? { selected: over } : {}) })) e.preventDefault();
    };
    document.addEventListener("contextmenu", listen);
    return () => document.removeEventListener("contextmenu", listen);
  }, [on]);
}
