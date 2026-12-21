// @vitest-environment jsdom
/**
 * Store components (canvas components plan, PR 5): the
 * `components/<id>/manifest.json` convention, discovery through the
 * `docs.list` hub view, the ⌘K `component:` filter, mounting from a
 * `doc:components/<id>/manifest.json` ref (⌘K pick, Preview Modal "Open in
 * pane"), and the calm removed state with its `pruneLayout` cleanup.
 */
import type { ReactNode } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DocBody } from "../shared/api-types";
import type { CanvasBoxHost, ComponentManifest, PaneInstance } from "../shared/canvas/contract";
import { OPS_PULSE_CONTRACT_FIXTURE } from "../shared/canvas/presets";
import {
  matchesStoreComponent,
  storeComponentIdFromPath,
  storeComponentManifestPath,
  storeComponentRef,
} from "../shared/canvas/store-components";
import type { ComponentPaneState } from "../shared/component-sandbox";
import type { AxeApi } from "../shared/ipc";
import { chatOf, FakeMic, MockApi } from "../test/mock-api";
import { eventually } from "../test/render";
import { AxeContext } from "./api";
import { App } from "./app";
import { GeneratedComponentPane } from "./canvas/presets/generated-component-pane";
import { storeComponentFromDoc } from "./canvas/store-components";
import { cmdkComponentItems, Cmdk, type CmdkItem } from "./components/cmdk";
import { PreviewModal } from "./components/preview-modal";
import { createHud, HudContext } from "./hud-store";
import { dispatchAppLink } from "./link-router";
import { createWorkspaceStore, WorkspaceContext } from "./workspace-store";

if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

const flush = () => act(async () => {});

function manifestOf(id: string, title: string, version = "1.0.0"): ComponentManifest {
  return { ...OPS_PULSE_CONTRACT_FIXTURE, id, title, version };
}

function docOf(path: string, content: unknown, version = "c1"): DocBody {
  return {
    path,
    version,
    kind: "file",
    content: typeof content === "string" ? content : JSON.stringify(content),
    updated_at: "2026-12-21T08:00:00Z",
  };
}

