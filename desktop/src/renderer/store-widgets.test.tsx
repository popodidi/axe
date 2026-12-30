// @vitest-environment jsdom
/**
 * Store widgets (canvas widgets plan, PR 5): the
 * `widgets/<id>/manifest.json` convention, discovery through the
 * `docs.list` hub view, the ⌘K `widget:` filter, mounting from a
 * `doc:widgets/<id>/manifest.json` ref (⌘K pick, Preview Modal "Open in
 * pane"), and the calm removed state with its `pruneLayout` cleanup.
 */
import type { ReactNode } from "react";
import { ToastProvider } from "@axe-os/ui";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DocBody } from "../shared/api-types";
import type { CanvasBoxHost, WidgetManifest, PaneInstance } from "../shared/canvas/contract";
import { OPS_PULSE_CONTRACT_FIXTURE } from "../shared/canvas/presets";
import {
  matchesStoreWidget,
  storeWidgetIdFromPath,
  storeWidgetManifestPath,
  storeWidgetRef,
} from "@axe-os/client-core";
import type { WidgetPaneState } from "../shared/widget-sandbox";
import type { AxeApi } from "../shared/ipc";
import { chatOf, FakeMic, MockApi } from "../test/mock-api";
import { eventually } from "../test/render";
import { AxeContext } from "./api";
import { App } from "./app";
import { GeneratedWidgetPane } from "./canvas/presets/generated-widget-pane";
import { storeWidgetFromDoc } from "./canvas/store-widgets";
import { CMDK_OVERVIEWS } from "@axe-os/client-core";
import { cmdkWidgetItems, Cmdk, type CmdkItem } from "./components/cmdk";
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

function manifestOf(id: string, title: string, version = "1.0.0"): WidgetManifest {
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

/** A MockApi whose store holds two valid widgets plus docs that must not list. */
function seededApi() {
  const api = new MockApi(new Map(), false);
  const put = (d: DocBody) => api.docs.set(d.path, d);
  put(docOf(storeWidgetManifestPath("ops-pulse"), manifestOf("ops-pulse", "Ops Pulse", "2.1.0")));
  put(docOf(storeWidgetManifestPath("deploy-board"), manifestOf("deploy-board", "Deploy Board")));
  // Not listed: id differs from its folder, invalid JSON, a README, a bundled id.
  put(docOf(storeWidgetManifestPath("mismatch"), manifestOf("other", "Mismatch")));
  put(docOf(storeWidgetManifestPath("broken"), "{not json"));
  put(docOf("widgets/ops-pulse/README.md", "# Ops Pulse"));
  put(docOf("widgets/axe.tasks/manifest.json", { ...manifestOf("axe.tasks", "Fake") }));
  put(docOf("guides/quantum.md", "# Quantum"));
  return api;
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("store widget convention", () => {
  it("maps ids to manifest paths and refs and back, rejecting other paths and bundled ids", () => {
    expect(storeWidgetManifestPath("ops-pulse")).toBe("widgets/ops-pulse/manifest.json");
    expect(storeWidgetRef("ops-pulse")).toBe("doc:widgets/ops-pulse/manifest.json");
    expect(storeWidgetIdFromPath("widgets/ops-pulse/manifest.json")).toBe("ops-pulse");
    expect(storeWidgetIdFromPath("/widgets/ops-pulse/manifest.json")).toBe("ops-pulse");
    expect(storeWidgetIdFromPath("widgets/ops-pulse/README.md")).toBeNull();
    expect(storeWidgetIdFromPath("widgets/a/b/manifest.json")).toBeNull();
    expect(storeWidgetIdFromPath("widgets/Ops/manifest.json")).toBeNull();
    expect(storeWidgetIdFromPath("widgets/axe.tasks/manifest.json")).toBeNull();
    expect(storeWidgetIdFromPath("guides/manifest.json")).toBeNull();
  });

  it("reads only valid store manifests whose id matches the folder", () => {
    const path = storeWidgetManifestPath("ops-pulse");
    expect(storeWidgetFromDoc(path, JSON.stringify(manifestOf("ops-pulse", "Ops Pulse")), "c9", "t")).toEqual({
      id: "ops-pulse",
      title: "Ops Pulse",
      version: "1.0.0",
      path,
      ref: "doc:widgets/ops-pulse/manifest.json",
      docVersion: "c9",
      updatedAt: "t",
    });
    expect(storeWidgetFromDoc(path, JSON.stringify(manifestOf("other", "X")), "c", "t")).toBeNull();
    expect(storeWidgetFromDoc(path, JSON.stringify({ ...manifestOf("ops-pulse", "X"), source: "bundled" }), "c", "t")).toBeNull();
    expect(storeWidgetFromDoc(path, "{", "c", "t")).toBeNull();
    expect(storeWidgetFromDoc(path, undefined, "c", "t")).toBeNull();
  });

  it("matches ⌘K terms against title and id, every word", () => {
    const c = { id: "ops-pulse", title: "Ops Pulse" };
    expect(matchesStoreWidget(c, "")).toBe(true);
    expect(matchesStoreWidget(c, "pulse")).toBe(true);
    expect(matchesStoreWidget(c, "OPS-PU")).toBe(true);
    expect(matchesStoreWidget(c, "ops board")).toBe(false);
    const items = cmdkWidgetItems(
      [{ id: "ops-pulse", title: "Ops Pulse", version: "2.1.0", path: "p", ref: "doc:p", docVersion: "c", updatedAt: "" }],
      "ops-pulse",
    );
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      kind: "widget",
      label: "Ops Pulse",
      meta: "Widget · ops-pulse",
      rank: 0,
      resource: { ref: "widget:ops-pulse", kind: "doc", id: "p" },
      at: null,
    });
  });
});

