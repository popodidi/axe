// @vitest-environment jsdom
/**
 * Widgets as chat refs (task 4353): a `widget:<id>` (or a portal link to its
 * manifest) is a pill in chat and the composer. A click previews the live
 * widget in the Preview Modal, ⌘-click mounts it in a canvas pane and
 * ⌘⇧-click in a new canvas tab, the same rule as every chat primitive.
 */
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DocBody } from "../shared/api-types";
import type { WidgetManifest } from "../shared/canvas/contract";
import { OPS_PULSE_CONTRACT_FIXTURE } from "../shared/canvas/presets";
import { storeWidgetManifestPath } from "../shared/canvas/store-widgets";
import { isValidMentionRef } from "../shared/draft";
import type { AxeApi } from "../shared/ipc";
import { normalizeRef, portalPath } from "../shared/refs";
import { FakeMic, MockApi } from "../test/mock-api";
import { eventually } from "../test/render";
import { App } from "./app";
import { createHud } from "./hud-store";
import { dispatchAppLink, parseAppLink } from "./link-router";
import { createWorkspaceStore } from "./workspace-store";

if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

const ID = "ops-pulse";
const REF = `widget:${ID}`;
const MANIFEST: WidgetManifest = { ...OPS_PULSE_CONTRACT_FIXTURE, id: ID, title: "Ops Pulse", version: "2.1.0" };

function docOf(path: string, content: unknown): DocBody {
  return { path, version: "c1", kind: "file", content: JSON.stringify(content), updated_at: "2026-12-22T08:00:00Z" };
}

/** A MockApi whose store holds the widget, resolves its ref and loads its manifest like Main. */
function widgetApi() {
  const api = new MockApi();
  api.docs.set(storeWidgetManifestPath(ID), docOf(storeWidgetManifestPath(ID), MANIFEST));
  api.refs.set(REF, { ref: REF, kind: "widget", id: ID, found: true, title: "Ops Pulse", version: "2.1.0", path: storeWidgetManifestPath(ID) });
  const load = vi.fn(async (ref: string) => {
    const doc = api.docs.get(ref.replace(/^doc:/, ""));
    if (!doc?.content) return { ok: false as const, status: 404, error: "doc not found" };
    return { ok: true as const, value: JSON.parse(doc.content) as WidgetManifest };
  });
  Object.assign(api, { widgetLoadManifest: load });
  return { api, load };
}

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
});

describe("widget ref words and links", () => {
  it("parse, normalize and link like the server", () => {
    expect(normalizeRef("widget:ops-pulse.")).toBe(REF);
    expect(portalPath(REF)).toBe("/d/widgets/ops-pulse/manifest.json");
    expect(portalPath("widget:axe.chat")).toBeNull();
    expect(parseAppLink(REF)).toEqual({ kind: "widget", id: ID });
    expect(parseAppLink("widget:axe.chat")).toEqual({ kind: "denied", reason: "invalid_target" });
    expect(parseAppLink("widget:axe.terminal")).toEqual({ kind: "denied", reason: "invalid_target" });
    expect(parseAppLink("widget:Ops")).toEqual({ kind: "denied", reason: "invalid_target" });
    // A pasted portal link to the manifest names the widget; a pinned version stays the doc.
    expect(parseAppLink("http://axe.hlab/d/widgets/ops-pulse/manifest.json", "axe.hlab")).toEqual({ kind: "widget", id: ID });
    expect(parseAppLink("/d/widgets/ops-pulse/manifest.json?version=abc", "axe.hlab")).toMatchObject({ kind: "preset", widgetId: "axe.doc" });
    expect(isValidMentionRef("widget", ID)).toBe(true);
    expect(isValidMentionRef("widget", "axe.tasks")).toBe(false);
  });

  it("dispatches preview, pane, new tab and the Portal", async () => {
    const { api, load } = widgetApi();
    const workspace = createWorkspaceStore();
    const hud = createHud({ form: "side" });
    const ctx = { api: api as unknown as AxeApi, workspace, hud };

    expect(await dispatchAppLink(REF, ctx)).toEqual({ ok: true, action: "preview", kind: "widget" });
    expect(hud.getState().preview).toEqual({ kind: "widget", widgetId: ID, target: REF });
    expect(Object.keys(workspace.getState().panes)).toHaveLength(0);

    expect(await dispatchAppLink(REF, ctx, { pane: true })).toMatchObject({ ok: true, action: "pane" });
    expect(Object.values(workspace.getState().panes)[0]).toMatchObject({ widgetId: ID, manifestRef: `doc:${storeWidgetManifestPath(ID)}` });
    expect(await dispatchAppLink(REF, ctx, { newTab: true })).toMatchObject({ ok: true, action: "pane" });
    expect(workspace.getState().tabs).toHaveLength(2);
    expect(load).toHaveBeenCalledTimes(2);

    expect(await dispatchAppLink(REF, ctx, { explicitExternal: true })).toEqual({ ok: true, action: "portal", ref: REF });
    expect(api.calls.filter((c) => c.method === "openPortal").map((c) => c.args[0])).toEqual([REF]);
  });
});