/** A MockApi whose store holds two valid components plus docs that must not list. */
function seededApi() {
  const api = new MockApi(new Map(), false);
  const put = (d: DocBody) => api.docs.set(d.path, d);
  put(docOf(storeComponentManifestPath("ops-pulse"), manifestOf("ops-pulse", "Ops Pulse", "2.1.0")));
  put(docOf(storeComponentManifestPath("deploy-board"), manifestOf("deploy-board", "Deploy Board")));
  // Not listed: id differs from its folder, invalid JSON, a README, a bundled id.
  put(docOf(storeComponentManifestPath("mismatch"), manifestOf("other", "Mismatch")));
  put(docOf(storeComponentManifestPath("broken"), "{not json"));
  put(docOf("components/ops-pulse/README.md", "# Ops Pulse"));
  put(docOf("components/axe.tasks/manifest.json", { ...manifestOf("axe.tasks", "Fake") }));
  put(docOf("guides/quantum.md", "# Quantum"));
  return api;
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("store component convention", () => {
  it("maps ids to manifest paths and refs and back, rejecting other paths and bundled ids", () => {
    expect(storeComponentManifestPath("ops-pulse")).toBe("components/ops-pulse/manifest.json");
    expect(storeComponentRef("ops-pulse")).toBe("doc:components/ops-pulse/manifest.json");
    expect(storeComponentIdFromPath("components/ops-pulse/manifest.json")).toBe("ops-pulse");
    expect(storeComponentIdFromPath("/components/ops-pulse/manifest.json")).toBe("ops-pulse");
    expect(storeComponentIdFromPath("components/ops-pulse/README.md")).toBeNull();
    expect(storeComponentIdFromPath("components/a/b/manifest.json")).toBeNull();
    expect(storeComponentIdFromPath("components/Ops/manifest.json")).toBeNull();
    expect(storeComponentIdFromPath("components/axe.tasks/manifest.json")).toBeNull();
    expect(storeComponentIdFromPath("guides/manifest.json")).toBeNull();
  });

  it("reads only valid store manifests whose id matches the folder", () => {
    const path = storeComponentManifestPath("ops-pulse");
    expect(storeComponentFromDoc(path, JSON.stringify(manifestOf("ops-pulse", "Ops Pulse")), "c9", "t")).toEqual({
      id: "ops-pulse",
      title: "Ops Pulse",
      version: "1.0.0",
      path,
      ref: "doc:components/ops-pulse/manifest.json",
      docVersion: "c9",
      updatedAt: "t",
    });
    expect(storeComponentFromDoc(path, JSON.stringify(manifestOf("other", "X")), "c", "t")).toBeNull();
    expect(storeComponentFromDoc(path, JSON.stringify({ ...manifestOf("ops-pulse", "X"), source: "bundled" }), "c", "t")).toBeNull();
    expect(storeComponentFromDoc(path, "{", "c", "t")).toBeNull();
    expect(storeComponentFromDoc(path, undefined, "c", "t")).toBeNull();
  });

  it("matches ⌘K terms against title and id, every word", () => {
    const c = { id: "ops-pulse", title: "Ops Pulse" };
    expect(matchesStoreComponent(c, "")).toBe(true);
    expect(matchesStoreComponent(c, "pulse")).toBe(true);
    expect(matchesStoreComponent(c, "OPS-PU")).toBe(true);
    expect(matchesStoreComponent(c, "ops board")).toBe(false);
    const items = cmdkComponentItems(
      [{ id: "ops-pulse", title: "Ops Pulse", version: "2.1.0", path: "p", ref: "doc:p", docVersion: "c", updatedAt: "" }],
      "ops-pulse",
    );
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      kind: "component",
      label: "Ops Pulse",
      meta: "Component · ops-pulse",
      rank: 0,
      resource: { ref: "doc:p", kind: "doc", id: "p" },
      at: null,
    });
  });
});

describe("⌘K component: filter", () => {
  const optionLabels = () => screen.queryAllByRole("option").map((o) => o.querySelector("[data-label]")?.textContent ?? "");
  const optionKinds = () => screen.queryAllByRole("option").map((o) => o.getAttribute("data-kind"));

  it("lists the store's valid components, filters them by text, and offers them in unfiltered search", async () => {
    const api = seededApi();
    const picks: CmdkItem[] = [];
    render(
      <AxeContext.Provider value={api}>
        <Cmdk me="owner" onPick={(i) => picks.push(i)} onClose={() => {}} />
      </AxeContext.Provider>,
    );
    await flush();
    const box = screen.getByRole("combobox");

    fireEvent.change(box, { target: { value: "components:" } });
    await eventually(() => expect(optionLabels()).toEqual(["Deploy Board", "Ops Pulse"]));
    expect(screen.getByTestId("cmdk-active-filter").getAttribute("data-filter")).toBe("component");
    expect(optionKinds()).toEqual(["component", "component"]);
    expect(box.getAttribute("placeholder")).toBe("Search store components…");
    expect(api.resourceReads.get("docs.list:components")).toBe(1);

    fireEvent.change(box, { target: { value: "pulse" } });
    await eventually(() => expect(optionLabels()).toEqual(["Ops Pulse"]));
    fireEvent.keyDown(box, { key: "Enter" });
    expect(picks.at(-1)?.resource?.ref).toBe("doc:components/ops-pulse/manifest.json");

    fireEvent.change(box, { target: { value: "nothing-like-it" } });
    await eventually(() => expect(screen.getByTestId("cmdk-empty").textContent).toContain("No components matching “nothing-like-it”"));

    // Without the pill, a typed term also finds components beside chats and resources.
    fireEvent.click(screen.getByRole("button", { name: "Remove Components filter" }));
    fireEvent.change(box, { target: { value: "deploy" } });
    await eventually(() => expect(optionLabels()).toContain("Deploy Board"));
  });

  it("lists Components under More with its prefix", async () => {
    const api = seededApi();
    render(
      <AxeContext.Provider value={api}>
        <Cmdk me="owner" onPick={() => {}} onClose={() => {}} />
      </AxeContext.Provider>,
    );
    await flush();
    fireEvent.click(screen.getByTestId("cmdk-filter-more"));
    const item = screen.getByRole("menuitemradio", { name: /Components/ });
    expect(item.textContent).toContain("component:");
    fireEvent.click(item);
    await eventually(() => expect(optionLabels()).toEqual(["Deploy Board", "Ops Pulse"]));
  });

  it("shows a calm empty state when the store has no components", async () => {
    const api = new MockApi(new Map(), false);
    render(
      <AxeContext.Provider value={api}>
        <Cmdk me="owner" onPick={() => {}} onClose={() => {}} />
      </AxeContext.Provider>,
    );
    await flush();
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "component:" } });
    await eventually(() => expect(screen.getByTestId("cmdk-empty").textContent).toContain("No components in the store"));
  });
});

