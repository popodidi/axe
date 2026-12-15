import { expect, test } from "vitest";
import { artifactReference, storeDoc } from "./artifact-reference";
test("URL labels never invent titles or trust lookalike hosts", () => {
  expect(artifactReference("https://github.com/org/repo/pull/779").name).toBe(
    "PR #779 · org/repo",
  );
  expect(
    artifactReference("https://github.com.evil.test/org/repo/pull/779").type,
  ).toBe("Link");
  expect(artifactReference("https://example.com/a%20report.png").name).toBe(
    "a report.png",
  );
  expect(artifactReference("https://example.com/%FF.png").name).toBe("%FF.png");
  expect(
    artifactReference("https://team.larksuite.com/record/rec123").name,
  ).toBe("Lark record rec123");
  expect(
    artifactReference("https://team.larksuite.com/base/synthetic?record=rec123")
      .name,
  ).toBe("Lark record rec123");
  for (const value of [
    "javascript:alert(1)",
    "/local/report.png",
    "",
    "not a URL",
  ]) {
    expect(artifactReference(value).href).toBeUndefined();
    expect(artifactReference(value).type).toBe("Reference");
  }
});

test("doc links on this server, relative or typed, name a store doc", () => {
  const origin = "http://axe.test";
  const d = artifactReference("http://axe.test/d/harvis/docs/decisions/a%20b.md", origin);
  expect(d).toMatchObject({
    type: "Doc",
    name: "harvis/docs/decisions/a b.md",
    doc: "harvis/docs/decisions/a b.md",
    source: "axe.test",
    href: "http://axe.test/d/harvis/docs/decisions/a%20b.md",
  });
  expect(storeDoc("http://axe.test/doc?path=c%2Fd.md&server=x", origin)).toBe("c/d.md");
  expect(storeDoc("/d/c/d.md#top")).toBe("c/d.md");
  expect(storeDoc("/doc?path=c/d.md")).toBe("c/d.md");
  expect(storeDoc("doc:c/d.md")).toBe("c/d.md");
  expect(artifactReference("doc:c/d.md", origin).href).toBe("http://axe.test/d/c/d.md");
  // Another host's doc link, a protocol-relative one, a bare path and
  // non-doc pages are not this store's docs.
  for (const v of [
    "https://other.example/d/c/d.md",
    "//other.example/d/c/d.md",
    "c/d.md",
    "http://axe.test/d",
    "http://axe.test/tasks/4",
    "http://axe.test/doc",
  ])
    expect(storeDoc(v, origin)).toBe("");
  expect(artifactReference("https://other.example/d/c/d.md", origin).type).toBe("File");
  expect(artifactReference("http://axe.test/d/c/d.md").type).toBe("File");
});
