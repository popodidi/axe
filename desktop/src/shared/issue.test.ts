/** The link that opens a problem report as a GitHub issue. The cases are the command line's too. */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { issueBody, issueOf, MAX_LINK, titleOf } from "./issue";

type Case = { name: string; title: string; text: [string, number]; system: string | null; errors: [string, number]; log: [string, number]; url: string; files: string[] };
const cases = JSON.parse(readFileSync(resolve(import.meta.dirname, "../../../crates/axe-core/src/telemetry/issue-cases.json"), "utf8")) as Case[];
const times = ([text, n]: [string, number]) => text.repeat(n);

describe("the link to a filled-in issue", () => {
  it.each(cases.map((c) => [c.name, c] as const))("%s", (_name, c) => {
    const p = { title: c.title, text: times(c.text), system: c.system, errors: times(c.errors), log: times(c.log) };
    const { url, files } = issueOf(p);
    expect({ url, files: files.map((f) => f.name) }).toEqual({ url: c.url, files: c.files });
    const u = new URL(url);
    expect(u.origin + u.pathname).toBe("https://github.com/popodidi/axe/issues/new");
    // Through the sign-in, which encodes it once more.
    const login = new URL("https://github.com/login");
    login.searchParams.set("return_to", url);
    expect(login.href.length).toBeLessThanOrEqual(MAX_LINK);
    // Every part arrives whole, in the link or in a file.
    const body = u.searchParams.get("body")!;
    // No block of code is left open.
    expect(body.split("\n").filter((l) => l.startsWith("```")).length % 2).toBe(0);
    expect(u.searchParams.get("title")).toBe(c.title);
    for (const [name, text] of [["what-happened.txt", p.text], ["error-messages.txt", p.errors], ["last-hour.log", p.log]]) {
      const file = files.find((f) => f.name === name);
      if (file) expect(file.text).toBe(text);
      expect(body).toContain(file ? `Too long for this text: attached as ${name}.` : text);
    }
  });

  it("has only what is in the report", () => {
    expect(issueBody({ text: "It hangs", system: null, errors: "", log: "" })).toBe("### What happened?\n\nIt hangs");
  });

  it("is named after the first line", () => {
    expect(titleOf("\n  It hangs \nMore")).toBe("It hangs");
    expect(titleOf("停".repeat(90))).toBe(`${"停".repeat(80)}…`);
  });
});
