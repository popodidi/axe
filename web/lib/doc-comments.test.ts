import { describe, expect, it } from "vitest";
import {
  askNote,
  authorLabel,
  commentKey,
  findQuote,
  inTab,
  keyAt,
  keyIndex,
  openCount,
  placementNote,
  quoteAt,
  sectionSpan,
  suggestedBot,
  type DocComment,
} from "./doc-comments";

const comment = (over: Partial<DocComment>): DocComment => ({
  id: 1,
  path: "notes/a.md",
  version: "0123456789abcdef",
  kind: "line",
  anchor: { quote: "first cut" },
  body: "Why?",
  author: "owner",
  created_at: "2026-12-14T10:00:00Z",
  state: "open",
  updated_at: "2026-12-14T10:00:00Z",
  replies: [],
  placement: { status: "anchored", version: "0123456789abcdef" },
  ...over,
});

describe("doc comment anchoring", () => {
  it("keys text as the server does", () => {
    // crates/axe-core/src/doc_comment.rs keys_and_slugs_match_the_dashboard
    expect(commentKey("  a **b**\n\t `c_d` ")).toBe("a b cd");
  });

  it("prefers the occurrence in its section, then by context", () => {
    const text = "A fix it now B please fix it today";
    expect(findQuote(text, "fix it", "please ", " today")).toBe(text.lastIndexOf("fix it"));
    expect(findQuote(text, "fix it", "", "", [0, 12])).toBe(2);
    expect(findQuote(text, "gone", "", "")).toBe(-1);
  });

  it("maps key characters back to text pieces across blocks", () => {
    const { key, map } = keyIndex(["We ship the ", "first", " cut.", "Then"], [true, false, false, true]);
    expect(key).toBe("We ship the first cut. Then");
    expect(map[key.indexOf("first")]).toEqual([1, 0]);
    expect(keyAt(map, [2, 1])).toBe(key.indexOf("cut"));
    const q = quoteAt(key, key.indexOf("first"), key.indexOf("first") + "first cut".length);
    expect(q).toEqual({ quote: "first cut", prefix: "We ship the ", suffix: ". Then" });
    expect(sectionSpan([0, 10, 20], 10, 30)).toEqual([10, 20]);
    expect(sectionSpan([0, 10], 10, 30)).toEqual([10, 30]);
  });
});

describe("doc comment threads", () => {
  it("sorts threads into tabs and counts the open ones", () => {
    const list = [comment({}), comment({ id: 2, state: "stale" }), comment({ id: 3, state: "resolved" })];
    expect(list.filter((c) => inTab(c, "Open")).map((c) => c.id)).toEqual([1, 2]);
    expect(list.filter((c) => inTab(c, "Resolved")).map((c) => c.id)).toEqual([3]);
    expect(list.filter((c) => inTab(c, "All"))).toHaveLength(3);
    expect(openCount(list)).toBe(2);
  });

  it("says where an inline comment went, quietly", () => {
    expect(placementNote(comment({}))).toBe("");
    expect(
      placementNote(comment({ placement: { status: "changed", version: "x" } })),
    ).toBe("Original text changed · version 0123456");
    expect(placementNote(comment({ placement: { status: "stale", version: "x" } }))).toBe(
      "Outdated · left on version 0123456",
    );
    expect(
      placementNote(comment({ kind: "general", placement: { status: "stale", version: "x" } })),
    ).toBe("");
    expect(authorLabel("bot:ops")).toBe("ops");
    expect(authorLabel("owner")).toBe("owner");
  });
});

describe("Ask a bot", () => {
  it("prefills the same note as the server", () => {
    // crates/axe-core/src/doc_comment.rs ask_note_names_the_comments_and_the_commands
    expect(askNote("notes/a.md", [1, 2], "http://axe/d/notes/a.md")).toBe(
      "Please handle the open comments on doc notes/a.md (2 open: #1, #2).\n" +
        "Read them: axe doc comment list notes/a.md\n" +
        "Put the content in the doc (axe doc set); reply in one short line (done / changed in section X): " +
        'axe doc comment reply <id> --body "..." or resolve <id> --note "...";' +
        " acks and results go where I get notified (Telegram if paired), not the threads.\n" +
        "Page: http://axe/d/notes/a.md",
    );
    expect(askNote("x.md", [], "")).not.toContain("Page:");
  });

  it("suggests only a live bot that wrote the latest version", () => {
    expect(suggestedBot("bot:writer", ["writer", "ops"])).toBe("writer");
    expect(suggestedBot("bot:gone", ["writer"])).toBe("");
    expect(suggestedBot("owner", ["writer"])).toBe("");
    expect(suggestedBot(undefined, ["writer"])).toBe("");
  });
});
