import { describe, expect, it } from "vitest";
import { labelsOf, matchesScope, NO_OWNER, scopeChoices, scopeOf } from "./scope";

const p = (q: string) => new URLSearchParams(q);

describe("scope filters", () => {
  it("counts the project as the first label, each label once", () => {
    expect(labelsOf(["web", "axe", ""], "axe")).toEqual(["axe", "web"]);
    expect(labelsOf(undefined, "")).toEqual([]);
  });

  it("matches owner (none = no owner) and label", () => {
    const owned = scopeOf("bot:ops", ["axe", "web"]);
    const bare = scopeOf(null, []);
    expect(matchesScope(owned, p(""))).toBe(true);
    expect(matchesScope(owned, p("owner=bot:ops&label=web"))).toBe(true);
    expect(matchesScope(owned, p("owner=bot:x"))).toBe(false);
    expect(matchesScope(owned, p("label=ops"))).toBe(false);
    expect(matchesScope(owned, p(`owner=${NO_OWNER}`))).toBe(false);
    expect(matchesScope(bare, p(`owner=${NO_OWNER}`))).toBe(true);
    // Several owners (a goal's bots): any of them.
    expect(matchesScope({ owners: ["bot:a", "bot:b"], labels: [] }, p("owner=bot:b"))).toBe(true);
  });

  it("lists choices, none for unowned items, and keeps the current value", () => {
    const items = [scopeOf("bot:ops", ["b", "a"]), scopeOf(null, ["a"])];
    expect(scopeChoices(items, "owner")).toEqual(["bot:ops", NO_OWNER]);
    expect(scopeChoices(items, "label", "gone")).toEqual(["a", "b", "gone"]);
  });
});
