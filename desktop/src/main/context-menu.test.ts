import { describe, expect, it, vi } from "vitest";
import { ITEM_ACTIONS, type ItemAction } from "../shared/ipc";
import { PageClicks, actionEntries, chooser, linkItems, overSelection, pageMedia, pressSelected, textItems, type PageMedia } from "./context-menu";

const flags = { canUndo: false, canRedo: false, canCut: true, canCopy: true, canPaste: true, canDelete: true, canSelectAll: true, canEditRichly: true };

const text = { isEditable: false, selectionText: "", editFlags: flags, misspelledWord: "", dictionarySuggestions: [] as string[], formControlType: "none" as const };

describe("text menus", () => {
  const editor = () => ({ cut: vi.fn(), copy: vi.fn(), paste: vi.fn(), selectAll: vi.fn(), replaceMisspelling: vi.fn(), showDefinitionForSelection: vi.fn() });
  type Click = Parameters<typeof textItems>[1];
  const items = (p: Partial<Click>, on: Partial<Parameters<typeof textItems>[2]> = {}, wc = editor()) => textItems(wc, { ...text, ...p }, { mac: false, ...on });
  const labels = (...a: Parameters<typeof items>) => items(...a).map((i) => (i.type === "separator" ? "|" : i.enabled === false ? `(${i.label})` : i.label)).join(", ");
  const FIELD = "Cut, Copy, Paste, Select all";

  it("a field cuts, copies and pastes what it can, and selects all where there is something", () => {
    expect(labels({ isEditable: true })).toBe(FIELD);
    expect(labels({ isEditable: true, editFlags: { ...flags, canCut: false, canCopy: false, canSelectAll: false } })).toBe("(Cut), (Copy), Paste");
  });

  it("selected text copies, and looks up only on the Mac; a bare page has none", () => {
    expect(labels({ selectionText: "words" })).toBe("Copy");
    expect(labels({ selectionText: "words" }, { mac: true })).toBe("Copy, Look up");
    expect(labels({ selectionText: " \n" }, { mac: true })).toBe("");
    const wc = editor();
    (items({ selectionText: "words" }, { mac: true }, wc)[1]!.click as () => void)();
    expect(wc.showDefinitionForSelection).toHaveBeenCalledOnce();
  });

  it("a misspelled word has its suggestions on top, and a pick replaces it", () => {
    const wrong = { isEditable: true, misspelledWord: "relase", dictionarySuggestions: ["release", "relate"] };
    expect(labels(wrong)).toBe(`release, relate, |, ${FIELD}`);
    expect(labels({ ...wrong, dictionarySuggestions: ["a", "b", "c", "d", "e", "f"] })).toBe(`a, b, c, d, e, |, ${FIELD}`);
    expect(labels({ ...wrong, dictionarySuggestions: [] })).toBe(FIELD);
    const wc = editor();
    (items(wrong, {}, wc)[1]!.click as () => void)();
    expect(wc.replaceMisspelling).toHaveBeenCalledExactlyOnceWith("relate");
  });

  it("a password, and a field without spell check, have no suggestions", () => {
    const wrong = { isEditable: true, misspelledWord: "relase", dictionarySuggestions: ["release"] };
    expect(labels({ ...wrong, formControlType: "input-password" })).toBe(FIELD);
    expect(labels({ ...wrong, misspelledWord: "" })).toBe(FIELD);
  });

  it("a shell only copies and pastes", () => {
    expect(labels({ isEditable: true }, { shell: true, mac: true })).toBe("Copy, Paste");
    expect(labels({ isEditable: true, editFlags: { ...flags, canCopy: false } }, { shell: true })).toBe("(Copy), Paste");
  });

  it("what macOS selects under a right-click on a link is nobody's selection", () => {
    const link = { linkURL: "https://example.com", linkText: "All the issues", selectionText: "issues" };
    expect(pressSelected(link, true)).toBe(true);
    expect(pressSelected(link, false)).toBe(false);
    expect(pressSelected({ ...link, selectionText: "All the issues" }, true)).toBe(true);
    expect(pressSelected({ ...link, selectionText: "See All the issues" }, true)).toBe(false);
    expect(pressSelected({ ...link, linkURL: "" }, true)).toBe(false);
  });
});

describe("the menu of each item in each place", () => {
  const blob = `blob:${"a".repeat(64)}`;
  const image = { item: { kind: "image" as const, source: blob } };
  const file = { item: { kind: "file" as const, source: blob } };
  const web: PageMedia = { kind: "image", url: "https://example.com/a.png" };
  const inline: PageMedia = { kind: "image", url: "data:image/png;base64,AA" };
  const LINK = "Open, Open in canvas, Open in browser | Copy link";
  it.each([
    ["a web link", { url: "https://example.com" }, null, LINK],
    ["a chip or row", { ref: "task:42" }, null, LINK],
    ["a chat, which has no page", { ref: "chat:5" }, null, "Open, Open in canvas | Copy reference"],
    ["an email address", { url: "mailto:a@example.com" }, null, "Open | Copy link"],
    ["selected text over a link", { ref: "task:42", selected: "words" }, null, `Copy | ${LINK}`],
    ["a picture in a chat or doc", { ref: blob, ...image }, null, "Open, Open in canvas | Copy image, Save image as…, Copy link"],
    ["a picture in the preview", { ref: blob, ...image, shown: "preview" as const }, null, "Open in canvas | Copy image, Save image as…, Copy link"],
    ["a picture in its pane", { ref: blob, ...image, shown: "pane" as const }, null, "Copy image, Save image as…, Copy link"],
    ["a file, video or audio", { ref: blob, ...file }, null, "Open, Open in canvas | Save as…, Copy link"],
    ["a file in the preview", { ref: blob, ...file, shown: "preview" as const }, null, "Open in canvas | Save as…, Copy link"],
    ["selected text of a file in its pane", { ref: blob, ...file, shown: "pane" as const, selected: "words" }, null, "Copy | Save as…, Copy link"],
    ["a picture in an HTML doc", { clicked: true as const }, web, "Open, Open in canvas | Copy image, Save image as…, Copy link"],
    ["a picture written into an HTML doc", { clicked: true as const }, inline, "Copy image, Save image as…"],
    ["one of those in a link", { url: "https://example.com", clicked: true as const }, inline, "Open, Open in canvas | Copy image, Save image as…, Copy link"],
    ["a video in an HTML doc", { clicked: true as const }, { ...web, kind: "file" as const }, "Open, Open in canvas | Save as…, Copy link"],
    ["a picture that did not load, in a link", { url: "https://example.com", clicked: true as const }, null, LINK],
    ["a frame's word without a click", { clicked: true as const }, null, ""],
  ])("%s", (_name, link, media, want) => {
    const words = linkItems(link, media).map((e) => e?.label ?? "|").join(", ").replaceAll(", |, ", " | ");
    expect(words).toBe(want);
  });
});

