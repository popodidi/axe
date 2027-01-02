import type { PinSize } from "@axe-os/api-types";
import { describe, expect, it } from "vitest";
import type { Block } from "./blocks";
import { PIN_SIZES } from "./pins";
import { TILE_GAP, TILE_LINE, TILE_ROOM, tileParts, type TilePart } from "./tile";
import { widgetSamples } from "./widget-sample";

const said = (p: TilePart): string => {
  switch (p.type) {
    case "stats":
      return p.items.map((i) => `${i.value ?? "–"} ${i.label}`).join(", ");
    case "row":
      return `${p.title}: ${p.end}`;
    case "bar":
      return `${p.bar.label} ${p.bar.text}`;
    case "heading":
      return `# ${p.text}`;
    case "text":
      return p.failed ? `! ${p.text}` : p.text;
    case "loading":
      return "…";
    case "trend":
      return `line ${p.height}`;
    case "picture":
      return `picture ${p.height}`;
    case "log":
      return p.lines.join(" / ");
  }
};
const show = (name: string, size: PinSize) => tileParts(widgetSamples.find((w) => w.name === name)!.blocks, size).map(said);
const list = (n: number): Block => ({ type: "list", label: "Rows", rows: Array.from({ length: n }, (_, i) => ({ key: `${i}`, mark: { tone: "ok" }, state: "Up", title: `row ${i}` })) });
const row = (i: number) => `row ${i}: Up`;

describe("what a tile shows", () => {
  it("the first number when small, all of them when wide, and rows under them when large", () => {
    expect(show("tasks", "small")).toEqual(["2 In progress"]);
    expect(show("tasks", "2x1")).toEqual(["2 In progress, 1 Escalated"]);
    expect(show("tasks", "2x2")).toEqual([
      "2 In progress, 1 Escalated",
      "Release 4.2: 3m ago",
      "Speed up the booking calendar: 6m ago",
      "Offline map for instructors: 21m ago",
      "Calendar sync drops the last day: 1h ago",
    ]);
    expect(show("tasks", "wide")).toEqual(["2 In progress, 1 Escalated, 1 Waiting, 1 Pending"]);
    expect(show("tasks", "large")).toEqual([
      "2 In progress, 1 Escalated, 1 Waiting, 1 Pending",
      "Release 4.2: 3m ago",
      "Speed up the booking calendar: 6m ago",
      "Offline map for instructors: 21m ago",
      "Calendar sync drops the last day: 1h ago",
    ]);
  });

  it("a card as one row, under its heading", () => {
    expect(show("fleet", "large")).toEqual(["1/2 Nodes online, 3 Running, 1/2 Runtimes, 1 Need a look", "# Nodes", "office-mini: CPU 26%", "old-laptop: Offline"]);
  });

  it("as many whole rows as fit, and no heading with nothing under it", () => {
    expect(tileParts([list(9)], "small").map(said)).toEqual([row(0)]);
    expect(tileParts([list(9)], "wide").map(said)).toEqual([row(0), row(1)]);
    expect(tileParts([list(9)], "large").map(said)).toEqual([0, 1, 2, 3, 4, 5].map(row));
    const five = [list(5), { type: "section", title: "More", blocks: [list(1)] } as Block];
    expect(tileParts(five, "large").map(said)).toEqual([0, 1, 2, 3, 4].map(row));
  });

  it("nothing to press: no filters or buttons", () => {
    const blocks: Block[] = [
      { type: "filters", items: [{ kind: "search", key: "q", label: "Search", value: "", placeholder: "Search" }] },
      { type: "notice", kind: "error", text: "Unable to load tasks: 403", action: { label: "Retry", action: { reload: "tasks" } } },
    ];
    expect(tileParts(blocks, "wide").map(said)).toEqual(["! Unable to load tasks: 403"]);
  });

  it("stops at what does not fit instead of showing something less important", () => {
    const blocks: Block[] = [{ type: "stats", label: "S", items: [{ label: "A", value: 1, mark: { tone: "ok" } }] }, { type: "text", text: "short" }];
    expect(tileParts(blocks, "wide").map(said)).toEqual(["1 A"]);
  });

  it("never more than its room, for every widget", () => {
    for (const { blocks } of widgetSamples)
      for (const size of PIN_SIZES) {
        const parts = tileParts(blocks, size);
        expect(parts.length).toBeGreaterThan(0);
        const used = parts.reduce((n, p, i) => n + (p.type === "loading" ? TILE_LINE.text : p.type === "text" ? TILE_LINE.text * p.lines : p.type === "log" ? TILE_LINE.log * p.lines.length : "height" in p ? p.height : TILE_LINE[p.type]) + (parts[i - 1]?.type === "stats" ? TILE_GAP : 0), 0);
        expect(used).toBeLessThanOrEqual(TILE_ROOM[size]);
        expect(parts.at(-1)!.type).not.toBe("heading");
      }
  });
});
