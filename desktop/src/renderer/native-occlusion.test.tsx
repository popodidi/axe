// @vitest-environment jsdom
/**
 * Native canvas panes (browser, store component) stay attached unless
 * something really covers the canvas, and come back after Main drops their
 * views on a client reconnect (task 4205: an `axe.browser` pane stuck on
 * "Browser view paused" with only the side chat and a node banner showing).
 */
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CanvasBoxHost, PaneInstance } from "../shared/canvas/contract";
import { OPS_PULSE_CONTRACT_FIXTURE } from "../shared/canvas/presets";
import type { ComponentEvent, ComponentPaneState } from "../shared/component-sandbox";
import { FakeMic, MockApi } from "../test/mock-api";
import { eventually, settle } from "../test/render";
import type { AxeApi } from "../shared/ipc";
import { AxeContext } from "./api";
import { App } from "./app";
import { GeneratedComponentPane } from "./canvas/presets/generated-component-pane";
import { createHud } from "./hud-store";
import { dispatchAppLink } from "./link-router";
import { overlayCoversCanvas } from "./native-occlusion";
import { createWorkspaceStore, WorkspaceContext } from "./workspace-store";

if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

// jsdom has no layout: the canvas sits left of a 400 px side chat in a
// 1400x900 window, and an element's box comes from its `data-box`.
const CANVAS = { x: 0, y: 40, width: 1000, height: 860 };
const rect = ({ x, y, width, height }: { x: number; y: number; width: number; height: number }) =>
  ({ x, y, width, height, left: x, top: y, right: x + width, bottom: y + height, toJSON: () => ({}) }) as DOMRect;
const realRect = Element.prototype.getBoundingClientRect;
beforeEach(() => {
  Element.prototype.getBoundingClientRect = function (this: Element) {
    if (this.getAttribute("data-testid") === "canvas-workspace") return rect(CANVAS);
    const box = this.getAttribute("data-box");
    if (box) {
      const [x, y, width, height] = box.split(",").map(Number);
      return rect({ x, y, width, height });
    }
    return realRect.call(this);
  };
});
afterEach(() => {
  Element.prototype.getBoundingClientRect = realRect;
  document.querySelectorAll("[data-box]").forEach((el) => el.remove());
  cleanup();
});

function overlay(role: string, box: string, attrs: Record<string, string> = {}, parent: HTMLElement = document.body) {
  const el = document.createElement("div");
  el.setAttribute("role", role);
  el.setAttribute("data-box", box);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  parent.appendChild(el);
  return el;
}

async function withBrowserPane() {
  const api = new MockApi();
  const workspace = createWorkspaceStore();
  const hud = createHud();
  render(<App api={api} workspace={workspace} hud={hud} recorder={new FakeMic()} />);
  await settle();
  await dispatchAppLink("https://example.com/docs", { api, workspace, hud, serverHost: "127.0.0.1:8790", serverUrl: "http://127.0.0.1:8790" });
  await eventually(() => expect(api.calls.filter((c) => c.method === "browserMount")).toHaveLength(1));
  const paneId = Object.values(workspace.getState().panes)[0].paneId;
  await settle();
  return { api, paneId };
}

describe("overlayCoversCanvas", () => {
  it("counts only dialogs and menus rendered over the canvas", () => {
    document.body.innerHTML = '<div data-testid="canvas-workspace"></div>';
    expect(overlayCoversCanvas(document)).toBe(false);
    // Mounted but hidden: `hidden`, inside a hidden canvas tab, `visibility: hidden`
    // (a popup whose anchor scrolled away), zero-size, or inside an inert subtree.
    overlay("dialog", "100,100,300,200", { hidden: "" });
    const tab = document.createElement("div");
    tab.setAttribute("hidden", "");
    document.body.appendChild(tab);
    overlay("menu", "100,100,300,200", {}, tab);
    overlay("dialog", "100,100,300,200", { style: "visibility: hidden" });
    overlay("alertdialog", "100,100,0,0");
    // Rendered, but over the side chat only.
    overlay("dialog", "1050,80,300,400");
    expect(overlayCoversCanvas(document)).toBe(false);
    // Rendered over the canvas.
    const menu = overlay("menu", "900,80,200,120");
    expect(overlayCoversCanvas(document)).toBe(true);
    menu.remove();
    expect(overlayCoversCanvas(document)).toBe(false);
  });
});

