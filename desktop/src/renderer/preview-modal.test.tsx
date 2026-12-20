// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import { App } from "./app";
import { createHud } from "./hud-store";
import { createWorkspaceStore } from "./workspace-store";
import { MockApi } from "../test/mock-api";
import { composerValue, eventually } from "../test/render";

if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

afterEach(cleanup);

const BLOB_SHA = "e".repeat(64);

function mountWithWorkspace(api: MockApi) {
  const hud = createHud();
  const workspace = createWorkspaceStore();
  const user = userEvent.setup();
  const rendered = render(<App api={api} hud={hud} workspace={workspace} />);
  return { ...rendered, hud, workspace, user };
}

function seedPreviewFixtures(api: MockApi) {
  api.docs.set("guides/preview.md", {
    path: "guides/preview.md",
    kind: "file",
    version: "v2",
    content: "# Preview Modal Spec\n\nLightweight centered preview over chat.\n\nSee [task 412](task:412).",
    content_type: "text/markdown",
    size: 92,
  });
  api.tasks.set(412, {
    id: 412,
    title: "Ship Preview Modal",
    state: "in_progress",
    owner: "bot:axe-os",
    labels: ["axe-os"],
    repos: ["axe"],
    runs: 1,
    agent: null,
    claimed_by: null,
    not_before: null,
    status: "in_progress",
    waiting_on: [],
    deps: { blocked_by: [], blocks: [] },
    detail: "## Goal\nPreview tasks without opening a heavy canvas pane.",
    created_at: "2026-12-20T01:00:00Z",
    updated_at: "2026-12-20T02:00:00Z",
  });
  api.blobMetas.set(BLOB_SHA, {
    sha256: BLOB_SHA,
    name: "architecture.png",
    content_type: "image/png",
    size: 4096,
  });
  api.refs.set("doc:guides/preview.md", {
    ref: "doc:guides/preview.md",
    kind: "doc",
    id: "guides/preview.md",
    found: true,
    title: "Preview Modal Spec",
    version: "v2",
  });
  api.refs.set("task:412", {
    ref: "task:412",
    kind: "task",
    id: "412",
    found: true,
    title: "Ship Preview Modal",
    state: "in_progress",
  });
  api.refs.set("tunnel:demo", {
    ref: "tunnel:demo",
    kind: "tunnel",
    id: "demo",
    found: true,
    title: "Demo App",
  });
}

