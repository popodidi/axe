// @vitest-environment jsdom
import { cleanup, fireEvent, renderHook, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NodeMetricsSnapshot, NodesListSnapshot, RuntimesListSnapshot, ViewSpec } from "@axe-os/data-hub";
import type { NodeSample, NodeSeries, RuntimeReport } from "@axe-os/api-types";
import { mountOverview } from "../../../test/overview-host";
import { fleet, nodeLoad, nodeRuns, nodeStatus, nodeTitle, runtimeStatus } from "@axe-os/client-core";
import { DescribedWidget } from "../described-widget";
import { useSettingsRequest } from "../../settings-request";

afterEach(cleanup);

const GIB = 2 ** 30;

function sample(over: Partial<NodeSample> = {}): NodeSample {
  return {
    at: 1_000,
    cpu_percent: 42,
    cpu_cores: 8,
    cpu_used_cores: 3.36,
    mem_used_bytes: 12 * GIB,
    mem_total_bytes: 32 * GIB,
    load1: 1.2,
    load5: 1,
    load15: 0.9,
    disk_free_bytes: 50 * GIB,
    disk_total_bytes: 500 * GIB,
    disk_path: "/",
    runs: { task: { "bot:axe-os": 2 }, bot: { cos: 1 }, service: { cos: 3 }, scheduled: {} },
    node_version: "0.21.0 (abcdef123456)",
    cli_version: null,
    net_rx_bytes_per_second: null,
    net_tx_bytes_per_second: null,
    ...over,
  };
}

const series = (node: string, current: NodeSample | null) => ({ node, range: "1h", current, points: [] }) as unknown as NodeSeries;

function runtime(name: string, over: Partial<RuntimeReport> = {}): RuntimeReport {
  return { name, harness: "claude-code", state: "ok", pending: false, healthy: true, never_logged_in: false, last_failure: null, logins: [], login_providers: [], quota: null, in_use: 0, until: null, ...over };
}

const NODES = [
  { name: "9bdededb-0000-4000-8000-000000000001", state: "active", connected: true, host: "workshop" },
  { name: "macbook", state: "draining", connected: true },
  { name: "old-box", state: "active", connected: false },
];
const RUNTIMES = [
  runtime("claude-1"),
  runtime("codex-1", { harness: "codex", state: "limited" }),
  runtime("claude-2", { state: "needs_login", never_logged_in: true, last_failure: { class: "auth", message: "token expired", at: 1 } }),
];

/** `macbook` signs in on its own: a runtime of the same name, in another state. */
const MACBOOK = [runtime("claude-1", { display_name: "Claude team@example.com", state: "limited" }), runtime("codex-1", { harness: "codex" })];
const UUID = NODES[0]!.name;

function setup(opts: { nodesError?: string; nodes?: typeof NODES; failing?: string } = {}) {
  return mountOverview("axe.fleet", (p) => <DescribedWidget entry={fleet} {...p} />, (spec: ViewSpec) => {
    if (spec.kind === "nodes.list") {
      const snap: NodesListSnapshot = opts.nodesError
        ? { kind: "nodes.list", status: "error", nodes: [], error: opts.nodesError }
        : { kind: "nodes.list", status: "ready", nodes: opts.nodes ?? NODES, error: null };
      return snap;
    }
    if (spec.kind === "runtimes.list") {
      if (opts.failing && spec.node === opts.failing) return { ...spec, status: "error", view: null, error: "503" } satisfies RuntimesListSnapshot;
      const snap: RuntimesListSnapshot = {
        ...spec,
        status: "ready",
        view: { runtimes: spec.node === "macbook" ? MACBOOK : RUNTIMES, harnesses: [], not_installed: [], clis: {}, failed_logins: {} },
        error: null,
      };
      return snap;
    }
    if (spec.kind === "node.metrics") {
      const cur = spec.node === "old-box" ? null : spec.node === "macbook" ? sample({ cpu_percent: 91, runs: { task: {}, bot: {}, service: {}, scheduled: {} } }) : sample();
      const snap: NodeMetricsSnapshot = { ...spec, status: "ready", series: series(spec.node ?? "", cur), error: null };
      return snap;
    }
    return undefined;
  });
}

