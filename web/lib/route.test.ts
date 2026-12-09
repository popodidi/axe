import { describe, expect, it } from "vitest";
import { canonical, navigate, routeParams, routeUrl } from "./route";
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
  it("lands the former Runtimes view on its Settings section (task 3031)", () => {
    expect(canonical(at("/runtimes"))).toBe("/settings?section=runtimes");
    expect(canonical(at("/runtimes?server=http://x"))).toBe("/settings?server=http%3A%2F%2Fx&section=runtimes");
    expect(canonical(at("/?view=runtimes"))).toBe("/settings?section=runtimes");
    expect(canonical(at("/settings?section=runtimes"))).toBeNull();
    const q = navigate(routeParams(at("/bots/cos?tab=settings")), { view: "runtimes", bot: null });
    expect(routeUrl(q)).toBe("/settings?section=runtimes");
  });
  it("leaves a canonical URL alone", () => {
    for (const u of ["/tasks", "/tasks/12?tab=runs", "/bots/tn-cos", "/cost?days=30"])
      expect(canonical(at(u))).toBeNull();
  });
  it("keeps only the parameters a view owns", () => {
    const url = (q: string) => routeUrl(new URLSearchParams(q));
    expect(url("view=tasks&foo=1&range=bad&state=done")).toBe("/tasks?state=done");
    expect(url("view=node&range=30d&days=30&q=x")).toBe("/node?range=30d");
    expect(url("view=cost&days=30&range=30d&cost_bot=cos")).toBe("/cost?days=30&cost_bot=cos");
    expect(url("view=bots&bot=cos&state=all&server=http://s")).toBe(
      "/bots/cos?server=http%3A%2F%2Fs",
    );
    expect(canonical(at("/tasks?foo=1&range=bad"))).toBe("/tasks");
    expect(canonical(at("/cost?range=30d&days=30"))).toBe("/cost?days=30");
  });
  it("switching views keeps only the shared parameters", () => {
    const from = routeParams(at("/cost?days=30&project=axe&server=http://s"));
    expect(routeUrl(navigate(from, { view: "tasks" }))).toBe("/tasks?server=http%3A%2F%2Fs");
    const tasks = routeParams(at("/tasks/12?q=x&project=axe&tab=runs"));
    expect(routeUrl(navigate(tasks, { view: "bots", bot: "tn-cos" }))).toBe("/bots/tn-cos");
    // The same view keeps its state.
    expect(routeUrl(navigate(tasks, { view: "tasks", task: null, tab: null }))).toBe(
      "/tasks?q=x&project=axe",
    );
    expect(routeUrl(navigate(tasks, { page: "2" }))).toBe("/tasks/12?q=x&project=axe&tab=runs&page=2");
  });
});
