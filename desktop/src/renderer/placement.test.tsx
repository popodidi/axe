// @vitest-environment jsdom
/**
 * Two-stage placement on the real App and MockApi (task 4143; store doc
 * harvis/docs/decisions/axe-multi-node-affinity-dispatch.md §2.4, §6.2),
 * read-only: a bot allowed on two nodes shows the nodes its next wake tries
 * in the status line (`mac offline → vm live now`, the generated id named by
 * its host); a bot on one node shows nothing (single-node parity); the
 * placement is read from `getPlacement` and has no controls.
 */
import { within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { MockApi } from "../test/mock-api";
import { eventually, mountApp } from "../test/render";

const VM = "6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b";

function twoNodes() {
  const api = new MockApi();
  api.nodes = [
    { name: "mac", state: "active", connected: false, host: "mac" },
    { name: VM, state: "active", connected: true, host: "vm" },
  ];
  api.bots = api.bots.map((b) => (b.name === "cos" ? { ...b, allowed_nodes: ["node:mac", `node:${VM}`] } : { ...b, allowed_nodes: ["node:mac"] }));
  api.placements.set("bot:cos", {
    layers: [],
    stage1: {
      allowed: ["node:mac", `node:${VM}`],
      candidates: [
        { node: "node:mac", state: "offline", mode: "push", healthy: null },
        { node: `node:${VM}`, state: "live", mode: "push", healthy: true },
      ],
      held: false,
      chosen: `node:${VM}`,
    },
  });
  return api;
}

describe("bot placement in the status line", () => {
  it("shows the nodes a multi-node bot's next wake tries, the one it picks now marked", async () => {
    const api = twoNodes();
    mountApp(api);
    await eventually(() => expect(document.querySelector('[data-testid="bot-placement"]')).toBeTruthy());
    const line = document.querySelector<HTMLElement>('[data-testid="bot-placement"]')!;
    const chain = within(line).getByRole("list", { name: "cos's next wake tries" });
    expect(within(chain).getAllByRole("listitem").map((li) => li.textContent)).toEqual(["macoffline", "vmlivenow"]);
    expect(chain.querySelector('[aria-current="true"]')?.getAttribute("data-node")).toBe(VM);
    expect(line.textContent).not.toContain(VM);
    expect(within(line).queryAllByRole("button")).toHaveLength(0);
    expect(api.calls.some((c) => c.method === "getPlacement" && JSON.stringify(c.args) === JSON.stringify([{ bot: "cos" }]))).toBe(true);
  });

  it("shows nothing for a bot on one node and asks nothing", async () => {
    const api = new MockApi();
    mountApp(api);
    await eventually(() => expect(document.querySelector('[data-testid="bot-status"]')).toBeTruthy());
    expect(document.querySelector('[data-testid="bot-placement"]')).toBeNull();
    expect(api.calls.filter((c) => c.method === "getPlacement")).toHaveLength(0);
  });
});
