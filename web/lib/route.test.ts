import { describe, expect, it } from "vitest";
import { canonical, routeParams, routeUrl } from "./route";
const at = (url: string) => {
  const u = new URL(url, "http://axe.test");
  return { pathname: u.pathname, search: u.search };
};
describe("route", () => {
  it("reads the view and its item from the path", () => {
    expect(routeParams(at("/tasks/12?tab=runs")).toString()).toBe("tab=runs&view=tasks&task=12");
    expect(routeParams(at("/bots/tn-cos")).get("bot")).toBe("tn-cos");
    expect(routeParams(at("/services/trader%2Ffeed")).get("service")).toBe("trader/feed");
    expect(routeParams(at("/cost?days=30")).get("view")).toBe("cost");
    // A task stacked over an item stays a query parameter.
    const p = routeParams(at("/goals/grow?task=3"));
    expect([p.get("view"), p.get("goal"), p.get("task")]).toEqual(["goals", "grow", "3"]);
  });
  it("writes each view's path and keeps the rest in the query", () => {
    const url = (q: string) => routeUrl(new URLSearchParams(q));
    expect(url("view=tasks&task=12&state=all")).toBe("/tasks/12?state=all");
    expect(url("view=bots&bot=a b&tab=board")).toBe("/bots/a%20b?tab=board");
    expect(url("view=services&service=trader/feed")).toBe("/services/trader%2Ffeed");
    expect(url("view=routines&routine=9&task=3")).toBe("/routines/9?task=3");
    expect(url("view=store&doc=a/b.md")).toBe("/store?doc=a%2Fb.md");
    expect(url("view=cost")).toBe("/cost");
  });
  it("moves legacy links to their paths", () => {
    expect(canonical(at("/?task=2287"))).toBe("/tasks/2287?state=active");
    expect(canonical(at("/?view=bots&bot=tn-cos"))).toBe("/bots/tn-cos");
    expect(canonical(at("/?bot=cos&tab=board"))).toBe("/bots/cos?tab=board");
    expect(canonical(at("/?goal=grow"))).toBe("/goals/grow");
    expect(canonical(at("/?view=cost&days=30"))).toBe("/cost?days=30");
    expect(canonical(at("/?view=overview&task=8"))).toBe("/tasks/8?state=active");
    expect(canonical(at("/"))).toBe("/tasks?state=active");
    expect(canonical(at("/bots?bot=cos"))).toBe("/bots/cos");
  });
  it("leaves a canonical URL alone", () => {
    for (const u of ["/tasks", "/tasks/12?tab=runs", "/bots/tn-cos", "/cost?days=30"])
      expect(canonical(at(u))).toBeNull();
  });
});