describe("axe.fleet preset", () => {
  it("reads node and runtime states, load and runs", () => {
    expect(nodeStatus(NODES[0]!)).toEqual({ word: "Online", tone: "ok" });
    expect(nodeStatus(NODES[1]!)).toEqual({ word: "Draining", tone: "warn" });
    expect(nodeStatus(NODES[2]!)).toEqual({ word: "Offline", tone: "failed" });
    expect(nodeTitle(NODES[0]!)).toBe("workshop");
    expect(runtimeStatus(RUNTIMES[1]!)).toEqual({ word: "Rate limited", tone: "warn" });
    expect(runtimeStatus(RUNTIMES[2]!)).toEqual({ word: "Not logged in", tone: "failed" });
    expect(nodeRuns(sample())).toEqual({ task: 2, bot: 1, service: 3 });
    expect(nodeLoad(sample()).map((m) => [m.label, Math.round(m.pct!), m.detail])).toEqual([
      ["CPU", 42, "3.4 of 8 cores"],
      ["Memory", 38, "12 of 32 GiB"],
      ["Disk", 90, "450 of 500 GiB"],
    ]);
  });

  it("shows a card per node with its status, load bars and runs, then the runtimes", () => {
    const { paneId, setTitle, specs } = setup();
    expect(screen.getByTestId(`fleet-strip-${paneId}`).textContent).toBe("Nodes online2/3Running3Runtimes2/5Need a look3");
    const vm = screen.getByTestId("fleet-node-9bdededb-0000-4000-8000-000000000001");
    expect(vm.textContent).toContain("workshop");
    expect(vm.textContent).toContain("Online");
    expect(vm.textContent).toContain("0.21.0");
    expect(vm.textContent).toContain("2 task runs · 1 bot run · 3 services");
    const bars = vm.querySelectorAll('[role="meter"]');
    expect([...bars].map((b) => b.getAttribute("aria-valuenow"))).toEqual(["42", "38", "90"]);
    // The disk bar past 85% reads in the warning tone; the bars carry widths, never edges.
    expect(vm.querySelectorAll("[data-high]")).toHaveLength(1);
    expect(screen.getByTestId("fleet-node-macbook").textContent).toContain("Draining");
    expect(screen.getByTestId("fleet-node-old-box").textContent).toContain("No recent sample");
    expect(screen.getByTestId(`fleet-runtime-${UUID}-claude-2`).textContent).toContain("Not logged in");
    expect(screen.getByTestId(`fleet-runtime-${UUID}-claude-2`).textContent).toContain("token expired");
    expect(screen.getByTestId(`fleet-runtime-${UUID}-codex-1`).textContent).toContain("Rate limited");
    expect(setTitle).toHaveBeenLastCalledWith("Nodes and runtimes", { text: "1 offline", tone: "danger" });
    expect(specs).toContainEqual({ kind: "node.metrics", node: "macbook", range: "1h" });
    // Read-only: a button per node and per runtime that opens it in Settings, no CLI hints.
    expect(screen.getAllByRole("button").every((b) => b.dataset.command === "node.view")).toBe(true);
    expect(screen.getAllByRole("button")).toHaveLength(3 + 5);
    expect(screen.queryByText(/axe (node|runtimes) /)).toBeNull();
  });

  it("opens a node, or a runtime of it, in Settings", async () => {
    setup();
    const asked = vi.fn();
    renderHook(() => useSettingsRequest(asked));
    fireEvent.click(screen.getByRole("button", { name: "macbook: open in Settings" }));
    expect(asked).toHaveBeenLastCalledWith({ section: "nodes", page: { k: "detail", node: "macbook" } });
    fireEvent.click(screen.getByTestId(`fleet-runtime-${UUID}-claude-2`));
    expect(asked).toHaveBeenLastCalledWith({ section: "runtimes", page: { k: "detail", name: "claude-2", node: UUID } });
  });

  it("groups the runtimes by node, in the order of the cards, same names apart", () => {
    const { specs } = setup();
    expect(screen.getByTestId(`fleet-runtime-${UUID}-claude-1`).textContent).toContain("Ready");
    expect(screen.getByTestId("fleet-runtime-macbook-claude-1").textContent).toContain("Rate limited");
    expect(screen.getByTestId("fleet-runtime-macbook-claude-1").textContent).toContain("Claude team@example.com");
    expect(screen.getByTestId(`fleet-runtime-${UUID}-claude-1`).textContent).toContain("claude-1");
    expect(screen.getByRole("list", { name: "Runtimes on workshop" }).children).toHaveLength(3);
    expect(screen.getByRole("list", { name: "Runtimes on macbook" }).children).toHaveLength(2);
    expect(screen.getByTestId("fleet-runtimes-on-old-box").textContent).toBe("old-boxOffline");
    expect(screen.getAllByRole("heading", { level: 4 }).map((h) => h.firstChild!.textContent)).toEqual(["macbook", "workshop", "old-box"]);
    // An offline node is not asked: the server has only its last report.
    expect(specs.filter((s) => s.kind === "runtimes.list")).toEqual(["macbook", UUID].sort().map((node) => ({ kind: "runtimes.list", node })));
  });

  it("keeps the other nodes' runtimes when one fails", () => {
    const { paneId } = setup({ failing: "macbook" });
    expect(screen.getByTestId("fleet-runtimes-on-macbook").textContent).toBe("macbookUnavailable");
    expect(screen.getByTestId(`fleet-strip-${paneId}`).textContent).toContain("Runtimes1/3Need a look2");
  });

  it("one node shows its runtimes without a heading", () => {
    const { paneId } = setup({ nodes: [NODES[1]!] });
    expect(screen.queryByRole("heading", { level: 4 })).toBeNull();
    expect(screen.getByRole("list", { name: "Runtimes" }).children).toHaveLength(2);
    expect(screen.getByTestId("fleet-runtime-claude-1").textContent).toContain("Rate limited");
    expect(screen.getByTestId(`fleet-strip-${paneId}`).textContent).toContain("Runtimes1/2Need a look1");
  });

  it("shows an error with a retry", () => {
    const { touch } = setup({ nodesError: "403 forbidden" });
    expect(screen.getByText(/Unable to load nodes: 403 forbidden/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(touch).toHaveBeenCalledWith("nodes", { force: true });
  });
});
