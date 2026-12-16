/**
 * ⌘K rows are one line (task 3677): the row rules in cmdk.module.css (the
 * renderer may not read files; the real layout is checked in the browser
 * lab, tests/lab.spec.ts "⌘K with 240+ chats").
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const css = readFileSync(join(import.meta.dirname, "../renderer/components/cmdk.module.css"), "utf8");

describe("⌘K rows", () => {
  it("are one line: label and hint never wrap and end in an ellipsis", () => {
    const rule = (sel: string) => {
      const m = css.match(new RegExp(`(^|\\n)${sel.replace(".", "\\.")}[^{]*\\{([^}]*)\\}`, "g"));
      return (m ?? []).join("\n");
    };
    const oneLine = rule(".label,\n.hint");
    for (const decl of ["overflow: hidden", "min-width: 0", "text-overflow: ellipsis", "white-space: nowrap"]) expect(oneLine).toContain(decl);
    expect(rule(".item")).toContain("min-width: 0");
    expect(rule(".label")).toContain("flex: 1 1 auto");
    expect(rule(".side")).toContain("max-width: 50%");
    expect(rule(".side")).toContain("min-width: 0");
    expect(rule(".side > .hint")).toContain("flex-shrink: 1");
  });
});