describe("PreviewModal", () => {
  it("renders doc, task, URL/browser, and blob previews via shared presets, supports actions and clean teardown", async () => {
    const api = new MockApi();
    seedPreviewFixtures(api);
    api.messages.set(1, []);
    api.say(
      1,
      "bot:cos",
      "Inspect doc:guides/preview.md, task:412, tunnel:demo, or [example](https://example.com/overview).",
      {
        refs: ["doc:guides/preview.md", "task:412", "tunnel:demo"],
        attachments: [{ sha256: BLOB_SHA, name: "architecture.png", mime: "image/png", size: 4096 }],
      },
    );

    const app = mountWithWorkspace(api);
    app.hud.getState().setForm("full");
    await eventually(() => expect(screen.getByRole("button", { name: /^doc:guides\/preview\.md / })).toBeTruthy());

    // Keep an unsent draft in the composer to verify draft preservation across preview open/close.
    const comp = document.querySelector<HTMLElement>('[data-pane="primary"] [data-composer="primary"]')!;
    await app.user.click(comp);
    await app.user.type(comp, "Unsent preview draft");

    // 1. Doc preview modal: renders via shared DocPreset without altering full chat or canvas.
    await app.user.click(screen.getByRole("button", { name: /^doc:guides\/preview\.md / }));
    const docDialog = await screen.findByTestId("preview-modal");
    expect(docDialog.getAttribute("data-kind")).toBe("doc");
    await eventually(() => expect(within(docDialog).getByText("Preview Modal Spec")).toBeTruthy());
    expect(app.hud.getState().form).toBe("full");
    expect(Object.keys(app.workspace.getState().panes)).toHaveLength(0);

    // Clicking a link inside the previewed doc replaces the active preview cleanly.
    await app.user.click(within(docDialog).getByRole("link", { name: "task 412" }));
    await eventually(() => expect(screen.getByTestId("preview-modal").getAttribute("data-kind")).toBe("task"));
    await eventually(() => expect(within(screen.getByTestId("preview-modal")).getByText("Ship Preview Modal")).toBeTruthy());

    // Esc closes the preview modal and preserves draft & full form.
    fireEvent.keyDown(document.body, { key: "Escape" });
    await eventually(() => expect(screen.queryByTestId("preview-modal")).toBeNull());
    expect(app.hud.getState().form).toBe("full");
    expect(composerValue(comp)).toBe("Unsent preview draft");

    // 2. URL / embedded browser preview modal mounts WebContentsView with overlay: true and tears down on Esc event.
    await app.user.click(screen.getByRole("link", { name: "example" }));
    const browserDialog = await screen.findByTestId("preview-modal");
    expect(browserDialog.getAttribute("data-kind")).toBe("browser");
    await eventually(() => {
      const mountCall = api.calls.find((c) => c.method === "browserMount");
      expect(mountCall).toBeTruthy();
      expect(mountCall!.args[1]).toMatchObject({ url: "https://example.com/overview", overlay: true });
    });
    const browserPaneId = String(api.calls.find((c) => c.method === "browserMount")!.args[0]);

    // Simulated Escape pressed while focus is inside the embedded WebContentsView closes the modal and destroys the view.
    api.emitBrowserEvent({ type: "escape", paneId: browserPaneId });
    await eventually(() => expect(screen.queryByTestId("preview-modal")).toBeNull());
    await eventually(() =>
      expect(api.calls.some((c) => c.method === "browserDestroy" && c.args[0] === browserPaneId)).toBe(true),
    );

    // 3. Attachment thumbnail opens blob Preview Modal and promotes cleanly to a canvas pane.
    await app.user.click(screen.getByRole("button", { name: "Open image architecture.png" }));
    const blobDialog = await screen.findByTestId("preview-modal");
    expect(blobDialog.getAttribute("data-kind")).toBe("blob");
    await eventually(() => expect(within(blobDialog).getByRole("img", { name: "architecture.png" })).toBeTruthy());

    await app.user.click(screen.getByTestId("preview-open-pane"));
    await eventually(() => expect(screen.queryByTestId("preview-modal")).toBeNull());
    await eventually(() => expect(Object.values(app.workspace.getState().panes).map((p) => p.componentId)).toEqual(["axe.blob"]));
    expect(app.hud.getState().form).toBe("side");
    expect(composerValue(comp)).toBe("Unsent preview draft");

    // 4. Tunnel ref opens browser Preview Modal and promotes cleanly to a new canvas tab.
    await app.user.click(screen.getByRole("button", { name: /^tunnel:demo / }));
    await eventually(() => expect(screen.getByTestId("preview-modal").getAttribute("data-kind")).toBe("browser"));
    await app.user.click(screen.getByTestId("preview-open-tab"));
    await eventually(() => expect(screen.queryByTestId("preview-modal")).toBeNull());
    await eventually(() => expect(app.workspace.getState().tabs).toHaveLength(2));
    expect(Object.values(app.workspace.getState().panes).map((p) => p.componentId)).toEqual(["axe.browser"]);
  });

  it("handles backdrop dismiss cleanly", async () => {
    const api = new MockApi();
    seedPreviewFixtures(api);
    api.messages.set(1, []);
    api.say(1, "bot:cos", "Check task:412", { refs: ["task:412"] });

    const app = mountWithWorkspace(api);
    await eventually(() => expect(screen.getByRole("button", { name: /^task:412 / })).toBeTruthy());

    await app.user.click(screen.getByRole("button", { name: /^task:412 / }));
    await screen.findByTestId("preview-modal");
    fireEvent.click(screen.getByTestId("preview-modal-backdrop"));
    await eventually(() => expect(screen.queryByTestId("preview-modal")).toBeNull());
    expect(Object.keys(app.workspace.getState().panes)).toHaveLength(0);
  });
});
