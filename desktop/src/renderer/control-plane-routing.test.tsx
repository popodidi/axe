// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { eventually, settle } from "../test/render";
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

async function openControlPlaneViaCmdk(opts?: { newTab?: boolean; viaKeyboard?: boolean }) {
  // Flush the profile-activation commit's effects first: its reset of
  // ⌘K (app.tsx, on activeId change) must not land after the click.
  await settle();
  fireEvent.click(screen.getByTestId("chrome-search"));
  await eventually(() => expect(screen.getByTestId("cmdk")).toBeTruthy());
  const box = screen.getByRole("combobox");
  fireEvent.change(box, { target: { value: "Control Plane" } });
  const option = await screen.findByRole("option", { name: /Control Plane/i });
  if (opts?.viaKeyboard) {
    fireEvent.keyDown(box, { key: "Enter", metaKey: Boolean(opts?.newTab), shiftKey: Boolean(opts?.newTab) });
  } else {
    fireEvent.click(option, { metaKey: Boolean(opts?.newTab), shiftKey: Boolean(opts?.newTab) });
  }
}

describe("Control Plane launcher and embedded canvas browser routing", () => {
  it("removes top-right Portal button, opens Control Plane from Cmd-K in an embedded axe.browser pane, reuses/focuses it, and supports Cmd+Shift+Enter/Cmd+Shift+Click new tab", async () => {
    const api = new MockApi();
    const { workspace, hud } = mountControlPlaneApp(api);

    await eventually(() => expect(screen.getByTestId("hud")).toBeTruthy());
    // Top-right Control Plane / Portal button is removed from the titlebar.
    expect(screen.queryByTestId("chrome-portal")).toBeNull();
    expect(screen.queryByRole("button", { name: "Open Portal" })).toBeNull();

    // Default companion mode is side chat; switch to full-area to verify full -> side on Control Plane open.
    expect(hud.getState().form).toBe("side");
    hud.getState().setForm("full");
    expect(hud.getState().form).toBe("full");

    await openControlPlaneViaCmdk();

    // Switches Full chat -> Side chat and opens an embedded Control Plane pane without calling external openPortal.
    await eventually(() => {
      expect(hud.getState().form).toBe("side");
      expect(Object.values(workspace.getState().panes)).toHaveLength(1);
    });
    const firstPanes = Object.values(workspace.getState().panes);
    expect(firstPanes[0].widgetId).toBe("axe.browser");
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
    }, { pane: true });
    expect(Object.keys(workspace.getState().panes)).toHaveLength(2);
    const extPane = Object.values(workspace.getState().panes).find((p) => p.paneId !== cpPaneId)!;
    workspace.getState().setZoom(extPane.paneId);
    expect(workspace.getState().focusedPaneId).toBe(extPane.paneId);

    // Re-activating Control Plane via Cmd-K reuses & focuses the existing Control Plane pane (no duplicate pane, unzooms).
    await openControlPlaneViaCmdk();
    await eventually(() => expect(workspace.getState().focusedPaneId).toBe(cpPaneId));
    expect(Object.keys(workspace.getState().panes)).toHaveLength(2);
    expect(workspace.getState().zoomedPaneId).toBeNull();

    // Cmd+Shift+Enter on Control Plane in Cmd-K opens it in a NEW canvas workspace tab!
    expect(workspace.getState().tabs).toHaveLength(1);
    await openControlPlaneViaCmdk({ newTab: true, viaKeyboard: true });
    await eventually(() => expect(workspace.getState().tabs).toHaveLength(2));
    const tab2Panes = Object.values(workspace.getState().panes);
    expect(tab2Panes).toHaveLength(1);
    expect(tab2Panes[0].widgetId).toBe("axe.browser");
    expect(tab2Panes[0].bindings).toEqual({ url: "http://127.0.0.1:8790/" });

    // Cmd+Shift+Click on Control Plane in Cmd-K also opens a NEW canvas workspace tab!
    await openControlPlaneViaCmdk({ newTab: true, viaKeyboard: false });
    await eventually(() => expect(workspace.getState().tabs).toHaveLength(3));
  });

  it("triggers authenticate on an existing sign-in Control Plane pane when re-activated or when clicking the recovery bar", async () => {
    const api = new MockApi();
    const { user, workspace, hud } = mountControlPlaneApp(api);

    await eventually(() => expect(screen.getByTestId("hud")).toBeTruthy());
    await openControlPlaneViaCmdk();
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

  it("keeps explicit external links external while routing portal refs to the embedded Control Plane", async () => {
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

    // A plain click previews the signed-in page; asking for a place puts it on the canvas.
    expect(await dispatchAppLink("goal:launch", ctx)).toMatchObject({ ok: true, action: "preview" });
    expect(hud.getState().preview).toMatchObject({ kind: "browser", url: "http://127.0.0.1:8790/goals/launch" });
    expect(Object.keys(workspace.getState().panes)).toHaveLength(0);

    const res = await dispatchAppLink("goal:launch", ctx, { pane: true });
    expect(res.ok).toBe(true);
    expect(Object.values(workspace.getState().panes)[0]?.bindings).toEqual({
      url: "http://127.0.0.1:8790/goals/launch",
    });

    const extSpy = vi.spyOn(api, "openExternal");
    await dispatchAppLink("https://example.com/out", ctx, { explicitExternal: true });
    expect(extSpy).toHaveBeenCalledWith("https://example.com/out");
  });
});
