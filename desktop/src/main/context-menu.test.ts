import { describe, expect, it, vi } from "vitest";
import { chooser, textItems } from "./context-menu";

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

describe("chooser", () => {
  it.each(["click first", "close first"])("answers what was picked, %s", async (order) => {
    const pick = chooser((items, closed) => {
      const click = items[2]!.click as () => void;
      for (const f of order === "click first" ? [click, closed] : [closed, click]) f();
    }, 5);
    expect(await pick([{ id: "open", label: "Open" }, null, { id: "copy", label: "Copy link" }])).toBe("copy");
  });

  it("answers null when the menu closes with nothing picked", async () => {
    expect(await chooser((_items, closed) => closed(), 5)([{ id: "open", label: "Open" }])).toBeNull();
  });
});