describe("⌘K widget: filter", () => {
  const optionLabels = () => screen.queryAllByRole("option").map((o) => o.querySelector("[data-label]")?.textContent ?? "");
  const optionHints = () => screen.queryAllByRole("option").map((o) => o.querySelector("[data-hint]")?.textContent ?? "");
  const bundled = CMDK_OVERVIEWS.map((v) => v.label);
  const openWidgetFilter = async (api: MockApi) => {
    render(
      <AxeContext.Provider value={api}>
        <Cmdk me="owner" onPick={() => {}} onClose={() => {}} />
      </AxeContext.Provider>,
    );
    await flush();
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "widget:" } });
    await flush();
  };
  const type = (value: string) => fireEvent.change(screen.getByRole("combobox"), { target: { value } });

  it("lists the bundled views, then the store's valid widgets, filters them by text, and offers them in unfiltered search", async () => {
    const api = seededApi();
    const picks: CmdkItem[] = [];
    render(
      <AxeContext.Provider value={api}>
        <Cmdk me="owner" onPick={(i) => picks.push(i)} onClose={() => {}} />
      </AxeContext.Provider>,
    );
    await flush();
    const box = screen.getByRole("combobox");

    fireEvent.change(box, { target: { value: "widgets:" } });
    await eventually(() => expect(optionLabels()).toEqual([...bundled, "Deploy Board", "Ops Pulse"]));
    expect(screen.getByTestId("cmdk-active-filter").getAttribute("data-filter")).toBe("widget");
    expect(optionHints()).toEqual([...CMDK_OVERVIEWS.map((v) => `Built-in · ${v.hint}`), "Widget · deploy-board", "Widget · ops-pulse"]);
    expect(box.getAttribute("placeholder")).toBe("Search widgets…");
    expect(api.resourceReads.get("docs.list:widgets")).toBe(1);

    fireEvent.change(box, { target: { value: "fleet" } });
    await eventually(() => expect(optionLabels()).toEqual(["Fleet"]));
    fireEvent.keyDown(box, { key: "Enter" });
    expect(picks.at(-1)).toMatchObject({ overview: "axe.fleet" });

    fireEvent.change(box, { target: { value: "ops-pulse" } });
    await eventually(() => expect(optionLabels()).toEqual(["Ops Pulse"]));
    fireEvent.keyDown(box, { key: "Enter" });
    expect(picks.at(-1)?.resource?.ref).toBe("widget:ops-pulse");

    fireEvent.change(box, { target: { value: "nothing-like-it" } });
    await eventually(() => expect(screen.getByTestId("cmdk-empty").textContent).toContain("No widgets matching “nothing-like-it”"));

    // Without the pill, a typed term also finds widgets beside chats and resources.
    fireEvent.click(screen.getByRole("button", { name: "Remove Widgets filter" }));
    fireEvent.change(box, { target: { value: "deploy" } });
    await eventually(() => expect(optionLabels()).toContain("Deploy Board"));
  });

  it("lists Widgets under More with its prefix", async () => {
    const api = seededApi();
    render(
      <AxeContext.Provider value={api}>
        <Cmdk me="owner" onPick={() => {}} onClose={() => {}} />
      </AxeContext.Provider>,
    );
    await flush();
    fireEvent.click(screen.getByTestId("cmdk-filter-more"));
    const item = screen.getByRole("menuitemradio", { name: /Widgets/ });
    expect(item.textContent).toContain("widget:");
    fireEvent.click(item);
    await eventually(() => expect(optionLabels()).toEqual([...bundled, "Deploy Board", "Ops Pulse"]));
  });

  it("narrows both kinds from the first letters, by name and id", async () => {
    await openWidgetFilter(seededApi());
    await eventually(() => expect(optionLabels()).toContain("Ops Pulse"));
    type("att");
    expect(optionLabels()).toEqual(["Attention"]);
    type("axe.cost");
    expect(optionLabels()).toEqual(["Cost & Usage"]);
    type("board");
    expect(optionLabels()).toEqual(expect.arrayContaining(["Tasks", "Deploy Board"]));
    expect(optionLabels()).not.toContain("Fleet");
  });

  it("offers the bundled views when the store has no widgets", async () => {
    await openWidgetFilter(new MockApi(new Map(), false));
    await eventually(() => expect(screen.getByRole("listbox").getAttribute("aria-busy")).toBe("false"));
    expect(optionLabels()).toEqual(bundled);
    type("nothing-like-it");
    expect(screen.getByTestId("cmdk-empty").textContent).toContain("No widgets matching “nothing-like-it”");
  });

  it("offers the bundled views while the store list is loading", async () => {
    const api = seededApi();
    api.docsListReply = new Promise(() => {});
    await openWidgetFilter(api);
    expect(optionLabels()).toEqual(bundled);
    expect(screen.getByRole("status").textContent).toBe("Loading store widgets…");
    type("fleet");
    expect(optionLabels()).toEqual(["Fleet"]);
    // Not "No widgets": the store may still have a match.
    type("ops");
    expect(optionLabels()).toEqual([]);
    expect(screen.getByRole("status").textContent).toBe("Loading…");
  });

  it("offers the bundled views beside the error when the store list fails", async () => {
    const api = seededApi();
    api.docsListReply = Promise.resolve({ ok: false, status: 500, error: "store down" });
    await openWidgetFilter(api);
    await eventually(() => expect(screen.getByTestId("cmdk-widget-error").textContent).toContain("store down"));
    expect(optionLabels()).toEqual(bundled);
  });
});

