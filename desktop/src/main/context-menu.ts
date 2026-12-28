/**
 * The app's right-click menus, as the system draws them: a link (Open, Open in
 * browser, Copy link), selected text (Copy) and text fields (Cut, Copy, Paste).
 * The renderer asks for a link's menu (`linkMenu`), since only the page knows
 * the address as it was written; a web page's links are read here.
 */
import type { ContextMenuParams, MenuItemConstructorOptions } from "electron";
import type { LinkMenuPick, MenuLink } from "../shared/ipc";
import { parseRef, portalPath } from "../shared/refs";

export type MenuChoice = LinkMenuPick["act"] | "selected";
export type MenuEntry = { id: MenuChoice; label: string } | null;
/** Shows the entries (null: a separator) and answers the one picked, or null. */
export type ChooseMenu = (entries: MenuEntry[]) => Promise<MenuChoice | null>;

/** Whether a ref has an address: a blob's is signed by the server, a chat has none. */
export const hasPortalPage = (ref: string) => portalPath(ref) !== null || parseRef(ref)?.kind === "blob";

export function linkItems(link: MenuLink): MenuEntry[] {
  const address = "url" in link || hasPortalPage(link.ref);
  const browser = address && !("url" in link && /^mailto:/i.test(link.url));
  return [
    ...(link.selected ? [{ id: "selected" as const, label: "Copy" }, null] : []),
    { id: "open", label: "Open" },
    ...(browser ? [{ id: "browser" as const, label: "Open in browser" }] : []),
    null,
    { id: "copy", label: address ? "Copy link" : "Copy reference" },
  ];
}

type Popup = (template: MenuItemConstructorOptions[], closed: () => void) => void;

/** `ChooseMenu` over a popup. Systems differ in which comes first, the click or
 * the close, so a close waits a moment for its click. */
export const chooser =
  (popup: Popup, waitMs = 200): ChooseMenu =>
  (entries) =>
    new Promise((done) =>
      popup(
        entries.map((e) => (e ? { id: e.id, label: e.label, click: () => done(e.id) } : { type: "separator" })),
        () => setTimeout(() => done(null), waitMs),
      ),
    );

type Editor = { cut(): void; copy(): void; paste(): void };

/** The items for the text under the pointer; none where there is nothing to do. */
export function textItems(wc: Editor, p: Pick<ContextMenuParams, "isEditable" | "selectionText" | "editFlags">): MenuItemConstructorOptions[] {
  if (p.isEditable) {
    return [
      { id: "cut", label: "Cut", enabled: p.editFlags.canCut, click: () => wc.cut() },
      { id: "copy-text", label: "Copy", enabled: p.editFlags.canCopy, click: () => wc.copy() },
      { id: "paste", label: "Paste", enabled: p.editFlags.canPaste, click: () => wc.paste() },
    ];
  }
  return p.selectionText.trim() ? [{ id: "copy-text", label: "Copy", click: () => wc.copy() }] : [];
}
