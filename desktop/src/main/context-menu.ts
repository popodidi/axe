/**
 * The app's right-click menus, as the system draws them: a picture (Open, Open
 * in canvas, Copy image, Save image as…, Copy link), a file, video or audio
 * (Save as…), a link (Open, Open in canvas, Open in browser, Copy link),
 * selected text (Copy) and text fields (Cut, Copy, Paste). What has no meaning
 * in a place is left out.
 *
 * The renderer asks for the menu of what the app itself shows (`linkMenu`),
 * since only the page knows the address as it was written. What was clicked in
 * a web page, and a picture in a stored HTML page, are read from Chromium's own
 * right-click event: no script can make one.
 */
import type { ContextMenuParams, MenuItemConstructorOptions } from "electron";
import { validateBrowserUrl } from "../shared/browser";
import type { LinkMenuPick, MenuLink } from "../shared/ipc";
import { parseRef, portalPath } from "../shared/refs";

export type MenuChoice = LinkMenuPick["act"] | "selected";
export type MenuEntry = { id: MenuChoice; label: string } | null;
/** Shows the entries (null: a separator) and answers the one picked, or null. */
export type ChooseMenu = (entries: MenuEntry[]) => Promise<MenuChoice | null>;

/** Whether a ref has an address: a blob's is signed by the server, a chat has none. */
export const hasPortalPage = (ref: string) => portalPath(ref) !== null || parseRef(ref)?.kind === "blob";

/** What was clicked, and what can be done with it there. */
export type Pointed = {
  kind: "link" | "image" | "file";
  selected?: boolean;
  open?: boolean;
  pane?: boolean;
  browser?: boolean;
  /** Its bytes can be read. */
  bytes?: boolean;
  copy?: "Copy link" | "Copy reference";
};

export function menuEntries(p: Pointed): MenuEntry[] {
  const item = (on: unknown, id: MenuChoice, label: string) => (on ? [{ id, label }] : []);
  const groups = [
    item(p.selected, "selected", "Copy"),
    [
      ...item(p.open, "open", "Open"),
      ...item(p.pane, "pane", "Open in canvas"),
      ...item(p.browser && p.kind === "link", "browser", "Open in browser"),
    ],
    [
      ...item(p.bytes && p.kind === "image", "image", "Copy image"),
      ...item(p.bytes && p.kind !== "link", "save", p.kind === "image" ? "Save image as…" : "Save as…"),
      ...item(p.copy, "copy", p.copy ?? ""),
    ],
  ];
  return groups.filter((g) => g.length).flatMap((g, i) => (i ? [null, ...g] : g));
}

/** The menu of what the renderer names; `media`: the picture or file that was clicked in a stored HTML page. */
export function linkItems(link: MenuLink, media: PageMedia | null = null): MenuEntry[] {
  const url = link.url ?? (link.ref === undefined ? mediaLink(media) : undefined);
  const address = url !== undefined || (link.ref !== undefined && hasPortalPage(link.ref));
  const mail = url !== undefined && /^mailto:/i.test(url);
  const opens = url !== undefined || link.ref !== undefined;
  return menuEntries({
    kind: link.item?.kind ?? media?.kind ?? "link",
    selected: !!link.selected,
    open: opens && !link.shown,
    pane: opens && !mail && link.shown !== "pane",
    browser: address && !mail,
    bytes: !!link.item || !!media,
    copy: address ? "Copy link" : opens ? "Copy reference" : undefined,
  });
}

/** A picture, video or sound of a page, by the address the page shows it from. */
export type PageMedia = { kind: "image" | "file"; url: string };

/** What was right-clicked in a page: only what the page really shows, from the web or its own `data:`. */
export function pageMedia(p: Pick<ContextMenuParams, "mediaType" | "hasImageContents" | "srcURL">): PageMedia | null {
  if (p.mediaType === "image" ? !p.hasImageContents : p.mediaType !== "video" && p.mediaType !== "audio") return null;
  const kind = p.mediaType === "image" ? "image" : "file";
  if (!(kind === "image" && /^data:image\//i.test(p.srcURL)) && !validateBrowserUrl(p.srcURL).ok) return null;
  return { kind, url: p.srcURL };
}

/** The address a page's picture has of its own; a `data:` one has none. */
export const mediaLink = (media: PageMedia | null) => (media && !/^data:/i.test(media.url) ? media.url : undefined);

/** Whether the selected text is under the pointer. */
export const overSelection = (p: Pick<ContextMenuParams, "x" | "y" | "selectionText" | "selectionRect">) => {
  const r = p.selectionRect;
  return !!p.selectionText.trim() && p.x >= r.x && p.x < r.x + r.width && p.y >= r.y && p.y < r.y + r.height;
};

/**
 * The last right-click on a picture in a stored HTML page, by window. The
 * page's frame asks for the menu and Chromium names the picture; either comes
 * first. Without a real click there is nothing to take.
 */
export class PageClicks {
  private readonly last = new Map<number, { media: PageMedia | null; at: number }>();
  private readonly waiting = new Map<number, (media: PageMedia | null) => void>();
  constructor(private readonly waitMs = 500) {}

  put(contents: number, media: PageMedia | null): void {
    const taker = this.waiting.get(contents);
    if (taker) taker(media);
    else this.last.set(contents, { media, at: Date.now() });
  }

  take(contents: number): Promise<PageMedia | null> {
    const had = this.last.get(contents);
    this.last.delete(contents);
    if (had && Date.now() - had.at <= this.waitMs) return Promise.resolve(had.media);
    this.waiting.get(contents)?.(null);
    return new Promise((done) => {
      const end = (media: PageMedia | null) => {
        clearTimeout(timer);
        this.waiting.delete(contents);
        done(media);
      };
      const timer = setTimeout(end, this.waitMs, null);
      this.waiting.set(contents, end);
    });
  }
}

type Popup = (template: MenuItemConstructorOptions[], closed: () => void) => void;

export const toTemplate = (entries: MenuEntry[], pick: (id: MenuChoice) => void): MenuItemConstructorOptions[] =>
  entries.map((e) => (e ? { id: e.id, label: e.label, click: () => pick(e.id) } : { type: "separator" }));

/** `ChooseMenu` over a popup. Systems differ in which comes first, the click or
 * the close, so a close waits a moment for its click. */
export const chooser =
  (popup: Popup, waitMs = 200): ChooseMenu =>
  (entries) =>
    new Promise((done) => popup(toTemplate(entries, done), () => setTimeout(() => done(null), waitMs)));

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
