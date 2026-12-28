/**
 * Right-click on a link: the system menu with Open, Open in browser and Copy
 * link (Main draws it and copies or opens; `main/context-menu.ts`). A link is
 * an `<a href>`, or anything that names its target in `data-link` (rows, chips
 * and pictures that open an item, and an address the DOM holds re-encoded).
 */
import { useCallback, useEffect, useLayoutEffect, useRef } from "react";
import { useAxe } from "./api";
import type { SayRefused } from "./canvas/link-context";
import { menuLink, refusedLink } from "./link-router";

/** The target of the link at `at`, as it was written. */
export function linkAt(at: EventTarget | null): { target: string; element: Element } | null {
  if (!(at instanceof Element)) return null;
  // A picture inside a link is the link.
  const element = at.closest("a[href]") ?? at.closest("[data-link], [data-mention-ref]");
  const target = element?.getAttribute("data-link") ?? element?.getAttribute("data-mention-ref") ?? element?.getAttribute("href");
  return element && target ? { target, element } : null;
}

/** Opens a link's menu; false when `target` is nothing to open or copy. */
export type OpenLinkMenu = (target: string, selected?: string) => boolean;

export function useOpenLinkMenu(openLink: ((target: string) => unknown) | undefined, serverUrl?: string, refused?: SayRefused): OpenLinkMenu {
  const api = useAxe();
  return useCallback(
    (target, selected) => {
      const link = menuLink(target, serverUrl);
      if (!link || !api.linkMenu) return false;
      void api.linkMenu({ ...link, ...(selected ? { selected } : {}) }).then((res) => {
        if (!res.ok || !res.value) return;
        const { act, error } = res.value;
        // One that Axe never opens says why where the link would show, above any page on the canvas.
        if (act === "open" || (error && act === "browser" && refusedLink(target))) openLink?.(target);
        else if (error) refused?.(act === "copy" ? "Could not copy the link" : "Could not open in your browser", error, target);
      });
      return true;
    },
    [api, openLink, refused, serverUrl],
  );
}

/** Answers right-clicks on every link of the window with `open`; null: another provider does. */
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
      const selection = getSelection();
      const over = selection && !selection.isCollapsed && selection.containsNode(link.element, true) ? selection.toString() : "";
      if (now.current?.(link.target, over)) e.preventDefault();
    };
    document.addEventListener("contextmenu", listen);
    return () => document.removeEventListener("contextmenu", listen);
  }, [on]);
}