/** MockApi plus Main's manifest loader over its docs. */
function withLoader(api: MockApi) {
  const widgetLoadManifest = vi.fn(async (ref: string) => {
    const doc = api.docs.get(ref.replace(/^doc:/, ""));
    if (!doc?.content) return { ok: false as const, status: 404, error: "doc not found" };
    return { ok: true as const, value: JSON.parse(doc.content) as WidgetManifest };
  });
  Object.assign(api, { widgetLoadManifest });
  return widgetLoadManifest;
}

describe("mounting a store widget from its manifest ref", () => {
  const ref = "doc:widgets/ops-pulse/manifest.json";

  it("opens the widget itself as a pane or tab, and the manifest doc in preview", async () => {
    const api = seededApi();
    const load = withLoader(api);
    const workspace = createWorkspaceStore();
    const hud = createHud({ form: "side" });
    const ctx = { api: api as unknown as AxeApi, workspace, hud };

    const pane = await dispatchAppLink(ref, ctx, { pane: true });
    expect(pane).toMatchObject({ ok: true, action: "pane", position: "fill" });
    expect(load).toHaveBeenCalledWith(ref);
    const ws = workspace.getState();
    const opened = Object.values(ws.panes)[0];
    expect(opened).toMatchObject({ widgetId: "ops-pulse", version: "2.1.0", manifestRef: ref });
    expect(ws.registry.get("ops-pulse")?.trustTier).toBe(2);

    const tab = await dispatchAppLink(ref, ctx, { newTab: true });
    expect(tab).toMatchObject({ ok: true, action: "pane" });
    expect(workspace.getState().tabs).toHaveLength(2);

    expect(await dispatchAppLink(ref, ctx)).toMatchObject({ action: "preview", kind: "doc" });
    expect(hud.getState().preview).toMatchObject({ kind: "doc", path: "widgets/ops-pulse/manifest.json" });

    // Other docs in the widget's folder stay docs.
    await dispatchAppLink("doc:widgets/ops-pulse/README.md", ctx, { newTab: true });
    expect(Object.values(workspace.getState().panes)[0].widgetId).toBe("axe.doc");
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("falls back to the doc viewer without Main's loader and reports a failed load", async () => {
    const api = seededApi();
    const workspace = createWorkspaceStore();
    const ctx = { api: api as unknown as AxeApi, workspace, hud: createHud({ form: "side" }) };
    await dispatchAppLink(ref, ctx, { pane: true });
    expect(Object.values(workspace.getState().panes)[0]?.widgetId).toBe("axe.doc");

    const load = withLoader(api);
    load.mockResolvedValueOnce({ ok: false, status: 404, error: "doc not found" });
    expect(await dispatchAppLink("doc:widgets/gone/manifest.json", ctx, { newTab: true })).toEqual({
      ok: false,
      reason: "open_failed",
      message: "doc not found",
    });
    expect(await dispatchAppLink("doc:widgets/mismatch/manifest.json", ctx, { newTab: true })).toMatchObject({
      ok: false,
      message: "manifest id other does not match widget mismatch",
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
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "widget: ops" } });
    await eventually(() => expect(screen.getByRole("option", { name: /Ops Pulse/ })).toBeTruthy());
    fireEvent.keyDown(screen.getByRole("combobox"), { key: "Enter" });
    await eventually(() => {
      const panes = Object.values(workspace.getState().panes);
      expect(panes).toHaveLength(1);
      expect(panes[0]).toMatchObject({ widgetId: "ops-pulse", manifestRef: ref });
    });
  });

  it("labels the Preview Modal's Open in pane for a widget manifest", async () => {
    const api = seededApi();
    const promote = vi.fn();
    const hud = createHud({ form: "side" });
    render(
      <AxeContext.Provider value={api}>
        <WorkspaceContext.Provider value={createWorkspaceStore()}>
          <ToastProvider>
            <PreviewModalHost hud={hud}>
              <PreviewModal
                item={{ kind: "doc", path: "widgets/ops-pulse/manifest.json", target: ref }}
                onClose={() => {}}
                onPromotePane={promote}
                onPromoteNewTab={() => {}}
              />
            </PreviewModalHost>
          </ToastProvider>
        </WorkspaceContext.Provider>
      </AxeContext.Provider>,
    );
    const open = await screen.findByTestId("preview-open-pane");
    expect(open.getAttribute("title")).toBe("Open this widget in a canvas pane");
    expect(open.getAttribute("data-widget")).toBe("true");
    fireEvent.click(open);
    expect(promote).toHaveBeenCalledWith(ref, {});
  });
});

function PreviewModalHost({ hud, children }: { hud: ReturnType<typeof createHud>; children: ReactNode }) {
  return <HudContext.Provider value={hud}>{children}</HudContext.Provider>;
}

describe("removed store widget", () => {
  function paneState(paneId: string): WidgetPaneState {
    return {
      paneId,
      widgetId: "ops-pulse",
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
    const widgetSetBounds = vi.fn();
    const api = {
      widgetMount: vi.fn(async (paneId: string) => ({ ok: true as const, value: paneState(paneId) })),
      widgetDestroy: vi.fn(),
      widgetSetBounds,
      widgetUpdateEnv: vi.fn(),
      widgetUpdateConfig: vi.fn(),
      onWidgetEvent: () => () => {},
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
    const path = "widgets/ops-pulse/manifest.json";
    const pane = {
      paneId: "pane_c",
      widgetId: "ops-pulse",
      version: OPS_PULSE_CONTRACT_FIXTURE.version,
      manifestRef: `doc:${path}`,
    } as PaneInstance;
    render(
      <AxeContext.Provider value={api}>
        <WorkspaceContext.Provider value={workspace}>
          <GeneratedWidgetPane pane={pane} host={host} />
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
    expect(workspace.getState().removedWidgets).toEqual({ "ops-pulse": true });
    expect(setReadiness).toHaveBeenLastCalledWith("stale", "Removed from the store");
    expect(setTitle).toHaveBeenLastCalledWith("Ops Pulse", { text: "Removed", tone: "neutral" });
    expect(widgetSetBounds).toHaveBeenLastCalledWith("pane_c", { x: 0, y: 0, width: 0, height: 0 }, false);

    // A listing error is not a removal; the doc coming back restores the pane.
    act(() => onList?.({ status: "error", docs: [] }));
    expect(screen.getByTestId("generated-removed-pane_c")).toBeTruthy();
    act(() => onList?.({ status: "ready", docs: [{ path }] }));
    await eventually(() => expect(screen.queryByTestId("generated-removed-pane_c")).toBeNull());
    expect(workspace.getState().removedWidgets).toEqual({});
  });

  it("leaves a removed widget out of the saved workspace so the next start prunes its pane", () => {
    const workspace = createWorkspaceStore();
    const ws = workspace.getState();
    expect(ws.registry.registerStore(OPS_PULSE_CONTRACT_FIXTURE).ok).toBe(true);
    const doc = ws.openAutoSplitPane({ widgetId: "axe.doc", bindings: { path: "guides/a.md" } });
    expect(doc.ok).toBe(true);
    const comp = workspace.getState().openAutoSplitPane({
      widgetId: "ops-pulse",
      bindings: {},
      manifestRef: "doc:widgets/ops-pulse/manifest.json",
    });
    expect(comp.ok).toBe(true);
    expect(workspace.getState().root?.type).toBe("split");

    // Still in the store: a restart keeps both panes.
    const kept = createWorkspaceStore();
    kept.getState().hydrate(JSON.parse(JSON.stringify(workspace.getState().serialize())));
    expect(Object.keys(kept.getState().panes)).toHaveLength(2);

    workspace.getState().setStoreWidgetRemoved("ops-pulse", true);
    const saved = JSON.parse(JSON.stringify(workspace.getState().serialize()));
    expect(saved.storeManifests).toBeUndefined();

    const next = createWorkspaceStore();
    next.getState().hydrate(saved);
    const s = next.getState();
    expect(Object.values(s.panes).map((p) => p.widgetId)).toEqual(["axe.doc"]);
    // The split collapsed onto the surviving doc pane.
    expect(s.root?.type).toBe("leaf");
    expect(s.removedWidgets).toEqual({});
  });
});

describe("a workspace saved with one manifest's version and another's bundle", () => {
  const ref = "doc:widgets/ops-pulse/manifest.json";
  const nextRef = `blob:${"c".repeat(64)}`;
  const next: WidgetManifest = { ...OPS_PULSE_CONTRACT_FIXTURE, version: "2.2.0", entry: { kind: "blob", ref: nextRef } };

  function savedWith(version: string) {
    const from = createWorkspaceStore();
    from.getState().registry.registerStore(OPS_PULSE_CONTRACT_FIXTURE);
    from.getState().openAutoSplitPane({ widgetId: "ops-pulse", bindings: {}, manifestRef: ref });
    const saved = JSON.parse(JSON.stringify(from.getState().serialize())) as { tabs: { panes: Record<string, PaneInstance> }[] };
    for (const p of Object.values(saved.tabs[0].panes)) p.version = version;
    return saved;
  }

  async function start(saved: unknown, published: WidgetManifest | null) {
    const api = seededApi();
    api.docs.delete("widgets/ops-pulse/manifest.json");
    if (published) api.docs.set("widgets/ops-pulse/manifest.json", docOf("widgets/ops-pulse/manifest.json", published));
    const load = withLoader(api);
    vi.spyOn(api, "getWorkspace").mockResolvedValue(saved);
    const workspace = createWorkspaceStore();
    render(<App api={api} hud={createHud({ form: "side" })} workspace={workspace} recorder={new FakeMic()} />);
    await eventually(() => expect(Object.keys(workspace.getState().panes)).toHaveLength(1));
    return { load, pane: () => Object.values(workspace.getState().panes)[0], registered: () => workspace.getState().registry.get("ops-pulse")?.manifest };
  }

  it("starts with the store's manifest", async () => {
    const { load, pane, registered } = await start(savedWith("2.2.0"), next);
    await eventually(() => expect(pane()).toMatchObject({ version: "2.2.0", entryRef: nextRef }));
    expect(registered()).toMatchObject({ version: "2.2.0", entry: { ref: nextRef } });
    expect(load).toHaveBeenCalledWith(ref);
  });

  it("keeps the saved manifest, version and bundle, when the store's does not load", async () => {
    const { load, pane } = await start(savedWith("2.2.0"), null);
    await eventually(() => expect(load).toHaveBeenCalledTimes(1));
    await flush();
    expect(pane()).toMatchObject({ version: "2.0.0", entryRef: (OPS_PULSE_CONTRACT_FIXTURE.entry as { ref: string }).ref });
  });

  it("leaves a pane that agrees with its manifest to Update available", async () => {
    const { load, pane } = await start(savedWith("2.0.0"), next);
    await flush();
    expect(load).not.toHaveBeenCalled();
    expect(pane().version).toBe("2.0.0");
  });
});
