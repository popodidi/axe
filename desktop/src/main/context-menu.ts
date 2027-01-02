/**
 * The app's right-click menus, as the system draws them: a picture (Open, Open
 * in canvas, Copy image, Save image as…, Copy link), a file, video or audio
 * (Save as…), a link (Open, Open in canvas, Open in browser, Copy link), a
 * message, a code block, a chat or thread in the list, a canvas tab, a pane's
 * header (`actionEntries`), selected text (Copy, Look up) and text fields
 * (spelling, Cut, Copy, Paste, Select all). What has no meaning in a place is
 * left out.
 *
 * The renderer asks for the menu of what the app itself shows (`linkMenu`),
 * since only the page knows the address as it was written. What was clicked in
 * a web page, and a picture in a stored HTML page, are read from Chromium's own
 * right-click event: no script can make one.
 */
import type { ContextMenuParams, MenuItemConstructorOptions } from "electron";
import { validateBrowserUrl } from "../shared/browser";
import type { ItemAction, LinkMenuPick, MenuLink } from "../shared/ipc";
import { ACTION_WORDS, parseRef, portalPath } from "@axe-os/client-core";

export type MenuChoice = LinkMenuPick["act"] | "selected";
export type MenuEntry = { id: MenuChoice; label: string } | null;
/** Shows the entries (null: a separator) at the pointer, or at `at`, and answers the one picked, or null. */
export type ChooseMenu = (entries: MenuEntry[], at?: MenuLink["at"]) => Promise<MenuChoice | null>;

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

/** Groups with a separator between them; empty ones are left out. */
const grouped = (groups: { id: MenuChoice; label: string }[][]): MenuEntry[] => groups.filter((g) => g.length).flatMap((g, i) => (i ? [null, ...g] : g));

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
  return grouped(groups);
}

/** The words and the order of what a message, a code block, a chat or thread in the list, a canvas tab and a pane can do. */
const ACTIONS: { id: ItemAction; label: string }[][] = [
  [{ id: "code", label: "Copy code" }],
  [
    { id: "open", label: "Open" },
    { id: "botSettings", label: "Settings" },
  ],
  [
    { id: "splitRight", label: "Split right" },
    { id: "splitDown", label: "Split down" },
    { id: "zoom", label: "Zoom" },
    { id: "restore", label: "Restore split layout" },
  ],
  [{ id: "window", label: "Open in new window" }],
  [
    { id: "pinPhone", label: "Pin to phone" },
    { id: "unpinPhone", label: "Unpin from phone" },
  ],
  [
    { id: "reply", label: ACTION_WORDS.reply },
    { id: "thread", label: ACTION_WORDS.thread },
  ],
  [{ id: "text", label: ACTION_WORDS.text }],
  [
    { id: "markRead", label: "Mark read" },
    { id: "markUnread", label: "Mark unread" },
  ],
  // Each asks first, but Resume.
  [
    { id: "pauseBot", label: "Pause…" },
    { id: "resumeBot", label: "Resume" },
    { id: "stopBot", label: "Stop run…" },
  ],
  [
    { id: "rename", label: "Rename" },
    // It asks for the name in a dialog.
    { id: "renameBot", label: "Rename…" },
    { id: "archiveBot", label: "Archive…" },
    { id: "archive", label: ACTION_WORDS.archive },
    { id: "unarchive", label: "Move to Inbox" },
  ],
  [
    { id: "edit", label: ACTION_WORDS.edit },
    { id: "delete", label: ACTION_WORDS.delete },
  ],
  [{ id: "close", label: "Close" }],
];
export const actionEntries = (does: ItemAction[]): MenuEntry[] => grouped(ACTIONS.map((g) => g.filter((a) => does.includes(a.id))));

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

/** Whether only a page's link is selected, as macOS does under a right-click: nobody asked to copy that. */
export const pressSelected = (p: Pick<ContextMenuParams, "linkURL" | "linkText" | "selectionText">, mac: boolean) =>
  mac && !!p.linkURL && p.linkText.includes(p.selectionText.trim());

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

type Popup = (template: MenuItemConstructorOptions[], closed: () => void, at?: MenuLink["at"]) => void;

export const toTemplate = (entries: MenuEntry[], pick: (id: MenuChoice) => void): MenuItemConstructorOptions[] =>
  entries.map((e) => (e ? { id: e.id, label: e.label, click: () => pick(e.id) } : { type: "separator" }));

/** `ChooseMenu` over a popup. Systems differ in which comes first, the click or
 * the close, so a close waits a moment for its click. */
export const chooser =
  (popup: Popup, waitMs = 200): ChooseMenu =>
  (entries, at) =>
    new Promise((done) => popup(toTemplate(entries, done), () => setTimeout(() => done(null), waitMs), at));

type Editor = { cut(): void; copy(): void; paste(): void; selectAll(): void; replaceMisspelling(word: string): void; showDefinitionForSelection(): void };
type TextClick = Pick<ContextMenuParams, "isEditable" | "selectionText" | "editFlags" | "misspelledWord" | "dictionarySuggestions" | "formControlType">;
const MAX_SUGGESTIONS = 5;

/** The items for the text under the pointer; none where there is nothing to do. `shell`: it is a terminal's, which only copies and pastes. */
export function textItems(wc: Editor, p: TextClick, { mac, shell = false }: { mac: boolean; shell?: boolean }): MenuItemConstructorOptions[] {
  if (p.isEditable) {
    // A field without spell check has no misspelled word. (`spellcheckEnabled` is false on macOS even where it checks.)
    const spelling = p.misspelledWord && p.formControlType !== "input-password" ? p.dictionarySuggestions.slice(0, MAX_SUGGESTIONS) : [];
    return [
      ...spelling.map((word, i): MenuItemConstructorOptions => ({ id: `spelling-${i}`, label: word, click: () => wc.replaceMisspelling(word) })),
      ...(spelling.length ? [{ type: "separator" as const }] : []),
      ...(shell ? [] : [{ id: "cut", label: "Cut", enabled: p.editFlags.canCut, click: () => wc.cut() }]),
      { id: "copy-text", label: "Copy", enabled: p.editFlags.canCopy, click: () => wc.copy() },
      { id: "paste", label: "Paste", enabled: p.editFlags.canPaste, click: () => wc.paste() },
      ...(p.editFlags.canSelectAll && !shell ? [{ id: "select-all", label: "Select all", click: () => wc.selectAll() }] : []),
    ];
  }
  if (!p.selectionText.trim()) return [];
  return [{ id: "copy-text", label: "Copy", click: () => wc.copy() }, ...(mac && !shell ? [{ id: "look-up", label: "Look up", click: () => wc.showDefinitionForSelection() }] : [])];
}
