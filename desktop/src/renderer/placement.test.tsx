// @vitest-environment jsdom
/**
 * Placement on the real App and MockApi, read-only: a bot allowed on two
 * nodes shows the (node, runtime) tuple its next wake goes to in the status
 * line (`vm/claude-1 live now`, the generated id named by its host), the
 * first when none is chosen; hover or keyboard focus shows every tuple it
 * tries in order with its state (task 4334); a bot on one node shows nothing
 * (single-node parity); the placement is read from `getPlacement` and has no
 * controls.
 */
import { placementFrom } from "@axe-os/ui";
import { act, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { MockApi } from "../test/mock-api";
import { eventually, mountApp } from "../test/render";

const VM = "6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b";

function twoNodes(chosen: string | null = `${VM}/claude-1`) {
  const api = new MockApi();
  api.nodes = [
    { name: "mac", state: "active", connected: false, host: "mac" },
    { name: VM, state: "active", connected: true, host: "vm" },
  ];
  api.bots = api.bots.map((b) => (b.name === "cos" ? { ...b, allowed_nodes: ["node:mac", `node:${VM}`] } : { ...b, allowed_nodes: ["node:mac"] }));
  api.placements.set("bot:cos", {
    layers: [],
    plan: { allowed: ["node:mac", `node:${VM}`], held: false, source: "rule:3 (bot=cos)" },
    tuples: [
      { tuple: "mac/claude-1", node: "node:mac", runtime: "claude-1", entry: "claude-code", status: "offline", chosen: false },
      { tuple: `${VM}/claude-1`, node: `node:${VM}`, runtime: "claude-1", entry: "claude-code", status: "live", chosen: chosen === `${VM}/claude-1` },
      { tuple: `${VM}/codex-1`, node: `node:${VM}`, runtime: "codex-1", entry: "codex", status: "out", why: "limited", chosen: false },
      { tuple: "mac/codex-1", node: "node:mac", runtime: "codex-1", entry: "codex", status: "offline", draining: true, chosen: false },
    ],
    chosen,
  });
  return api;
}

describe("bot placement in the status line", () => {
  const FULL = ["mac/claude-1offline", "vm/claude-1livenow", "vm/codex-1out: limited", "mac/codex-1draining"];

  it("shows only the tuple a multi-node bot's next wake picks; focus shows the whole chain in order", async () => {
    const api = twoNodes();
    mountApp(api);
    await eventually(() => expect(document.querySelector('[data-testid="bot-placement"]')).toBeTruthy());
    const line = document.querySelector<HTMLElement>('[data-testid="bot-placement"]')!;
    const inline = within(line).getByRole("list", { name: "cos's next wake" });
    expect(within(inline).getAllByRole("listitem").map((li) => li.textContent)).toEqual(["vm/claude-1livenow"]);
    expect(inline.querySelector('[aria-current="true"]')?.getAttribute("data-node")).toBe(`${VM}/claude-1`);
    expect(line.textContent).toBe("onvm/claude-1livenow");
    expect(within(line).queryAllByRole("button")).toHaveLength(0);
    expect(screen.queryByRole("tooltip")).toBeNull();
    // Focus opens the card at once.
    const now = within(line).getByTestId("bot-placement-now");
    act(() => now.focus());
    await eventually(() => expect(screen.queryByRole("tooltip")).toBeTruthy());
    const card = screen.getByRole("tooltip");
    const chain = within(card).getByRole("list", { name: "cos's next wake tries" });
    expect(within(chain).getAllByRole("listitem").map((li) => li.textContent)).toEqual(FULL);
    expect(chain.querySelector('[aria-current="true"]')?.getAttribute("data-node")).toBe(`${VM}/claude-1`);
    expect(card.textContent).not.toContain(VM);
    expect(api.calls.some((c) => c.method === "getPlacement" && JSON.stringify(c.args) === JSON.stringify([{ bot: "cos" }]))).toBe(true);
  });

  it("shows the first tuple when none is chosen, the whole chain on hover", async () => {
    mountApp(twoNodes(null));
    await eventually(() => expect(screen.queryByTestId("bot-placement-now")).toBeTruthy());
    const now = screen.getByTestId("bot-placement-now");
    expect(now.textContent).toBe("onmac/claude-1offline");
    expect(now.querySelector("[aria-current]")).toBeNull();
    await userEvent.hover(now);
    await eventually(() => expect(screen.queryByRole("tooltip")).toBeTruthy());
    const card = screen.getByRole("tooltip");
    expect(within(card).getAllByRole("listitem").map((li) => li.textContent)).toEqual(FULL.map((t) => t.replace(/now$/, "")));
  });

  it("follows a node change with one read of the node list, and a sample with none", async () => {
    const api = twoNodes();
    mountApp(api);
    await eventually(() => expect(screen.queryByTestId("bot-placement-now")?.textContent).toBe("onvm/claude-1livenow"));
    const reads = () => api.calls.filter((c) => c.method === "listNodes").length;
    const before = reads();
    act(() => api.emit({ type: "topics_changed", seq: 1, topics: ["node_samples"] }));
    api.nodes = api.nodes.map((n) => ({ ...n, connected: n.name === "mac" }));
    const placement = placementFrom(api.placements.get("bot:cos"))!;
    api.placements.set("bot:cos", {
      ...placement,
      tuples: placement.tuples.map((x) => (x.node === "node:mac" ? { ...x, status: "live", chosen: x.tuple === "mac/claude-1" } : { ...x, status: "offline", chosen: false })),
      chosen: "mac/claude-1",
    });
    act(() => {
      for (const seq of [2, 3, 4]) api.emit({ type: "topics_changed", seq, topics: ["node"] });
    });
    await eventually(() => expect(screen.getByTestId("bot-placement-now").textContent).toBe("onmac/claude-1livenow"));
    expect(reads()).toBe(before + 1);
  });

  it("shows nothing for a bot on one node and asks nothing", async () => {
    const api = new MockApi();
    mountApp(api);
    await eventually(() => expect(document.querySelector('[data-testid="bot-status"]')).toBeTruthy());
    expect(document.querySelector('[data-testid="bot-placement"]')).toBeNull();
    expect(api.calls.filter((c) => c.method === "getPlacement")).toHaveLength(0);
  });
});
