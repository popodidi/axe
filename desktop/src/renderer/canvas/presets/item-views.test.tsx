// @vitest-environment jsdom
/**
 * Integration tests for native Service, Routine, and Server notice previews in Desktop:
 * - Service: running, failed, crash loop, removed service, older server lacking fields
 * - Routine: schedule, last runs, featured task, routine without runs, older server lacking fields
 * - Server notice: full text with clickable links & Axe refs, bot chat link, no message box
 * - Opening from Inbox, app links (`service:`, `routine:`, `/services/`, `/routines/`), and notifications
 */
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { ToastProvider } from "@axe-os/ui";
import { AxeContext } from "../../api";
import { LinkDispatchProvider } from "../link-context";
import { PreviewModal } from "../../components/preview-modal";
import { createHud, HudContext, useHud, type PreviewModalItem } from "../../hud-store";
import { createWorkspaceStore, WorkspaceContext } from "../../workspace-store";
import { dispatchAppLink } from "../../link-router";
import { MockApi } from "../../../test/mock-api";
import type { Service } from "@axe-os/api-types";
import type { NoticeInput } from "@axe-os/client-core";

afterEach(() => {
  cleanup();
});

function makeService(overrides: Partial<Service> = {}): Service {
  return {
    name: "payments",
    bot: "harbor",
    owner: "bot:harbor",
    enabled: true,
    restart: "on-failure",
    node: "node:office-mini",
    labels: ["ops"],
    status: {
      state: "running",
      started_at: new Date(Date.now() - 2 * 3600_000).toISOString(),
      restarts: 0,
      failures: 0,
    },
    created_at: "2026-12-01T00:00:00Z",
    updated_at: "2027-01-01T08:00:00Z",
    ...overrides,
  } as Service;
}

function renderPreview(api: MockApi, item: PreviewModalItem) {
  if (!api.bots.some((b) => b.name === "harbor")) {
    api.bots.push({
      name: "harbor",
      role: "Ops assistant",
      agent: "claude",
      state: "idle",
      archived: false,
      live_run: null,
    } as unknown as (typeof api.bots)[number]);
  }
  const hud = createHud();
  hud.getState().setPreview(item);
  const workspace = createWorkspaceStore();

  function PreviewBody() {
    const preview = useHud((s) => s.preview);
    return preview ? (
      <PreviewModal
        item={preview}
        onClose={() => hud.getState().setPreview(null)}
        onPromotePane={() => {}}
        onPromoteNewTab={() => {}}
      />
    ) : null;
  }

  function Harness() {
    return (
      <ToastProvider>
        <AxeContext.Provider value={api}>
          <HudContext.Provider value={hud}>
            <WorkspaceContext.Provider value={workspace}>
              <LinkDispatchProvider>
                <PreviewBody />
              </LinkDispatchProvider>
            </WorkspaceContext.Provider>
          </HudContext.Provider>
        </AxeContext.Provider>
      </ToastProvider>
    );
  }

  const view = render(<Harness />);
  return { ...view, hud, workspace };
}

describe("ServicePreset in PreviewModal", () => {
  it("shows running state, bot chat link, last 100 log lines, and no message box", async () => {
    const api = new MockApi();
    api.services = [makeService()];
    api.serviceLogs.set("payments", "2027-01-01T09:58:00Z listening on :8080\n2027-01-01T09:59:00Z healthcheck ok\n");
    const { hud } = renderPreview(api, { kind: "service", name: "payments", target: "service:payments" });

    const modal = await screen.findByTestId("preview-modal");
    await waitFor(() => expect(within(modal).getAllByText("Running").length).toBeGreaterThanOrEqual(1));
    await waitFor(() => expect(within(modal).getByText(/listening on :8080/)).toBeTruthy());
    expect(within(modal).getByText(/The last 100 lines/)).toBeTruthy();
    expect(within(modal).queryByRole("textbox")).toBeNull();

    fireEvent.click(within(modal).getByRole("button", { name: "Open harbor chat" }));
    await waitFor(() => expect(hud.getState().preview).toBeNull());
    expect(hud.getState().chatId).toBeGreaterThan(0);
  });

  it("shows failed state with what happened callout and last exit", async () => {
    const api = new MockApi();
    api.services = [
      makeService({
        status: {
          state: "backoff",
          restarts: 2,
          failures: 2,
          last_exit: "exit 1",
          error: "ECONNREFUSED 127.0.0.1:5432",
        },
      }),
    ];
    api.serviceLogs.set("payments", "ERR database refused connection\n");
    renderPreview(api, { kind: "service", name: "payments", target: "service:payments" });

    const modal = await screen.findByTestId("preview-modal");
    await waitFor(() => expect(within(modal).getByText("Restarting after failure")).toBeTruthy());
    expect(within(modal).getByText(/ECONNREFUSED 127\.0\.0\.1:5432/)).toBeTruthy();
    expect(within(modal).getByText("exit 1")).toBeTruthy();
  });

  it("shows crash-looping state clearly", async () => {
    const api = new MockApi();
    api.services = [
      makeService({
        status: {
          state: "backoff",
          crash_loop_since: "2027-01-01T09:50:00Z",
          restarts: 9,
          failures: 9,
          last_exit: "exit 137",
        },
      }),
    ];
    api.serviceLogs.set("payments", "Killed (OOM)\n");
    renderPreview(api, { kind: "service", name: "payments", target: "service:payments" });

    const modal = await screen.findByTestId("preview-modal");
    await waitFor(() => expect(within(modal).getAllByText("Crash looping").length).toBeGreaterThanOrEqual(1));
    await waitFor(() => expect(within(modal).getByText(/Killed \(OOM\)/)).toBeTruthy());
  });

  it("shows a calm removed-service state without fetching logs", async () => {
    const api = new MockApi();
    api.services = [];
    renderPreview(api, { kind: "service", name: "old-worker", target: "service:old-worker" });

    const modal = await screen.findByTestId("preview-modal");
    await waitFor(() => expect(within(modal).getByText("Service removed")).toBeTruthy());
    await waitFor(() => expect(within(modal).getByText("Removed")).toBeTruthy());
    expect(within(modal).queryByText(/The last 100 lines/)).toBeNull();
  });

  it("renders cleanly when an older server omits optional service fields", async () => {
    const api = new MockApi();
    api.services = [{ name: "minimal", enabled: true, restart: "always" } as unknown as Service];
    renderPreview(api, { kind: "service", name: "minimal", target: "service:minimal" });

    const modal = await screen.findByTestId("preview-modal");
    await waitFor(() => expect(within(modal).getAllByText("Pending").length).toBeGreaterThanOrEqual(1));
    await waitFor(() => expect(within(modal).getByRole("heading", { name: "minimal" })).toBeTruthy());
  });
});