/** MockApi plus Main's manifest loader over its docs. */
function withLoader(api: MockApi) {
  const componentLoadManifest = vi.fn(async (ref: string) => {
    const doc = api.docs.get(ref.replace(/^doc:/, ""));
    if (!doc?.content) return { ok: false as const, status: 404, error: "doc not found" };
    return { ok: true as const, value: JSON.parse(doc.content) as ComponentManifest };
  });
  Object.assign(api, { componentLoadManifest });
  return componentLoadManifest;
}

describe("mounting a store component from its manifest ref", () => {
  const ref = "doc:components/ops-pulse/manifest.json";

  it("opens the component itself as a pane or tab, and the manifest doc in preview", async () => {
    const api = seededApi();
    const load = withLoader(api);
    const workspace = createWorkspaceStore();
    const hud = createHud({ form: "side" });
    const ctx = { api: api as unknown as AxeApi, workspace, hud };

    const pane = await dispatchAppLink(ref, ctx);
    expect(pane).toMatchObject({ ok: true, action: "pane", position: "fill" });
    expect(load).toHaveBeenCalledWith(ref);
    const ws = workspace.getState();
    const opened = Object.values(ws.panes)[0];
    expect(opened).toMatchObject({ componentId: "ops-pulse", version: "2.1.0", manifestRef: ref });
    expect(ws.registry.get("ops-pulse")?.trustTier).toBe(2);

    const tab = await dispatchAppLink(ref, ctx, { newTab: true });
    expect(tab).toMatchObject({ ok: true, action: "pane" });
    expect(workspace.getState().tabs).toHaveLength(2);

    expect(await dispatchAppLink(ref, ctx, { preview: true })).toMatchObject({ action: "preview", kind: "doc" });
    expect(hud.getState().preview).toMatchObject({ kind: "doc", path: "components/ops-pulse/manifest.json" });

    // Other docs in the component's folder stay docs.
    await dispatchAppLink("doc:components/ops-pulse/README.md", ctx, { newTab: true });
    expect(Object.values(workspace.getState().panes)[0].componentId).toBe("axe.doc");
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("falls back to the doc viewer without Main's loader and reports a failed load", async () => {
    const api = seededApi();
    const workspace = createWorkspaceStore();
    const ctx = { api: api as unknown as AxeApi, workspace, hud: createHud({ form: "side" }) };
    await dispatchAppLink(ref, ctx);
    expect(Object.values(workspace.getState().panes)[0]?.componentId).toBe("axe.doc");

    const load = withLoader(api);
    load.mockResolvedValueOnce({ ok: false, status: 404, error: "doc not found" });
    expect(await dispatchAppLink("doc:components/gone/manifest.json", ctx, { newTab: true })).toEqual({
      ok: false,
      reason: "open_failed",
      message: "doc not found",
    });
    expect(await dispatchAppLink("doc:components/mismatch/manifest.json", ctx, { newTab: true })).toMatchObject({
      ok: false,
      message: "manifest id other does not match component mismatch",
    });
  });

  it("mounts from a ⌘K pick in the app", async () => {
    const api = seededApi();
    api.chats = [chatOf(1, ["owner", "bot:alex"], { updated_at: "2026-12-18T12:00:00Z" })];
    withLoader(api);
    const hud = createHud({ form: "side" });
    const workspace = createWorkspaceStore();
    render(<App api={api} hud={hud} workspace={workspace} recorder={new FakeMic()} />);
    await eventually(() => expect(document.querySelector("[data-composer-input]")).toBeTruthy());
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    await eventually(() => expect(screen.getByRole("combobox")).toBeTruthy());
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "component: ops" } });
    await eventually(() => expect(screen.getByRole("option", { name: /Ops Pulse/ })).toBeTruthy());
    fireEvent.keyDown(screen.getByRole("combobox"), { key: "Enter" });
    await eventually(() => {
      const panes = Object.values(workspace.getState().panes);
      expect(panes).toHaveLength(1);
      expect(panes[0]).toMatchObject({ componentId: "ops-pulse", manifestRef: ref });
    });
  });

  it("labels the Preview Modal's Open in pane for a component manifest", async () => {
    const api = seededApi();
    const promote = vi.fn();
    const hud = createHud({ form: "side" });
    render(
      <AxeContext.Provider value={api}>
        <WorkspaceContext.Provider value={createWorkspaceStore()}>
          <PreviewModalHost hud={hud}>
            <PreviewModal
              item={{ kind: "doc", path: "components/ops-pulse/manifest.json", target: ref }}
              onClose={() => {}}
              onPromotePane={promote}
              onPromoteNewTab={() => {}}
            />
          </PreviewModalHost>
        </WorkspaceContext.Provider>
      </AxeContext.Provider>,
    );
    const open = await screen.findByTestId("preview-open-pane");
    expect(open.getAttribute("title")).toBe("Open this component in a canvas pane");
    expect(open.getAttribute("data-component")).toBe("true");
    fireEvent.click(open);
    expect(promote).toHaveBeenCalledWith(ref, undefined);
  });
});

