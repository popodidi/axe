// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { serviceSummaries, type ServiceLogsSnapshot, type ServicesListSnapshot, type ViewSpec } from "@axe-os/data-hub";
import type { Service } from "@axe-os/api-types";
import { mountOverview } from "../../../test/overview-host";
import { serviceCounts, serviceNodeLabel, services, serviceTime, stateWord } from "@axe-os/client-core";
import { DescribedWidget } from "../described-widget";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const NOW = Date.parse("2026-12-21T10:00:00Z");

function service(name: string, over: Partial<Service> = {}): Service {
  return {
    bot: "cos",
    home: "cos",
    name,
    command: "run",
    env: { SECRET: "sk-live" },
    restart: "on-failure",
    enabled: true,
    status: { state: "running", restarts: 0, failures: 0, started_at: "2026-12-21T07:00:00Z" },
    created_at: "2026-12-01T00:00:00Z",
    updated_at: "2026-12-01T00:00:00Z",
    node: "node-a",
    ...over,
  } as Service;
}

const SERVICES = serviceSummaries([
  service("web"),
  service("digest", {
    bot: "axe-os",
    node: "node-b",
    schedule: { cron: "0 8 * * *", timezone: "UTC", timeout_seconds: 600, catch_up: true },
    status: { state: "scheduled", restarts: 0, failures: 0, last_exit: "exit 0", next_run_at: "2026-12-21T10:30:00Z" },
  }),
  service("worker", {
    status: { state: "backoff", restarts: 5, failures: 5, crash_loop_since: "2026-12-21T09:40:00Z", next_start_at: "2026-12-21T10:01:00Z", last_exit: "exit 1" },
  }),
  service("old", { enabled: false, status: { state: "stopped", restarts: 0, failures: 0 } }),
]);

function setup(opts: { error?: string; config?: Record<string, unknown>; nodes?: { status: string; names: string[] } } = {}) {
  vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
  return mountOverview(
    "axe.services",
    (p) => <DescribedWidget entry={services} {...p} />,
    (spec: ViewSpec) => {
      if (spec.kind === "services.list") {
        const snap: ServicesListSnapshot = opts.error
          ? { ...spec, status: "error", services: [], error: opts.error }
          : { ...spec, status: "ready", services: SERVICES, error: null };
        return snap;
      }
      if (spec.kind === "nodes.list" && opts.nodes)
        return { ...spec, status: opts.nodes.status, nodes: opts.nodes.names.map((name) => ({ name, state: "active", connected: false })), error: null };
      if (spec.kind === "service.logs") {
        const snap: ServiceLogsSnapshot =
          spec.name === "web"
            ? { ...spec, status: "ready", log: { text: "listening on :8080\nGET /health 200\n", unavailable: null }, error: null }
            : { ...spec, status: "ready", log: { text: null, unavailable: "Log not registered on this node" }, error: null };
        return snap;
      }
      return undefined;
    },
    opts.config,
  );
}

describe("serviceNodeLabel", () => {
  const node = { name: "50d474df-b1d5-4a2e-9c11-0f6a7b8c9d0e", host: "mac-mini" } as never;
  it("reads a node id as its host name, else a short id, else as given", () => {
    expect(serviceNodeLabel("node:50d474df-b1d5-4a2e-9c11-0f6a7b8c9d0e", [node], true)).toBe("mac-mini");
    expect(serviceNodeLabel("node:50d474df-b1d5-4a2e-9c11-0f6a7b8c9d0e", [], false)).toBe("50d474df");
    expect(serviceNodeLabel("node:studio", [], false)).toBe("studio");
  });
  it("does not name a node the read list lacks", () => {
    expect(serviceNodeLabel("node:studio", [node], true)).toBe("No node");
  });
});