describe("widget pill in chat", () => {
  function mount() {
    const { api, load } = widgetApi();
    api.messages.set(1, []);
    api.say(1, "bot:cos", "Pinned widget:ops-pulse for you.", { refs: [REF] });
    const hud = createHud();
    const workspace = createWorkspaceStore();
    const user = userEvent.setup({ delay: null });
    render(<App api={api} hud={hud} workspace={workspace} recorder={new FakeMic()} />);
    return { api, load, hud, workspace, user };
  }
  const pill = () => screen.findByRole("button", { name: "widget:ops-pulse Ops Pulse, v2.1.0" });

  it("click previews the live widget; ⌘-click opens a pane; ⌘⇧-click a new tab", async () => {
    const { hud, workspace, user, load } = mount();

    // Click: the Preview Modal mounts the widget itself, nothing in the canvas.
    await user.click(await pill());
    await eventually(() => expect(hud.getState().preview).toEqual({ kind: "widget", widgetId: ID, target: REF }));
    const modal = await screen.findByTestId("preview-modal");
    expect(modal.getAttribute("data-kind")).toBe("widget");
    await eventually(() => expect(within(modal).getByTestId(/^generated-widget-fallback-preview_widget_/)).toBeTruthy());
    expect(within(modal).getByRole("heading").textContent).toBe("Ops Pulse");
    expect(Object.keys(workspace.getState().panes)).toHaveLength(0);
    fireEvent.click(within(modal).getByTestId("preview-close"));
    await eventually(() => expect(screen.queryByTestId("preview-modal")).toBeNull());

    // ⌘-click: a canvas pane in the current tab.
    await user.keyboard("{Meta>}");
    await user.click(await pill());
    await user.keyboard("{/Meta}");
    await eventually(() => expect(Object.values(workspace.getState().panes).map((p) => p.widgetId)).toEqual([ID]));
    expect(workspace.getState().tabs).toHaveLength(1);
    expect(hud.getState().preview).toBeNull();

    // ⌘⇧-click: a new canvas tab holding the widget.
    await user.keyboard("{Meta>}{Shift>}");
    await user.click(await pill());
    await user.keyboard("{/Shift}{/Meta}");
    await eventually(() => expect(workspace.getState().tabs).toHaveLength(2));
    const active = workspace.getState();
    expect(Object.values(active.panes).map((p) => p.widgetId)).toEqual([ID]);
    expect(load).toHaveBeenCalledTimes(3);
  });

  it("shows an unknown widget as missing and keeps a failed preview calm", async () => {
    const { api, hud } = mount();
    api.refs.set("widget:gone", { ref: "widget:gone", kind: "widget", id: "gone", found: false, error: "widget gone not found" });
    api.say(1, "bot:cos", "Old widget:gone here.", { refs: ["widget:gone"] });
    const missing = await screen.findByRole("button", { name: "widget:gone, Not found" });
    expect(missing.getAttribute("aria-disabled")).toBe("true");
    act(() => hud.getState().setPreview({ kind: "widget", widgetId: "gone", target: "widget:gone" }));
    const status = await screen.findByTestId("preview-widget-status");
    await eventually(() => expect(status.textContent).toContain("doc not found"));
  });
});

describe("widget pill in the composer", () => {
  const composer = () => document.querySelector<HTMLElement>('[data-pane="primary"] [data-composer="primary"]')!;

  it("@widget: lists store widgets, inserts a pill and sends the ref", async () => {
    const { api } = widgetApi();
    const hud = createHud();
    const user = userEvent.setup({ delay: null });
    render(<App api={api} hud={hud} workspace={createWorkspaceStore()} recorder={new FakeMic()} />);
    await eventually(() => expect(composer()).toBeTruthy());
    await user.click(composer());
    await user.type(composer(), "see @widget:pul");
    await eventually(() => {
      const opts = document.querySelectorAll('[data-mention-picker="true"] [role="option"]');
      expect([...opts].map((o) => o.getAttribute("data-mention-option"))).toEqual([REF]);
    });
    await user.keyboard("{Enter}");
    await eventually(() => expect(composer().querySelector(`[data-mention-ref="${REF}"]`)).toBeTruthy());

    // Click on the pill previews the widget, like a chat pill.
    await user.click(composer().querySelector<HTMLElement>(`[data-mention-ref="${REF}"]`)!);
    await eventually(() => expect(hud.getState().preview).toMatchObject({ kind: "widget", widgetId: ID }));
    act(() => hud.getState().setPreview(null));
    await eventually(() => expect(composer().contains(document.activeElement)).toBe(true));

    await user.keyboard("{Enter}");
    const sent = () => api.calls.filter((c) => c.method === "sendMessage").map((c) => c.args[0] as { text: string; refs?: string[] });
    await eventually(() => expect(sent()).toHaveLength(1));
    expect(sent()[0].text).toContain(REF);
    expect(sent()[0].refs).toEqual([REF]);
  });
});