function PreviewModalHost({ hud, children }: { hud: ReturnType<typeof createHud>; children: ReactNode }) {
  return <HudContext.Provider value={hud}>{children}</HudContext.Provider>;
}

describe("removed store component", () => {
  function paneState(paneId: string): ComponentPaneState {
    return {
      paneId,
      componentId: "ops-pulse",
      version: OPS_PULSE_CONTRACT_FIXTURE.version,
      status: "ready",
      error: null,
      readiness: "ready",
      attached: true,
      visible: true,
      osProcessId: 1,
      authorizedViews: [],
      activeSubscriptions: 0,
      pausedSubscriptions: 0,
      blockedEvents: [],
    };
  }

  it("shows a calm removed state, hides the view, and comes back when the doc returns", async () => {
    const workspace = createWorkspaceStore();
    expect(workspace.getState().registry.registerStore(OPS_PULSE_CONTRACT_FIXTURE).ok).toBe(true);
    let onList: ((snap: { status: string; docs: { path: string }[] }) => void) | null = null;
    const setReadiness = vi.fn();
    const setTitle = vi.fn();
    const componentSetBounds = vi.fn();
    const api = {
      componentMount: vi.fn(async (paneId: string) => ({ ok: true as const, value: paneState(paneId) })),
      componentDestroy: vi.fn(),
      componentSetBounds,
      componentUpdateEnv: vi.fn(),
      componentUpdateConfig: vi.fn(),
      onComponentEvent: () => () => {},
    } as unknown as AxeApi;
    const host = {
      paneId: "pane_c",
      windowId: "w",
      theme: "dark",
      reducedMotion: false,
      focused: false,
      visible: true,
      hub: {
        subscribe: (spec: { kind: string }, cb: (snap: never) => void) => {
          if (spec.kind === "docs.list") onList = cb as never;
          return () => {};
        },
        touch: () => {},
      },
      setReadiness,
      setTitle,
      onResize: () => () => {},
      onVisibilityChange: () => () => {},
      openResource: () => {},
      getConfig: () => ({ configRev: 1, config: {}, bindings: {} }),
      onConfigChange: () => () => {},
      getState: () => undefined,
      setState: () => {},
    } as unknown as CanvasBoxHost;
    const path = "components/ops-pulse/manifest.json";
    const pane = {
      paneId: "pane_c",
      componentId: "ops-pulse",
      version: OPS_PULSE_CONTRACT_FIXTURE.version,
      manifestRef: `doc:${path}`,
    } as PaneInstance;
    render(
      <AxeContext.Provider value={api}>
        <WorkspaceContext.Provider value={workspace}>
          <GeneratedComponentPane pane={pane} host={host} />
        </WorkspaceContext.Provider>
      </AxeContext.Provider>,
    );
    await eventually(() => expect(onList).not.toBeNull());

    act(() => onList?.({ status: "ready", docs: [] }));
    const removed = await screen.findByTestId("generated-removed-pane_c");
    expect(removed.textContent).toContain("Removed from the store");
    expect(removed.textContent).toContain("Ops Pulse is no longer saved.");
    expect(removed.textContent).not.toMatch(/axe |doc rm|CLI/);
    expect(removed.querySelector("button")).toBeNull();
    expect(workspace.getState().removedComponents).toEqual({ "ops-pulse": true });
    expect(setReadiness).toHaveBeenLastCalledWith("stale", "Removed from the store");
    expect(setTitle).toHaveBeenLastCalledWith("Ops Pulse", { text: "Removed", tone: "neutral" });
    expect(componentSetBounds).toHaveBeenLastCalledWith("pane_c", { x: 0, y: 0, width: 0, height: 0 }, false);

    // A listing error is not a removal; the doc coming back restores the pane.
    act(() => onList?.({ status: "error", docs: [] }));
    expect(screen.getByTestId("generated-removed-pane_c")).toBeTruthy();
    act(() => onList?.({ status: "ready", docs: [{ path }] }));
    await eventually(() => expect(screen.queryByTestId("generated-removed-pane_c")).toBeNull());
    expect(workspace.getState().removedComponents).toEqual({});
  });

  it("leaves a removed component out of the saved workspace so the next start prunes its pane", () => {
    const workspace = createWorkspaceStore();
    const ws = workspace.getState();
    expect(ws.registry.registerStore(OPS_PULSE_CONTRACT_FIXTURE).ok).toBe(true);
    const doc = ws.openAutoSplitPane({ componentId: "axe.doc", bindings: { path: "guides/a.md" } });
    expect(doc.ok).toBe(true);
    const comp = workspace.getState().openAutoSplitPane({
      componentId: "ops-pulse",
      bindings: {},
      manifestRef: "doc:components/ops-pulse/manifest.json",
    });
    expect(comp.ok).toBe(true);
    expect(workspace.getState().root?.type).toBe("split");

    // Still in the store: a restart keeps both panes.
    const kept = createWorkspaceStore();
    kept.getState().hydrate(JSON.parse(JSON.stringify(workspace.getState().serialize())));
    expect(Object.keys(kept.getState().panes)).toHaveLength(2);

    workspace.getState().setStoreComponentRemoved("ops-pulse", true);
    const saved = JSON.parse(JSON.stringify(workspace.getState().serialize()));
    expect(saved.storeManifests).toBeUndefined();

    const next = createWorkspaceStore();
    next.getState().hydrate(saved);
    const s = next.getState();
    expect(Object.values(s.panes).map((p) => p.componentId)).toEqual(["axe.doc"]);
    // The split collapsed onto the surviving doc pane.
    expect(s.root?.type).toBe("leaf");
    expect(s.removedComponents).toEqual({});
  });
});
