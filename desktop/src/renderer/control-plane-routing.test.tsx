// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { eventually } from "../test/render";
import { FakeMic, MockApi } from "../test/mock-api";
import { App } from "./app";
import { createWorkspaceStore } from "./workspace-store";
import { createHud } from "./hud-store";
import { dispatchAppLink, openControlPlane } from "./link-router";

function mountControlPlaneApp(api: MockApi) {
  const workspace = createWorkspaceStore();
  const hud = createHud();
  const user = userEvent.setup({ delay: null });
  render(<App api={api} workspace={workspace} hud={hud} recorder={new FakeMic()} />);
  return { user, workspace, hud };
}

describe("Control Plane launcher and embedded canvas browser routing", () => {
  it("opens Control Plane in an embedded axe.browser pane from the top-right chrome button and reuses/focuses it on repeated activation", async () => {
    const api = new MockApi();
    const { user, workspace, hud } = mountControlPlaneApp(api);

    await eventually(() => expect(screen.getByTestId("hud")).toBeTruthy());
    // Default companion mode is side chat; switch to full-area to verify full -> side on Control Plane open.
    expect(hud.getState().form).toBe("side");
    hud.getState().setForm("full");
    expect(hud.getState().form).toBe("full");

    const portalBtn = screen.getByRole("button", { name: "Open Portal" });
    await user.click(portalBtn);

    // Switches Full chat -> Side chat and opens an embedded Control Plane pane without calling external openPortal.
    await eventually(() => {
      expect(hud.getState().form).toBe("side");
      expect(Object.values(workspace.getState().panes)).toHaveLength(1);
    });
    const firstPanes = Object.values(workspace.getState().panes);
    expect(firstPanes[0].componentId).toBe("axe.browser");
    expect(firstPanes[0].bindings).toEqual({ url: "http://127.0.0.1:8790/" });
    const cpPaneId = firstPanes[0].paneId;
    expect(workspace.getState().focusedPaneId).toBe(cpPaneId);
    expect(api.calls.filter((c) => c.method === "openPortal")).toHaveLength(0);

    // Open a second unrelated external browser pane and zoom it.
    await dispatchAppLink("https://example.com/docs", {
      api,
      workspace,
      hud,
      serverHost: "127.0.0.1:8790",
      serverUrl: "http://127.0.0.1:8790",
    });
    expect(Object.keys(workspace.getState().panes)).toHaveLength(2);
    const extPane = Object.values(workspace.getState().panes).find((p) => p.paneId !== cpPaneId)!;
    workspace.getState().setZoom(extPane.paneId);
    expect(workspace.getState().focusedPaneId).toBe(extPane.paneId);

    // Clicking Open Portal again reuses & focuses the existing Control Plane pane (no duplicate pane, unzooms).
    await user.click(portalBtn);
    expect(Object.keys(workspace.getState().panes)).toHaveLength(2);
    expect(workspace.getState().focusedPaneId).toBe(cpPaneId);
    expect(workspace.getState().zoomedPaneId).toBeNull();
  });

  it("triggers authenticate on an existing sign-in Control Plane pane when re-activated or when clicking the recovery bar", async () => {
    const api = new MockApi();
    const { user, workspace, hud } = mountControlPlaneApp(api);

    await eventually(() => expect(screen.getByTestId("hud")).toBeTruthy());
    await user.click(screen.getByRole("button", { name: "Open Portal" }));
    await eventually(() => expect(Object.keys(workspace.getState().panes)).toHaveLength(1));
    const cpPaneId = Object.keys(workspace.getState().panes)[0];

    // Simulate Main reporting an existing unauthenticated sign-in pane.
    api.emitBrowserEvent({
      type: "state",
      state: {
        paneId: cpPaneId,
        url: "http://127.0.0.1:8790/",
        title: "axe: sign in",
        loading: false,
        canGoBack: false,
        canGoForward: false,
        zoomFactor: 1,
        partition: "persist:axe-browser-this-mac",
        visible: true,
        attached: true,
        error: null,
        blocked: null,
        controlPlaneAuth: { status: "signed_out" },
      },
    });

    const authBtn = await screen.findByTestId(`browser-auth-btn-${cpPaneId}`);
    expect(authBtn.textContent).toBe("Sign in with profile");

    // Re-activating Open Portal while title is `axe: sign in` invokes `authenticate`.
    await openControlPlane({
      api,
      workspace,
      hud,
      serverHost: "127.0.0.1:8790",
      serverUrl: "http://127.0.0.1:8790",
    });
    expect(api.calls.filter((c) => c.method === "browserAction" && c.args[0] === cpPaneId && c.args[1] === "authenticate")).toHaveLength(1);

    // Clicking the recovery bar button also invokes `authenticate`.
    await user.click(authBtn);
    await waitFor(() => {
      expect(api.calls.filter((c) => c.method === "browserAction" && c.args[0] === cpPaneId && c.args[1] === "authenticate")).toHaveLength(2);
    });
  });

  it("keeps explicit external links external while routing portal refs to embedded Control Plane panes", async () => {
    const api = new MockApi();
    const workspace = createWorkspaceStore();
    const hud = createHud();
    const ctx = {
      api,
      workspace,
      hud,
      serverHost: "127.0.0.1:8790",
      serverUrl: "http://127.0.0.1:8790",
    };

    const res = await dispatchAppLink("routine:9", ctx);
    expect(res.ok).toBe(true);
    expect(Object.values(workspace.getState().panes)[0]?.bindings).toEqual({
      url: "http://127.0.0.1:8790/routines/9",
    });

    const extSpy = vi.spyOn(api, "openExternal");
    await dispatchAppLink("https://example.com/out", ctx, { explicitExternal: true });
    expect(extSpy).toHaveBeenCalledWith("https://example.com/out");
  });
});
