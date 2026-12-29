import { describe, expect, it, vi } from "vitest";
import { ITEM_ACTIONS, type ItemAction } from "../shared/ipc";
import { PageClicks, actionEntries, chooser, linkItems, overSelection, pageMedia, textItems, type PageMedia } from "./context-menu";

const flags = { canUndo: false, canRedo: false, canCut: true, canCopy: true, canPaste: true, canDelete: true, canSelectAll: true, canEditRichly: true };

describe("text menus", () => {
  const wc = { cut: vi.fn(), copy: vi.fn(), paste: vi.fn() };
  const labels = (p: Parameters<typeof textItems>[1]) => textItems(wc, p).map((i) => (i.enabled === false ? `(${i.label})` : i.label));

  it("a field cuts, copies and pastes what it can; selected text copies; a bare page has none", () => {
    expect(labels({ isEditable: true, selectionText: "", editFlags: flags })).toEqual(["Cut", "Copy", "Paste"]);
    expect(labels({ isEditable: true, selectionText: "", editFlags: { ...flags, canCut: false, canCopy: false } })).toEqual(["(Cut)", "(Copy)", "Paste"]);
    expect(labels({ isEditable: false, selectionText: "words", editFlags: flags })).toEqual(["Copy"]);
    expect(labels({ isEditable: false, selectionText: " \n", editFlags: flags })).toEqual([]);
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

describe("the menu of a message, a code block, and a chat or thread in the list", () => {
  it.each<[string, ItemAction[], string]>([
    ["one's own message, in whatever order it is asked", ["delete", "edit", "text", "thread", "reply"], "Reply, Reply in thread | Copy text | Edit, Delete…"],
    ["another's", ["reply", "thread", "text"], "Reply, Reply in thread | Copy text"],
    ["one in a thread", ["reply", "text"], "Reply | Copy text"],
    ["one in a read-only chat", ["text"], "Copy text"],
    ["a code block of a message", ["code", "reply", "thread", "text"], "Copy code | Reply, Reply in thread | Copy text"],
    ["a thread one may manage", ["open", "rename", "archive"], "Open | Rename, Archive"],
    ["a chat with one bot", ["open", "renameBot"], "Open | Rename…"],
    ["any other row", ["open"], "Open"],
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