describe("the menu of a message, a code block, a chat or thread in the list, a tab and a pane", () => {
  it.each<[string, ItemAction[], string]>([
    ["one's own message, in whatever order it is asked", ["delete", "edit", "text", "thread", "reply"], "Reply, Reply in thread | Copy text | Edit, Delete…"],
    ["another's", ["reply", "thread", "text"], "Reply, Reply in thread | Copy text"],
    ["one in a thread", ["reply", "text"], "Reply | Copy text"],
    ["one in a read-only chat", ["text"], "Copy text"],
    ["a code block of a message", ["code", "reply", "thread", "text"], "Copy code | Reply, Reply in thread | Copy text"],
    ["a thread one may manage", ["open", "rename", "archive"], "Open | Rename, Archive"],
    ["an unread Inbox row", ["open", "markRead", "archive"], "Open | Mark read | Archive"],
    ["a read Inbox row", ["open", "markUnread", "archive"], "Open | Mark unread | Archive"],
    ["an archived Inbox row", ["open", "unarchive"], "Open | Move to Inbox"],
    ["a chat with one bot", ["open", "renameBot"], "Open | Rename…"],
    ["any other row", ["open"], "Open"],
    ["a canvas tab", ["close", "rename"], "Rename | Close"],
    ["a pane", ["close", "window", "zoom", "splitDown", "splitRight"], "Split right, Split down, Zoom | Open in new window | Close"],
    ["a zoomed pane that has no window", ["splitRight", "splitDown", "restore", "close"], "Split right, Split down, Restore split layout | Close"],
  ])("%s", (_name, does, want) => {
    expect(actionEntries(does).map((e) => e?.label ?? "|").join(", ").replaceAll(", |, ", " | ")).toBe(want);
  });

  it("has words for every action", () => {
    expect(actionEntries([...ITEM_ACTIONS]).flatMap((e) => (e ? [e.id] : [])).sort()).toEqual([...ITEM_ACTIONS].sort());
  });
});

describe("what a page's right-click is on", () => {
  it("is only a picture, video or sound the page shows", () => {
    const p = { mediaType: "image" as const, hasImageContents: true, srcURL: "https://example.com/a.png" };
    expect(pageMedia(p)).toEqual({ kind: "image", url: p.srcURL });
    expect(pageMedia({ ...p, mediaType: "audio", hasImageContents: false })).toEqual({ kind: "file", url: p.srcURL });
    expect(pageMedia({ ...p, hasImageContents: false })).toBeNull();
    expect(pageMedia({ ...p, mediaType: "none" })).toBeNull();
    expect(pageMedia({ ...p, srcURL: "file:///etc/passwd" })).toBeNull();
  });

  it("counts selected text only under the pointer", () => {
    const p = { selectionText: "words", selectionRect: { x: 10, y: 10, width: 50, height: 20 }, x: 20, y: 15 };
    expect(overSelection(p)).toBe(true);
    expect(overSelection({ ...p, y: 200 })).toBe(false);
  });

  it("is taken once, whichever of the click and the frame's word comes first, and never without a click", async () => {
    const media: PageMedia = { kind: "image", url: "https://example.com/a.png" };
    const clicks = new PageClicks(20);
    clicks.put(1, media);
    expect(await clicks.take(1)).toEqual(media);
    expect(await clicks.take(1)).toBeNull();
    const later = clicks.take(1);
    clicks.put(2, { ...media, url: "https://example.com/other.png" });
    clicks.put(1, media);
    expect(await later).toEqual(media);
    clicks.put(1, media);
    await new Promise((r) => setTimeout(r, 40));
    expect(await clicks.take(1)).toBeNull();
  });
});

describe("chooser", () => {
  it.each(["click first", "close first"])("answers what was picked, %s", async (order) => {
    const pick = chooser((items, closed) => {
      const click = items[2]!.click as () => void;
      for (const f of order === "click first" ? [click, closed] : [closed, click]) f();
    }, 5);
    expect(await pick([{ id: "open", label: "Open" }, null, { id: "copy", label: "Copy link" }])).toBe("copy");
  });

  it("opens where the keyboard asked for it", async () => {
    const at = vi.fn();
    await chooser((_items, closed, point) => (at(point), closed()), 5)([{ id: "open", label: "Open" }], [90, 200]);
    expect(at).toHaveBeenCalledWith([90, 200]);
  });

  it("answers null when the menu closes with nothing picked", async () => {
    expect(await chooser((_items, closed) => closed(), 5)([{ id: "open", label: "Open" }])).toBeNull();
  });
});
