import { describe, expect, it } from "vitest";
import { docPath, docPathFromUrl } from "./doc-link";

describe("doc links", () => {
  it("puts the doc path in the URL path", () => {
    expect(docPath("harvis/docs/x.md")).toBe("/d/harvis/docs/x.md");
    expect(docPath("/a b/c?d/")).toBe("/d/a%20b/c%3Fd");
    expect(docPath("")).toBe("/d");
  });
  it("reads it back", () => {
    expect(docPathFromUrl("/d/harvis/docs/x.md")).toBe("harvis/docs/x.md");
    expect(docPathFromUrl("/d/a%20b/c%3Fd/")).toBe("a b/c?d");
    expect(docPathFromUrl("/d")).toBe("");
    expect(docPathFromUrl("/doc")).toBe("");
  });
});
