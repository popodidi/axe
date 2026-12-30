import { describe, expect, it } from "vitest";
import { frameFind } from "./frame-find";

const MARKS = { match: "#111", current: "#222", ink: "#333" };
function rig() {
  const sent: { id: number; query: string; step?: number; fresh?: boolean; at?: number }[] = [];
  const counts: unknown[] = [];
  const { find, hear, written } = frameFind((m) => sent.push(m.axeFind), () => {}, () => MARKS);
  return { sent, counts, hear, written, open: () => find.source((c) => counts.push(c)) };
}

describe("find in a stored page: what the frame sends", () => {
  it("counts once for each question, and only as an answer to it", () => {
    const { sent, counts, hear, written, open } = rig();
    hear({ axeFind: "count", id: 0, current: 1, total: 1 });
    hear({ axeFind: "ready" });
    expect(sent).toEqual([]);
    const s = open();
    hear({ axeFind: "count", id: 0, current: 1, total: 1 });
    hear({ axeFind: "ready" });
    expect(counts).toEqual([]);
    s.search("heron");
    expect(sent).toEqual([{ id: 1, query: "heron", marks: MARKS, fresh: true }]);
    hear({ axeFind: "count", id: 2, current: 7, total: 7 });
    hear({ axeFind: "count", id: 1, current: 1, total: 3 });
    hear({ axeFind: "count", id: 1, current: 9, total: 9 });
    expect(counts).toEqual([null, { current: 1, total: 3 }]);
    s.step(1);
    expect(sent.at(-1)).toMatchObject({ id: 2, query: "heron", step: 1 });
    hear({ axeFind: "count", id: 1, current: 9, total: 9 });
    hear({ axeFind: "count", id: 2, current: 2, total: 3 });
    expect(counts.at(-1)).toEqual({ current: 2, total: 3 });
    // Written anew: the same words at the same match, without a word about it to the field.
    const before = sent.length;
    hear({ axeFind: "ready" });
    expect(sent).toHaveLength(before);
    written();
    for (let i = 0; i < 5; i++) hear({ axeFind: "ready" });
    expect(sent).toHaveLength(before + 1);
    expect(sent.at(-1)).toMatchObject({ id: 3, query: "heron", at: 1 });
    expect(counts).toHaveLength(3);
    s.close(true);
    expect(sent.at(-1)).toMatchObject({ query: "" });
    const asked = sent.length;
    for (const id of [3, 4, 5]) hear({ axeFind: "count", id, current: 1, total: 1 });
    hear({ axeFind: "ready" });
    expect(counts).toHaveLength(3);
    expect(sent).toHaveLength(asked);
  });

  it("asks again as for the first time when the page was not there yet", () => {
    const { sent, written, hear, open } = rig();
    written();
    open().search("heron");
    hear({ axeFind: "ready" });
    expect(sent.at(-1)).toMatchObject({ id: 2, query: "heron", fresh: true });
    expect(sent.at(-1)).not.toHaveProperty("at");
  });

  it("takes two whole numbers that fit together, and nothing else", () => {
    const { counts, hear, open } = rig();
    open().search("x");
    const bad = [-1, 1.5, NaN, Infinity, "1", "<b>1</b>", null, undefined, {}, [1], 2 ** 60];
    for (const v of bad) {
      hear({ axeFind: "count", id: 1, current: 1, total: v });
      hear({ axeFind: "count", id: 1, current: v, total: 5 });
    }
    for (const m of [null, undefined, 3, "count", [], { axeFind: { query: "y" } }, { axeFind: "search", query: "y" }, { axeFind: "count", id: "1", current: 1, total: 1 }, { axeFind: "count", id: 1, current: 6, total: 5 }, { axeFind: "count", id: 1, current: 0, total: 5 }]) hear(m);
    expect(counts).toEqual([null]);
    hear({ axeFind: "count", id: 1, current: 0, total: 0 });
    expect(counts).toEqual([null, { current: 0, total: 0 }]);
  });
});