describe("RoutinePreset in PreviewModal", () => {
  it("shows schedule, featured task, last runs, bot chat link, and opens tasks on click", async () => {
    const api = new MockApi();
    api.routines = [
      {
        id: 7,
        name: "morning-digest",
        cron: "0 9 * * 1-5",
        timezone: "UTC",
        title: "Compile morning digest",
        owner: "bot:harbor",
        labels: ["ops"],
        enabled: true,
        archived: false,
        next_at: Math.floor(Date.now() / 1000) + 3600,
        latest_task: 402,
        created_at: "2026-12-01T00:00:00Z",
        updated_at: "2027-01-01T09:00:00Z",
      },
    ];
    api.routineTasks.set(7, [
      { id: 2, task_id: 402, created_at: "2027-01-01T09:00:00Z", state: "done", title: "Compile morning digest" },
      { id: 1, task_id: 390, created_at: "2026-12-31T09:00:00Z", state: "escalated", title: "Compile morning digest" },
    ]);
    const { hud } = renderPreview(api, { kind: "routine", routineId: 7, target: "routine:7" });

    const modal = await screen.findByTestId("preview-modal");
    await waitFor(() => expect(within(modal).getByText("0 9 * * 1-5 UTC")).toBeTruthy());
    await waitFor(() => expect(within(modal).getByText("Last runs (2)")).toBeTruthy());
    expect(within(modal).queryByRole("textbox")).toBeNull();

    fireEvent.click(within(modal).getAllByRole("button", { name: /#402/ })[0]!);
    await waitFor(() => expect(hud.getState().preview).toMatchObject({ kind: "task", taskId: 402 }));
  });

  it("opens its bot's chat from the routine preview", async () => {
    const api = new MockApi();
    api.routines = [
      {
        id: 7,
        name: "morning-digest",
        cron: "0 9 * * 1-5",
        timezone: "UTC",
        title: "Compile morning digest",
        owner: "bot:harbor",
        labels: [],
        enabled: true,
        archived: false,
        next_at: Math.floor(Date.now() / 1000) + 3600,
        latest_task: null,
        created_at: "2026-12-01T00:00:00Z",
        updated_at: "2027-01-01T09:00:00Z",
      },
    ];
    const { hud } = renderPreview(api, { kind: "routine", routineId: 7, target: "routine:7" });
    const modal = await screen.findByTestId("preview-modal");
    const btn = await within(modal).findByRole("button", { name: "Open harbor chat" });
    fireEvent.click(btn);
    await waitFor(() => expect(hud.getState().preview).toBeNull());
    expect(hud.getState().chatId).toBeGreaterThan(0);
  });

  it("shows empty runs state for a routine without runs", async () => {
    const api = new MockApi();
    api.routines = [
      {
        id: 8,
        name: "weekly-audit",
        cron: "0 10 * * 1",
        timezone: "UTC",
        title: "Run weekly audit",
        owner: "bot:harbor",
        labels: [],
        enabled: true,
        archived: false,
        next_at: Math.floor(Date.now() / 1000) + 86400,
        latest_task: null,
        created_at: "2026-12-01T00:00:00Z",
        updated_at: "2027-01-01T09:00:00Z",
      },
    ];
    api.routineTasks.set(8, []);
    renderPreview(api, { kind: "routine", routineId: 8, target: "routine:8" });

    const modal = await screen.findByTestId("preview-modal");
    await waitFor(() => expect(within(modal).getByText("No runs yet.")).toBeTruthy());
    expect(within(modal).getByText("0 10 * * 1 UTC")).toBeTruthy();
  });

  it("handles an older server where routine.tasks fails and fields are missing", async () => {
    const api = new MockApi();
    api.routines = [{ id: 9, enabled: true, archived: false }];
    api.failing.set("routine.tasks:9", { status: 404, error: "not found" });
    renderPreview(api, { kind: "routine", routineId: 9, target: "routine:9" });

    const modal = await screen.findByTestId("preview-modal");
    await waitFor(() => expect(within(modal).getByText(/Last runs unavailable/)).toBeTruthy());
    expect(within(modal).getByRole("heading", { name: "routine 9" })).toBeTruthy();
  });
});

describe("NoticePreview in PreviewModal", () => {
  it("renders full text with clickable links and Axe refs, links to bot chat, and has no message box or promote buttons", async () => {
    const api = new MockApi();
    const notices: NoticeInput[] = [
      {
        id: 50,
        kind: "server.notice",
        source_ref: "server",
        title: "Storage threshold reached",
        body: "Disk usage is at 92% on office-mini. See task:412, service:payments, and https://example.org/storage for details.",
        severity: "high",
        data: { bot: "harbor" },
        created_at: "2027-01-01T09:50:00Z",
      },
    ];
    const { hud } = renderPreview(api, { kind: "notice", title: "Server", notices });

    const modal = await screen.findByTestId("preview-modal");
    expect(within(modal).getByText("Storage threshold reached")).toBeTruthy();
    expect(within(modal).getByText("Alert")).toBeTruthy();
    expect(within(modal).getByText(/Disk usage is at 92% on office-mini/)).toBeTruthy();
    expect(within(modal).queryByRole("textbox")).toBeNull();
    expect(within(modal).queryByTestId("preview-open-pane")).toBeNull();

    fireEvent.click(within(modal).getByRole("link", { name: "task:412" }));
    await waitFor(() => expect(hud.getState().preview).toMatchObject({ kind: "task", taskId: 412 }));
  });

  it("opens its bot's chat from a server notice", async () => {
    const api = new MockApi();
    const notices: NoticeInput[] = [
      {
        id: 51,
        kind: "server.notice",
        source_ref: "server",
        title: "Quota notice",
        body: "Ask bot:harbor to check runtime limits.",
        severity: "normal",
        created_at: "2027-01-01T09:50:00Z",
      },
    ];
    const { hud } = renderPreview(api, { kind: "notice", title: "Server", notices });
    const modal = await screen.findByTestId("preview-modal");
    fireEvent.click(within(modal).getByRole("button", { name: "Open harbor chat" }));
    await waitFor(() => expect(hud.getState().preview).toBeNull());
    expect(hud.getState().chatId).toBeGreaterThan(0);
  });
});

describe("Opening services and routines natively anywhere in the app", () => {
  it("dispatches service: and routine: refs and portal paths to native previews (and native panes on Cmd-click)", async () => {
    const api = new MockApi();
    const hud = createHud();
    const workspace = createWorkspaceStore();
    const ctx = { api, workspace, hud, serverHost: "axe.example.com", serverUrl: "https://axe.example.com" };

    expect(await dispatchAppLink("service:payments", ctx)).toEqual({ ok: true, action: "preview", kind: "service" });
    expect(hud.getState().preview).toEqual({ kind: "service", name: "payments", target: "service:payments" });

    expect(await dispatchAppLink("/services/payments", ctx)).toEqual({ ok: true, action: "preview", kind: "service" });
    expect(await dispatchAppLink("routine:7", ctx)).toEqual({ ok: true, action: "preview", kind: "routine" });
    expect(hud.getState().preview).toEqual({ kind: "routine", routineId: 7, target: "routine:7" });

    expect(await dispatchAppLink("https://axe.example.com/routines/7", ctx)).toEqual({ ok: true, action: "preview", kind: "routine" });

    // Cmd+click opens as native canvas panes, not axe.browser
    const svcPane = await dispatchAppLink("service:payments", ctx, { pane: true });
    expect(svcPane.ok && svcPane.action === "pane").toBe(true);
    expect(Object.values(workspace.getState().panes).map((p) => p.widgetId)).toContain("axe.service");

    const rtnPane = await dispatchAppLink("routine:7", ctx, { pane: true });
    expect(rtnPane.ok && rtnPane.action === "pane").toBe(true);
    expect(Object.values(workspace.getState().panes).map((p) => p.widgetId)).toContain("axe.routine");
  });
});
