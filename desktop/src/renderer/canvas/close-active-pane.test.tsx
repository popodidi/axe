// @vitest-environment jsdom
/**
 * Canonical close-active-pane command (`close-active-pane.ts` + `CanvasWorkspace`
 * + `App`): native menu dispatch, renderer and child-view focus, stale target
 * rejection, input focus guard, modal/unsaved-edit suppression, Full-area chat
 * suppression, cross-profile guard, zoomed pane, last/zero panes, repeated
 * shortcut, and resource preservation.
 */
import { act, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { collectPaneIds } from "../../shared/canvas/split-tree";
import { FakeMic, MockApi, chatOf } from "../../test/mock-api";
import "../../test/render";
import { App } from "../app";
import { createHud } from "../hud-store";
import { createWorkspaceStore } from "../workspace-store";

if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

function seedCanvasApp(opts?: { form?: "side" | "pill" | "full" }) {
  const api = new MockApi();
  api.chats = [chatOf(1, ["owner", "bot:cos"])];
  api.docs.set("notes/a.md", {
    path: "notes/a.md",
    kind: "file",
    content: "# Doc A",
    version: "v1",
    updated_at: "2026-12-19T00:00:00Z",
  });
  api.docs.set("notes/b.md", {
    path: "notes/b.md",
    kind: "file",
    content: "# Doc B",
    version: "v1",
    updated_at: "2026-12-19T00:00:00Z",
  });
  api.docs.set("notes/c.md", {
    path: "notes/c.md",
    kind: "file",
    content: "# Doc C",
    version: "v1",
    updated_at: "2026-12-19T00:00:00Z",
  });

  const hud = createHud({ form: opts?.form ?? "side", chatId: 1 });
  const workspace = createWorkspaceStore();
  const profileId = api.profiles.activation.activeId!;
  const rendered = render(<App api={api} hud={hud} workspace={workspace} recorder={new FakeMic()} />);
  return { api, hud, workspace, profileId, ...rendered };
}

async function openDocs(
  workspace: ReturnType<typeof createWorkspaceStore>,
  paths: string[],
): Promise<string[]> {
  const ids: string[] = [];
  await screen.findByTestId("chrome-search");
  // Wait for initial profile hydration to finish.
  await act(async () => {
    await new Promise((r) => setTimeout(r, 10));
  });
  act(() => {
    for (let i = 0; i < paths.length; i++) {
      const res = workspace.getState().splitPaneManual({
        componentId: "axe.doc",
        bindings: { path: paths[i] },
        position: i === 0 ? "replace" : "right",
        focus: true,
      });
      if (!res.ok) throw new Error(res.error.message);
      ids.push(res.value.pane.paneId);
    }
  });
  return ids;
}

describe("close active canvas pane command", () => {
  it("closes focused pane via native menu dispatch, preserves underlying docs, and selects valid remaining focus", async () => {
    const { api, workspace, profileId } = seedCanvasApp();
    const [p1, p2] = await openDocs(workspace, ["notes/a.md", "notes/b.md"]);
    expect(workspace.getState().focusedPaneId).toBe(p2);

    act(() => {
      api.emitCloseActivePane({ source: "menu", profileId });
    });

    expect(collectPaneIds(workspace.getState().root)).toEqual([p1]);
    expect(workspace.getState().focusedPaneId).toBe(p1);
    expect(api.docs.has("notes/b.md")).toBe(true);
  });

  it("closes active pane from renderer shortcut and child-view dispatch, rejecting stale targets", async () => {
    const { api, workspace, profileId } = seedCanvasApp();
    const [p1, p2, p3] = await openDocs(workspace, ["notes/a.md", "notes/b.md", "notes/c.md"]);

    // Stale child-view target does not close an unrelated pane.
    act(() => {
      api.emitCloseActivePane({ source: "child-view", profileId, targetPaneId: "pane-stale" });
    });
    expect(collectPaneIds(workspace.getState().root)).toEqual([p1, p2, p3]);

    // Valid child-view target closes that exact pane.
    act(() => {
      api.emitCloseActivePane({ source: "child-view", profileId, targetPaneId: p2 });
    });
    expect(collectPaneIds(workspace.getState().root)).toEqual([p1, p3]);

    // Renderer shortcut (with focus on non-editable document body) closes the active pane.
    (document.body as HTMLElement).focus();
    act(() => {
      api.emitCloseActivePane({ source: "shortcut", profileId });
    });
    expect(collectPaneIds(workspace.getState().root)).toEqual([p1]);
  });

  it("suppresses keyboard shortcut when an editable input (chat composer) has focus", async () => {
    const { api, workspace, profileId } = seedCanvasApp();
    const [p1, p2] = await openDocs(workspace, ["notes/a.md", "notes/b.md"]);

    const composer = await screen.findByRole("textbox", { name: "Message" });
    composer.focus();
    expect(document.activeElement).toBe(composer);

    act(() => {
      api.emitCloseActivePane({ source: "shortcut", profileId });
    });
    expect(collectPaneIds(workspace.getState().root)).toEqual([p1, p2]);

    // Renderer keydown fallback also respects editable focus.
    fireEvent.keyDown(composer, { key: "w", metaKey: true });
    expect(collectPaneIds(workspace.getState().root)).toEqual([p1, p2]);
  });

  it("suppresses close when Settings modal (including unsaved profile edits) or ⌘K overlay is open", async () => {
    const { api, hud, workspace, profileId } = seedCanvasApp();
    const [p1, p2] = await openDocs(workspace, ["notes/a.md", "notes/b.md"]);

    // ⌘K overlay suppresses close.
    act(() => hud.getState().setCmdk(true));
    await screen.findByTestId("cmdk");
    act(() => {
      api.emitCloseActivePane({ source: "shortcut", profileId });
      api.emitCloseActivePane({ source: "menu", profileId });
    });
    expect(collectPaneIds(workspace.getState().root)).toEqual([p1, p2]);
    act(() => hud.getState().setCmdk(false));

    // Settings dialog with unsaved edits suppresses both shortcut and menu close.
    act(() => api.emitOpenSettings("connection"));
    const nameInput = await screen.findByLabelText("Profile name");
    fireEvent.change(nameInput, { target: { value: "Unsaved Profile Name" } });
    expect(await screen.findByText("Unsaved changes to this profile")).toBeTruthy();

    act(() => {
      api.emitCloseActivePane({ source: "shortcut", profileId });
      api.emitCloseActivePane({ source: "menu", profileId });
    });
    expect(collectPaneIds(workspace.getState().root)).toEqual([p1, p2]);
    expect((nameInput as HTMLInputElement).value).toBe("Unsaved Profile Name");
  });

  it("suppresses close when Full-area chat hides the canvas or profileId mismatches", async () => {
    const { api, hud, workspace, profileId } = seedCanvasApp({ form: "full" });
    const [p1] = await openDocs(workspace, ["notes/a.md"]);

    // Full-area chat covers the canvas: Cmd-W must not close hidden panes.
    act(() => {
      api.emitCloseActivePane({ source: "shortcut", profileId });
      api.emitCloseActivePane({ source: "menu", profileId });
    });
    expect(collectPaneIds(workspace.getState().root)).toEqual([p1]);

    // Switch back to side chat, then send a cross-profile command: ignored.
    act(() => hud.getState().setForm("side"));
    act(() => {
      api.emitCloseActivePane({ source: "menu", profileId: "other-profile" });
    });
    expect(collectPaneIds(workspace.getState().root)).toEqual([p1]);
  });

  it("closes a zoomed pane, clears zoom, and handles repeated shortcut through last and zero panes", async () => {
    const { api, workspace, profileId } = seedCanvasApp();
    const [p1, p2, p3] = await openDocs(workspace, ["notes/a.md", "notes/b.md", "notes/c.md"]);

    // Zoom p1 and verify closing it clears zoom and restores remaining split layout.
    act(() => workspace.getState().toggleZoom(p1));
    expect(workspace.getState().zoomedPaneId).toBe(p1);

    act(() => {
      api.emitCloseActivePane({ source: "shortcut", profileId });
    });
    expect(workspace.getState().zoomedPaneId).toBeNull();
    expect(collectPaneIds(workspace.getState().root)).toEqual([p2, p3]);
    expect(workspace.getState().focusedPaneId).toBe(p2);

    // Repeated shortcut closes remaining panes down to empty canvas, then no-ops cleanly.
    act(() => {
      api.emitCloseActivePane({ source: "shortcut", profileId });
    });
    expect(collectPaneIds(workspace.getState().root)).toEqual([p3]);
    expect(workspace.getState().focusedPaneId).toBe(p3);

    act(() => {
      api.emitCloseActivePane({ source: "shortcut", profileId });
    });
    expect(workspace.getState().root).toBeNull();
    expect(workspace.getState().focusedPaneId).toBeNull();
    expect(workspace.getState().lastActivePaneId).toBeNull();

    // Zero panes: repeated close is a clean no-op.
    act(() => {
      api.emitCloseActivePane({ source: "shortcut", profileId });
      api.emitCloseActivePane({ source: "menu", profileId });
    });
    expect(workspace.getState().root).toBeNull();
  });
});