describe("axe.services preset", () => {
  it("counts, words and times services as people read them", () => {
    expect(serviceCounts(SERVICES)).toEqual({ running: 1, scheduled: 1, failing: 1, stopped: 1 });
    const byName = Object.fromEntries(SERVICES.map((s) => [s.name, s]));
    expect(stateWord(byName.worker!)).toBe("Crash looping");
    expect(stateWord(byName.old!)).toBe("Off");
    expect(serviceTime(byName.web!, NOW)).toBe("up 3h");
    expect(serviceTime(byName.digest!, NOW)).toBe("next in 30m");
    expect(serviceTime(byName.worker!, NOW)).toBe("restart in 1m");
  });

  it("lists every service with its owner, state as a dot and text, node and time; no actions or CLI hints", () => {
    const { paneId, setTitle, specs } = setup();
    const rows = within(screen.getByTestId(`services-list-${paneId}`)).getAllByRole("button");
    expect(rows.map((r) => r.getAttribute("data-testid"))).toEqual(["services-row-digest", "services-row-old", "services-row-web", "services-row-worker"]);
    expect(rows[0]!.textContent).toContain("0 8 * * * UTC");
    expect(rows[0]!.textContent).toContain("axe-os");
    expect(rows[2]!.textContent).toContain("Running");
    expect(rows[2]!.textContent).toContain("node-a");
    expect(rows[3]!.textContent).toContain("Crash looping");
    expect(rows[3]!.textContent).toContain("5 restarts");
    for (const r of rows) expect(r.getAttribute("style")).toBeNull();
    expect(screen.getByTestId(`services-strip-${paneId}`).textContent).toBe("Running1Scheduled1Failing1Stopped1");
    expect(setTitle).toHaveBeenLastCalledWith("All", { text: "1 failing", tone: "danger" });
    expect(specs).toContainEqual({ kind: "services.list" });
    expect(screen.queryByText(/axe service/)).toBeNull();
    expect(document.body.textContent).not.toContain("sk-live");
  });

  it("filters through pane config: long-running, scheduled, failing and one node", () => {
    const { store, paneId, setTitle } = setup();
    const ids = () => screen.queryAllByTestId(/^services-row-/).map((r) => r.getAttribute("data-testid"));
    fireEvent.click(screen.getByRole("radio", { name: "Scheduled" }));
    expect(store.getState().panes[paneId]!.config.filter).toBe("cron");
    expect(ids()).toEqual(["services-row-digest"]);
    fireEvent.click(screen.getByRole("radio", { name: "Failing" }));
    expect(ids()).toEqual(["services-row-worker"]);
    act(() => {
      store.getState().configurePane(paneId, { mode: "patch", config: { filter: "daemon", node: "node-b" } });
    });
    expect(screen.getByRole("status").textContent).toContain("No services match.");
    expect(setTitle).toHaveBeenLastCalledWith("Long-running · node-b", { text: "1 failing", tone: "danger" });
    fireEvent.click(screen.getByRole("button", { name: "Show all services" }));
    expect(store.getState().panes[paneId]!.config).toMatchObject({ filter: "all", node: "" });
    expect(ids()).toHaveLength(4);
  });

  it("neither names nor offers a removed node, and keeps an offline one", () => {
    const options = () => {
      const picker = screen.getByRole("combobox", { name: "Node" });
      fireEvent.click(picker);
      const labels = screen.getAllByRole("option").map((o) => o.textContent);
      fireEvent.click(picker);
      return labels;
    };
    const first = setup({ nodes: { status: "ready", names: ["node-a"] } });
    expect(options()).toEqual(["All nodes", "node-a"]);
    expect(screen.getByTestId("services-row-digest").textContent).toContain("No node");
    expect(document.body.textContent).not.toContain("node-b");
    act(() => first.store.getState().configurePane(first.paneId, { mode: "patch", config: { node: "node-b" } }));
    expect(options()).toEqual(["All nodes", "No node", "node-a"]);
    expect(screen.queryAllByTestId(/^services-row-/)).toHaveLength(1);
    cleanup();
    setup({ nodes: { status: "loading", names: [] } });
    expect(options()).toEqual(["All nodes", "node-a", "node-b"]);
  });

  it("opens a service's log tail below it, one at a time, and remembers it", () => {
    const { store, paneId, specs } = setup();
    fireEvent.click(screen.getByTestId("services-row-web"));
    expect(screen.getByTestId("services-row-web").getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByTestId("services-log-web").textContent).toContain("GET /health 200");
    expect(specs).toContainEqual({ kind: "service.logs", name: "web", lines: 100 });
    expect(store.getState().panes[paneId]!.uiState).toMatchObject({ open: "web" });
    fireEvent.click(screen.getByTestId("services-row-worker"));
    expect(screen.queryByTestId("services-log-web")).toBeNull();
    expect(screen.getByTestId("services-log-worker").textContent).toContain("Log not registered on this node");
    fireEvent.click(screen.getByTestId("services-row-worker"));
    expect(screen.queryByTestId("services-log-worker")).toBeNull();
  });

  it("shows an error with a retry", () => {
    const { touch, setTitle } = setup({ error: "403 forbidden" });
    expect(screen.getByText(/Unable to load services: 403 forbidden/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(touch).toHaveBeenCalledWith("services", { force: true });
    expect(setTitle).toHaveBeenLastCalledWith("All", { text: "Error", tone: "danger" });
  });
});
