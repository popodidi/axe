import { describe, expect, it } from "vitest";
import { docTitle } from "./doc-title";

describe("doc titles", () => {
  it("takes a markdown doc's frontmatter title first", () => {
    expect(docTitle("a/x.md", '---\ntitle: "Long report"\n---\n# Other\n')).toBe("Long report");
  });
  it("else its first H1, outside code and without inline marks", () => {
    const md = "Intro\n\n```\n# not a title\n```\n\n## Sub\n\n# The **brand** [guide](x.md) #\n";
    expect(docTitle("a/x.md", md)).toBe("The brand guide");
    expect(docTitle("a/x.md", "---\nstatus: draft\n---\n# Plan\n")).toBe("Plan");
  });
  it("takes an HTML doc's <title>, else its first <h1>", () => {
    expect(docTitle("r.html", "<title> Q3 &amp; Q4 </title><h1>H</h1>")).toBe("Q3 & Q4");
    expect(docTitle("r.html", "<body><h1 id=a>HTML <em>report</em></h1>")).toBe("HTML report");
  });
  it("else the file name", () => {
    expect(docTitle("notes/plain.txt", "# looks like a heading")).toBe("plain.txt");
    expect(docTitle("a/x.md", "no heading")).toBe("x.md");
    expect(docTitle("a/folder", undefined)).toBe("folder");
  });
});
