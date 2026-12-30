/**
 * Right-click on what the app shows: the system menu, of the most specific
 * item there. A link, picture or file comes first; then selected text, which
 * Main answers by itself; then a message, a code block, or a chat in the list,
 * whose actions its component names (`itemMenu`), the same ones its buttons do.
 *
 * On a link, picture or file (Main draws the menu, and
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
import type { ItemAction, LinkMenuPick, MenuLink } from "../shared/ipc";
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

/** What can be done with an item here and now, for its buttons and its menu. `at`: the button, or the item. */
export type ItemActions = { [A in ItemAction]?: (at?: HTMLElement) => void };
const items = new WeakMap<Element, ItemActions>();

/** A `ref` that gives an element the menu of `actions`. */
export const itemMenu = (actions: ItemActions) => (element: HTMLElement | null) => {
  if (element) items.set(element, actions);
};

const TEXT_FIELD = 'input, textarea, select, [contenteditable]:not([contenteditable="false"])';

/** What can be done at `at`: a code block's own actions and those of the message around it. A text field keeps its own menu. */
function actionsAt(at: EventTarget | null): Map<ItemAction, HTMLElement> {
  const found = new Map<ItemAction, HTMLElement>();
  if (!(at instanceof Element) || at.closest(TEXT_FIELD)) return found;
  for (let e: Element | null = at; e; e = e.parentElement)
    for (const act of Object.keys(items.get(e) ?? {}) as ItemAction[]) if (!found.has(act)) found.set(act, e as HTMLElement);
  return found;
}

/** What opens an item on a click; a row of the search opens it as it picks it. */
const OPENS = '[data-command="link.open"], [data-command="search.pick"]';
/** What in `element` opens it on a click, if anything does. */
const clicked = (element: Element | undefined) => (element?.isConnected ? (element.matches(OPENS) ? element : element.querySelector(OPENS)) : null);

/** What is selected, and whether a person did: macOS selects the word under a right-click, after the press. */
type Selected = { selection: Selection | null; byPress: boolean };

/** Whether a selection is under the point; one the keyboard asks about has no point of its own. */
function under(s: Selection, e: MouseEvent): boolean {
  if (byKeyboard(e)) return s.containsNode(e.target as Node, true);
  for (let i = 0; i < s.rangeCount; i++)
    for (const r of s.getRangeAt(i).getClientRects()) if (e.clientX >= r.left && e.clientX < r.right && e.clientY >= r.top && e.clientY < r.bottom) return true;
  return false;
}

/** Shift+F10 or the menu key: the event's point is the focused element's. */
const byKeyboard = (e: MouseEvent) => e.button === -1;

const FAILED: Partial<Record<LinkMenuPick["act"], string>> = { copy: "Could not copy the link", image: "Could not copy the image" };

export type LinkMenuAsk = Pick<MenuLink, "item" | "shown" | "selected" | "clicked" | "at"> & { element?: Element };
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
          else if (to) void openLink?.(to, { userGesture: true, ...(pane ? { pane } : {}), ...(ask.item?.name ? { name: ask.item.name } : {}) });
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

/** Answers right-clicks in the window: links, pictures and files with `open`, and items with their actions; null: another provider does. */
export function useItemMenus(open: OpenLinkMenu | null): void {
  const api = useAxe();
  const now = useRef(open);
  useLayoutEffect(() => {
    now.current = open;
  });
  const on = open !== null;
  useEffect(() => {
    if (!on) return;
    let before: string | null = null;
    const press = (e: PointerEvent) => {
      before = e.button === 2 || e.ctrlKey ? String(getSelection() ?? "") : null;
    };
    const selected = (): Selected => {
      const s = getSelection();
      const was = before;
      before = null;
      if (!s || !String(s).trim()) return { selection: null, byPress: false };
      return { selection: s, byPress: was !== null && was !== String(s) };
    };
    const answer = (e: MouseEvent, selection: Selection | null): boolean => {
      const at: Pick<MenuLink, "at"> = byKeyboard(e) ? { at: [e.clientX, e.clientY] } : {};
      const link = linkAt(e.target);
      if (link) {
        const { target, element, more } = link;
        const over = selection?.containsNode(more ? (e.target as Element) : element, true) ? String(selection) : "";
        if (now.current?.(target, { ...more, ...at, element, ...(over ? { selected: over } : {}) })) return true;
      }
      const actions = actionsAt(e.target);
      if (!actions.size || !api.linkMenu || (selection && under(selection, e))) return false;
      void api.linkMenu({ does: [...actions.keys()], ...at }).then((res) => {
        const act = res.ok && res.value ? (res.value.act as ItemAction) : null;
        const element = act && actions.get(act);
        if (!element) return;
        // As it is now: the message may have gone, or the chat closed, under the open menu.
        if (element.isConnected) items.get(element)?.[act]?.(element);
      });
      return true;
    };
    const listen = (e: MouseEvent) => {
      const { selection, byPress } = selected();
      if (e.defaultPrevented || !answer(e, byPress ? null : selection)) return;
      e.preventDefault();
      if (byPress) selection?.removeAllRanges();
    };
    document.addEventListener("pointerdown", press, true);
    document.addEventListener("contextmenu", listen);
    return () => {
      document.removeEventListener("pointerdown", press, true);
      document.removeEventListener("contextmenu", listen);
    };
  }, [api, on]);
}