describe("native pane occlusion", () => {
  it("keeps the pane attached under hidden overlays, detaches for a covering dialog and reattaches when it closes", async () => {
    const { api } = await withBrowserPane();
    expect(api.browserOccluded).toBe(false);

    const hidden = overlay("dialog", "100,100,400,300", { hidden: "" });
    overlay("menu", "200,200,160,120", { style: "visibility: hidden" });
    overlay("dialog", "1050,80,300,400");
    await settle();
    expect(api.browserOccluded).toBe(false);

    // A visible dialog over the canvas detaches it; closing it reattaches.
    const modal = overlay("dialog", "0,0,1400,900");
    await eventually(() => expect(api.browserOccluded).toBe(true));
    act(() => modal.remove());
    await eventually(() => expect(api.browserOccluded).toBe(false));

    // Showing or hiding a mounted overlay is an attribute change, not a DOM insertion.
    act(() => hidden.removeAttribute("hidden"));
    await eventually(() => expect(api.browserOccluded).toBe(true));
    act(() => hidden.setAttribute("hidden", ""));
    await eventually(() => expect(api.browserOccluded).toBe(false));
  });

  it("stays occluded while Full chat glides out after a hide, then reattaches; reduced motion at once (task 4259)", async () => {
    const api = new MockApi();
    const workspace = createWorkspaceStore();
    const hud = createHud();
    render(<App api={api} workspace={workspace} hud={hud} recorder={new FakeMic()} />);
    await settle();
    await dispatchAppLink("https://example.com/docs", { api, workspace, hud, serverHost: "127.0.0.1:8790", serverUrl: "http://127.0.0.1:8790" });
    await eventually(() => expect(api.browserOccluded).toBe(false));
    act(() => hud.getState().setForm("full"));
    await eventually(() => expect(api.browserOccluded).toBe(true));

    // The exiting Full chat still covers the canvas for one --companion-duration (275 ms fallback).
    const hiddenAt = performance.now();
    act(() => hud.getState().toggleChatVisibility());
    await settle();
    expect(hud.getState().form).toBe("hidden");
    expect(api.browserOccluded).toBe(true);
    await eventually(() => expect(api.browserOccluded).toBe(false));
    expect(performance.now() - hiddenAt).toBeGreaterThanOrEqual(250);

    // Showing again mid-glide keeps it occluded (Full is back).
    act(() => hud.getState().toggleChatVisibility());
    await eventually(() => expect(api.browserOccluded).toBe(true));
    act(() => hud.getState().toggleChatVisibility());
    act(() => hud.getState().toggleChatVisibility());
    await settle();
    expect(hud.getState().form).toBe("full");
    await new Promise((r) => setTimeout(r, 320));
    expect(api.browserOccluded).toBe(true);

    // Reduced motion: nothing glides, so the pane comes back with the hide.
    const mm = vi.spyOn(window, "matchMedia").mockImplementation(
      (q: string) => ({ matches: q.includes("reduce"), media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, onchange: null, dispatchEvent: () => false }) as MediaQueryList,
    );
    act(() => hud.getState().toggleChatVisibility());
    await settle();
    expect(api.browserOccluded).toBe(false);
    mm.mockRestore();
  });

  it("remounts a browser pane whose view Main evicted, at the page it last showed", async () => {
    const { api, paneId } = await withBrowserPane();
    const mounts = () => api.calls.filter((c) => c.method === "browserMount");
    await act(async () => {
      await api.browserNavigate(paneId, { url: "https://example.com/next" });
    });
    // A renderer-driven teardown event does not remount.
    act(() => api.emitBrowserEvent({ type: "destroyed", paneId }));
    await settle();
    expect(mounts()).toHaveLength(1);
    // Main dropped every view (client reconnect): the pane mounts a fresh one.
    act(() => {
      api.browserViews.delete(paneId);
      api.emitBrowserEvent({ type: "destroyed", paneId, evicted: true });
    });
    await eventually(() => expect(mounts()).toHaveLength(2));
    expect(mounts()[1].args[0]).toBe(paneId);
    expect((mounts()[1].args[1] as { url?: string }).url).toBe("https://example.com/next");
    expect(api.browserViews.get(paneId)?.attached).toBe(true);
  });

  it("remounts a store component pane whose view Main evicted", async () => {
    const workspace = createWorkspaceStore();
    expect(workspace.getState().registry.registerStore(OPS_PULSE_CONTRACT_FIXTURE).ok).toBe(true);
    const listeners = new Set<(ev: ComponentEvent) => void>();
    const state = (paneId: string): ComponentPaneState => ({
      paneId,
      componentId: OPS_PULSE_CONTRACT_FIXTURE.id,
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
    });
    const componentMount = vi.fn(async (paneId: string) => ({ ok: true as const, value: state(paneId) }));
    const componentDestroy = vi.fn();
    const api = {
      componentMount,
      componentDestroy,
      componentSetBounds: vi.fn(),
      componentUpdateEnv: vi.fn(),
      componentUpdateConfig: vi.fn(),
      onComponentEvent: (cb: (ev: ComponentEvent) => void) => {
        listeners.add(cb);
        return () => void listeners.delete(cb);
      },
    } as unknown as AxeApi;
    const host = {
      paneId: "pane_c",
      windowId: "w",
      theme: "light",
      reducedMotion: false,
      focused: false,
      visible: true,
      hub: { subscribe: () => () => {}, touch: () => {} },
      setReadiness: () => {},
      setTitle: () => {},
      onResize: () => () => {},
      onVisibilityChange: () => () => {},
      openResource: () => {},
      getConfig: () => ({ configRev: 1, config: {}, bindings: {} }),
      onConfigChange: () => () => {},
      getState: () => undefined,
      setState: () => {},
    } as unknown as CanvasBoxHost;
    const pane = { paneId: "pane_c", componentId: OPS_PULSE_CONTRACT_FIXTURE.id, version: OPS_PULSE_CONTRACT_FIXTURE.version } as PaneInstance;
    render(
      <AxeContext.Provider value={api}>
        <WorkspaceContext.Provider value={workspace}>
          <GeneratedComponentPane pane={pane} host={host} />
        </WorkspaceContext.Provider>
      </AxeContext.Provider>,
    );
    await eventually(() => expect(componentMount).toHaveBeenCalledTimes(1));
    const emit = (ev: ComponentEvent) => act(() => listeners.forEach((cb) => cb(ev)));
    emit({ type: "destroyed", paneId: "pane_c" });
    await settle();
    expect(componentMount).toHaveBeenCalledTimes(1);
    emit({ type: "destroyed", paneId: "pane_c", evicted: true });
    await eventually(() => expect(componentMount).toHaveBeenCalledTimes(2));
  });
});
