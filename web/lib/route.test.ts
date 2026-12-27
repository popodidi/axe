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
    expect(routeParams(at("/stats/cost?days=30")).get("section")).toBe("cost");
    expect(routeParams(at("/tunnels/k3x9q2m7pa")).get("tunnel")).toBe("k3x9q2m7pa");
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
    expect(url("view=tunnels&tunnel=k3x9q2m7pa&q=web&state=all")).toBe("/tunnels/k3x9q2m7pa?q=web");
    expect(url("view=store&doc=a/b.md")).toBe("/store?doc=a%2Fb.md");
    expect(url("view=stats&section=cost")).toBe("/stats/cost");
    expect(url("view=stats&section=delivery")).toBe("/stats");
  });
  it("moves the root and an item in the query to their paths", () => {
    expect(canonical(at("/"))).toBe("/tasks?state=active");
    expect(canonical(at("/?task=2287"))).toBe("/tasks/2287?state=active");
    expect(canonical(at("/bots?bot=cos"))).toBe("/bots/cos");
  });
  it("opens Settings' Runtimes section for /runtimes (Desktop 0.16)", () => {
    expect(canonical(at("/runtimes?server=http://x"))).toBe("/settings?server=http%3A%2F%2Fx&section=runtimes");
    expect(canonical(at("/settings?section=runtimes"))).toBeNull();
  });
  it("leaves a canonical URL alone", () => {
    for (const u of ["/tasks", "/tasks/12?tab=runs", "/bots/tn-cos", "/stats/cost?days=30", "/stats?days=30"])
      expect(canonical(at(u))).toBeNull();
  });
  it("keeps only the parameters a view owns", () => {
    const url = (q: string) => routeUrl(new URLSearchParams(q));
    expect(url("view=tasks&foo=1&range=bad&state=done")).toBe("/tasks?state=done");
    expect(url("view=stats&section=node&range=30d&days=30&q=x")).toBe("/stats/node?range=30d");
    expect(url("view=stats&section=cost&days=30&range=30d&cost_bot=cos")).toBe("/stats/cost?days=30&cost_bot=cos");
    expect(url("view=stats&days=30&range=30d&abot=x")).toBe("/stats?days=30");
    expect(url("view=bots&bot=cos&state=all&server=http://s")).toBe(
      "/bots/cos?server=http%3A%2F%2Fs",
    );
    expect(canonical(at("/tasks?foo=1&range=bad"))).toBe("/tasks");
    expect(canonical(at("/stats/cost?range=30d&days=30"))).toBe("/stats/cost?days=30");
  });
  it("switching views keeps only the shared parameters", () => {
    const from = routeParams(at("/stats/cost?days=30&label=axe&server=http://s"));
    expect(routeUrl(navigate(from, { view: "tasks" }))).toBe("/tasks?server=http%3A%2F%2Fs");
    const tasks = routeParams(at("/tasks/12?q=x&label=axe&tab=runs"));
    expect(routeUrl(navigate(tasks, { view: "bots", bot: "tn-cos" }))).toBe("/bots/tn-cos");
    // The same view keeps its state.
    expect(routeUrl(navigate(tasks, { view: "tasks", task: null, tab: null }))).toBe(
      "/tasks?q=x&label=axe",
    );
    expect(routeUrl(navigate(tasks, { page: "2" }))).toBe("/tasks/12?q=x&label=axe&tab=runs&page=2");
  });
  it("switching Stats tabs keeps only the shared parameters", () => {
    // Another Stats tab starts clean; the same tab keeps its state.
    const cost = routeParams(at("/stats/cost?days=30&server=http://s"));
    expect(routeUrl(navigate(cost, { section: "attention" }))).toBe("/stats/attention?server=http%3A%2F%2Fs");
    expect(routeUrl(navigate(cost, { section: null }))).toBe("/stats?server=http%3A%2F%2Fs");
    expect(routeUrl(navigate(cost, { section: "cost", breakdown: "bot" }))).toBe(
      "/stats/cost?days=30&server=http%3A%2F%2Fs&breakdown=bot",
    );
    const stats = routeParams(at("/stats?days=30"));
    expect(routeUrl(navigate(stats, { view: "stats", section: null }))).toBe("/stats?days=30");
  });
});
