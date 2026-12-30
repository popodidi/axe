/**
 * The renderer's side of remote control (rc-ui.ts): a validated change is
 * applied with the companion's own store actions, the side and width are
 * saved with the profile as Settings and the drag save them, and a read
 * answers only the paths it was asked for.
 */
import { describe, expect, it, vi } from "vitest";
import { BUNDLED_PRESETS, OPS_PULSE_CONTRACT_FIXTURE } from "../shared/canvas/presets";
import type { WidgetManifest } from "../shared/canvas/contract";
import type { ProfilePatch } from "../shared/profiles";
import { applyRc } from "./rc-ui";
import { createHud } from "./hud-store";
import { createWorkspaceStore } from "./workspace-store";

function setup(init: Parameters<typeof createHud>[0] = {}) {
  const store = createHud(init);
  const saved: [string, ProfilePatch][] = [];
  const api = {
    updateProfile: async (id: string, patch: ProfilePatch) => {
      saved.push([id, patch]);
      return { ok: true as const, value: null as never };
    },
  };
  return { store, saved, api };
}

describe("applyRc", () => {
  it("reads the companion's paths", async () => {
    const { store, api } = setup({ form: "full", side: "left", width: 400 });
    expect(await applyRc({ op: "read", paths: ["companion.form", "companion.width", "nope"] }, store, api, "p1")).toEqual({
      ok: true,
      value: { "companion.form": "full", "companion.width": 400 },
    });
  });

  it("moves the companion as the keys do: switching between full, side and hidden updates lastExpanded", async () => {
    const { store, api, saved } = setup({ form: "full" });
    expect(await applyRc({ op: "apply", patch: { "companion.form": "side" } }, store, api, "p1")).toEqual({ ok: true, value: { "companion.form": "side" } });
    expect(store.getState()).toMatchObject({ form: "side", lastExpanded: "side" });
    // Cmd+Shift+\ toggles to Full.
    store.getState().toggleFull();
    expect(store.getState()).toMatchObject({ form: "full", lastExpanded: "full" });
    store.getState().setCmdk(true);
    await applyRc({ op: "apply", patch: { "companion.form": "hidden" } }, store, api, "p1");
    expect(store.getState()).toMatchObject({ form: "hidden", lastExpanded: "full", cmdk: false });
    store.getState().setForm("side");
    await applyRc({ op: "apply", patch: { "companion.form": "hidden" } }, store, api, "p1");
    expect(store.getState()).toMatchObject({ form: "hidden", lastExpanded: "side", cmdk: false });
    // Opening from hidden returns to the last retained expanded mode (side).
    store.getState().open();
    expect(store.getState()).toMatchObject({ form: "side", lastExpanded: "side" });
    expect(saved).toEqual([]);
  });

  it("sums the window up: chat, panes in reading order, and what covers it, without a page's address or title", async () => {
    const { store, api } = setup({ form: "side", side: "left", width: 400 });
    const ws = createWorkspaceStore();
    const open = async (args: Record<string, unknown>) => {
      const r = await applyRc({ op: "act", name: "workspace.pane.open", args }, store, api, "p1", undefined, ws);
      return ((r as { value: unknown }).value as { paneId: string }).paneId;
    };
    const doc = await open({ widget: "axe.doc", bindings: { path: "notes/plan.md" } });
    const web = await open({ widget: "axe.browser", bindings: { url: "https://example.com/private?token=1" } });
    ws.getState().setPaneReadiness(doc, "ready");
    store.getState().setCmdk(true);
    const r = await applyRc({ op: "window" }, store, api, "p1", undefined, ws);
    expect(r).toMatchObject({
      ok: true,
      value: {
        chat: { form: "side", side: "left", width: 400, open: null, thread: null },
        canvas: {
          tabs: 1,
          panes: [
            { id: doc, widget: "axe.doc", shows: "notes/plan.md", state: "ready" },
            { id: web, widget: "axe.browser", shows: "https://example.com", state: "loading" },
          ],
        },
        over: "search",
      },
    });
    expect(JSON.stringify(r)).not.toContain("token");
  });

  it("waits for a pane until it is ready, its time is up or it is closed", async () => {
    const { store, api } = setup();
    const ws = createWorkspaceStore();
    const wait = (paneId: string, timeoutMs: number) => applyRc({ op: "wait_pane", paneId, timeoutMs }, store, api, "p1", undefined, ws);
    const opened = await applyRc({ op: "act", name: "workspace.pane.open", args: { widget: "axe.pulse" } }, store, api, "p1", undefined, ws);
    const { paneId } = (opened as { value: unknown }).value as { paneId: string };
    expect(await wait(paneId, 100)).toMatchObject({ ok: true, value: { paneId, state: "loading" } });
    const ready = wait(paneId, 5000);
    ws.getState().setPaneReadiness(paneId, "ready");
    expect(await ready).toEqual({ ok: true, value: { paneId, state: "ready" } });
    ws.getState().setPaneReadiness(paneId, "loading");
    const gone = wait(paneId, 5000);
    const began = Date.now();
    await applyRc({ op: "act", name: "workspace.pane.close", args: { paneId } }, store, api, "p1", undefined, ws);
    expect(await gone).toMatchObject({ ok: false, error: { code: "rc_not_ready" } });
    expect(Date.now() - began).toBeLessThan(2000);
    expect(await wait("nope", 100)).toMatchObject({ ok: false, error: { code: "rc_invalid" } });
  });

  it("workspace.pane.open shows a run by its bindings, and refuses one without its kind", async () => {
    const { store, api } = setup();
    const ws = createWorkspaceStore();
    const open = (bindings: Record<string, unknown>) => applyRc({ op: "act", name: "workspace.pane.open", args: { widget: "axe.run", bindings } }, store, api, "p1", undefined, ws);
    expect(await open({ source: "bot", runId: 7 })).toMatchObject({ ok: true });
    expect(Object.values(ws.getState().panes)).toMatchObject([{ widgetId: "axe.run", bindings: { source: "bot", runId: 7 } }]);
    for (const bad of [{ runId: 7 }, { source: "chat", runId: 7 }, { source: "bot", runId: 0 }, {}]) expect(await open(bad), JSON.stringify(bad)).toMatchObject({ ok: false });
    expect(Object.keys(ws.getState().panes)).toHaveLength(1);
  });

  it("workspace.pane.open accepts the axe.tasks and axe.cost overviews, with config and without bindings", async () => {
    const store = createHud({ form: "side" });
    const ws = createWorkspaceStore();
    const api = { updateProfile: vi.fn(async () => ({ ok: true as const, value: {} as never })) };
    const tasks = await applyRc(
      { op: "act", name: "workspace.pane.open", args: { widget: "axe.tasks", config: { filter: "escalated", sort: "id" } } },
      store,
      api,
      "p1",
      undefined,
      ws,
    );
    expect(tasks.ok).toBe(true);
    const cost = await applyRc(
      { op: "act", name: "workspace.pane.open", args: { widget: "axe.cost", config: { range: "30d", breakdown: "runtime" } } },
      store,
      api,
      "p1",
      undefined,
      ws,
    );
    expect(cost.ok).toBe(true);
    const panes = Object.values(ws.getState().panes);
    expect(panes.map((p) => [p.widgetId, p.config])).toEqual([
      ["axe.tasks", { filter: "escalated", sort: "id" }],
      ["axe.cost", { range: "30d", breakdown: "runtime" }],
    ]);
    // Config outside the manifest schema is refused.
    const bad = await applyRc(
      { op: "act", name: "workspace.pane.open", args: { widget: "axe.cost", config: { range: "1y" } } },
      store,
      api,
      "p1",
      undefined,
      ws,
    );
    expect(bad.ok).toBe(false);
  });

  it("workspace.pane.open accepts the axe.runs and axe.attention overviews with their config", async () => {
    const store = createHud({ form: "side" });
    const ws = createWorkspaceStore();
    const api = { updateProfile: vi.fn(async () => ({ ok: true as const, value: {} as never })) };
    const open = (widget: string, config: Record<string, unknown>) =>
      applyRc({ op: "act", name: "workspace.pane.open", args: { widget, config } }, store, api, "p1", undefined, ws);
    expect((await open("axe.runs", { filter: "failed", source: "task" })).ok).toBe(true);
    expect((await open("axe.attention", { since: "30d" })).ok).toBe(true);
    expect(Object.values(ws.getState().panes).map((p) => [p.widgetId, p.config])).toEqual([
      ["axe.runs", { filter: "failed", source: "task" }],
      ["axe.attention", { since: "30d" }],
    ]);
    expect((await open("axe.runs", { filter: "stuck" })).ok).toBe(false);
    expect((await open("axe.attention", { since: "1y" })).ok).toBe(false);
  });

  it("workspace.pane.open accepts the axe.services, axe.fleet and axe.goals overviews with their config", async () => {
    const store = createHud({ form: "side" });
    const ws = createWorkspaceStore();
    const api = { updateProfile: vi.fn(async () => ({ ok: true as const, value: {} as never })) };
    const open = (widget: string, config: Record<string, unknown>) =>
      applyRc({ op: "act", name: "workspace.pane.open", args: { widget, config } }, store, api, "p1", undefined, ws);
    expect((await open("axe.services", { filter: "failing", node: "node-a" })).ok).toBe(true);
    expect((await open("axe.fleet", {})).ok).toBe(true);
    expect((await open("axe.goals", { tab: "routines", filter: "all" })).ok).toBe(true);
    expect(Object.values(ws.getState().panes).map((p) => [p.widgetId, p.config])).toEqual([
      ["axe.services", { filter: "failing", node: "node-a" }],
      ["axe.fleet", {}],
      ["axe.goals", { tab: "routines", filter: "all" }],
    ]);
    expect((await open("axe.services", { filter: "broken" })).ok).toBe(false);
    expect((await open("axe.fleet", { range: "1h" })).ok).toBe(false);
    expect((await open("axe.goals", { tab: "okrs" })).ok).toBe(false);
  });

  it("workspace.pane.open accepts axe.pulse with its config, and the pane comes back after a restart", async () => {
    const store = createHud({ form: "side" });
    const ws = createWorkspaceStore();
    const api = { updateProfile: vi.fn(async () => ({ ok: true as const, value: {} as never })) };
    const open = (config: Record<string, unknown>) =>
      applyRc({ op: "act", name: "workspace.pane.open", args: { widget: "axe.pulse", config } }, store, api, "p1", undefined, ws);
    expect((await open({ bot: "cos", lens: "runs" })).ok).toBe(true);
    expect((await open({ lens: "nobody" })).ok).toBe(false);
    expect((await open({ range: "7d" })).ok).toBe(false);
    const restored = createWorkspaceStore();
    restored.getState().hydrate(JSON.parse(JSON.stringify(ws.getState().serialize())));
    expect(Object.values(restored.getState().panes).map((p) => [p.widgetId, p.config])).toEqual([["axe.pulse", { bot: "cos", lens: "runs" }]]);
  });

  it("saves the side and width with the active profile", async () => {
    const { store, api, saved } = setup();
    const r = await applyRc({ op: "apply", patch: { "companion.side": "left", "companion.width": 500 } }, store, api, "p1");
    expect(r).toEqual({ ok: true, value: { "companion.side": "left", "companion.width": 500 } });
    expect(store.getState()).toMatchObject({ side: "left", width: 500 });
    expect(saved).toEqual([["p1", { companionSide: "left", sideWidth: 500 }]]);
  });

  it("names the bundled widgets, with the bindings they need, for an unknown widget id", async () => {
    const { store, api } = setup();
    const ws = createWorkspaceStore();
    // A store widget opened earlier is not a bundled id.
    ws.getState().registry.registerStore(OPS_PULSE_CONTRACT_FIXTURE);
    const res = await applyRc({ op: "act", name: "workspace.pane.open", args: { widget: "fleet" } }, store, api, "p1", undefined, ws);
    expect(res).toMatchObject({ ok: false, error: { status: 400, code: "rc_invalid", message: "unknown widget fleet" } });
    const hint = (res as { error: { hint: string } }).error.hint;
    for (const { id } of BUNDLED_PRESETS) expect(hint).toMatch(new RegExp(`${id.replace(".", "\\.")}(,|;| \\()`));
    expect(hint).toContain("axe.doc (bindings: path)");
    expect(hint).toContain("axe.browser (bindings: url or tunnelId)");
    expect(hint).not.toContain("ops-pulse");
    // The IPC guard drops a longer hint's whole reply.
    expect(hint.length).toBeLessThanOrEqual(500);
  });

  it("refuses an action it does not know", async () => {
    const { store, api } = setup();
    expect(await applyRc({ op: "act", name: "x.y", args: {} }, store, api, "p1")).toMatchObject({ ok: false, error: { code: "rc_unknown" } });
  });

  it("supports unified workspace.pane.* controls, batch atomic rollback, URL redaction, and config conflicts", async () => {
    const { store, api } = setup();
    const ws = createWorkspaceStore();
    const apiWithManifest = {
      ...api,
      widgetLoadManifest: async (ref: string) =>
        ref === "doc:canvas/widgets/ops-pulse.json"
          ? { ok: true as const, value: OPS_PULSE_CONTRACT_FIXTURE }
          : { ok: false as const, status: 404, error: "not found" },
    };

    // Open a bundled doc preset and a store-hosted ops-pulse widget in one atomic batch with $0 back-ref
    const batch = await applyRc(
      {
        op: "act",
        name: "workspace.batch",
        args: {
          atomic: true,
          ops: [
            { op: "pane.open", widget: "axe.doc", bindings: { path: "guides/a.md" } },
            {
              op: "pane.open",
              widget: "ops-pulse",
              manifest: "doc:canvas/widgets/ops-pulse.json",
              targetPaneId: "$0",
              position: "right",
              ratio: 0.58,
              config: { since: "7d", breakdown: "model" },
            },
            {
              op: "pane.open",
              widget: "axe.browser",
              targetPaneId: "$1",
              position: "down",
              bindings: { url: "https://example.com/secret?token=abc#frag" },
            },
          ],
        },
      },
      store,
      apiWithManifest,
      "p1",
      undefined,
      ws,
    );
    expect(batch.ok).toBe(true);
    const { paneIds } = (batch as { ok: true; value: { paneIds: string[] } }).value;
    expect(paneIds).toHaveLength(3);
    const [docPaneId, opsPaneId, browserPaneId] = paneIds;

    // Browser URL query and fragment are redacted in workspace.layout and workspace.pane.inspect
    const layoutRead = await applyRc({ op: "read", paths: ["workspace.layout"] }, store, apiWithManifest, "p1", undefined, ws);
    expect(layoutRead.ok).toBe(true);
    const layout = (layoutRead as { ok: true; value: Record<string, { panes: Record<string, { bindings: { url?: string } }> }> }).value["workspace.layout"];
    expect(layout.panes[browserPaneId].bindings.url).toBe("https://example.com/secret");

    // Inspect ops-pulse pane
    const inspected = await applyRc({ op: "act", name: "workspace.pane.inspect", args: { paneId: opsPaneId } }, store, apiWithManifest, "p1", undefined, ws);
    expect(inspected.ok).toBe(true);
    expect((inspected as { ok: true; value: Record<string, unknown> }).value).toMatchObject({
      paneId: opsPaneId,
      widgetId: "ops-pulse",
      source: "store",
      trustTier: 2,
      configRev: 1,
      config: { since: "7d", breakdown: "model", showEscalated: true },
    });

    // Live-patch config with optimistic concurrency
    const patched = await applyRc(
      { op: "act", name: "workspace.pane.configure", args: { paneId: opsPaneId, mode: "patch", ifConfigRev: 1, config: { since: "30d" } } },
      store,
      apiWithManifest,
      "p1",
      undefined,
      ws,
    );
    expect(patched).toMatchObject({ ok: true, value: { paneId: opsPaneId, configRev: 2, applied: "live" } });

    // Stale ifConfigRev -> 409 rc_conflict
    const conflict = await applyRc(
      { op: "act", name: "workspace.pane.configure", args: { paneId: opsPaneId, mode: "patch", ifConfigRev: 1, config: { since: "24h" } } },
      store,
      apiWithManifest,
      "p1",
      undefined,
      ws,
    );
    expect(conflict).toMatchObject({ ok: false, error: { status: 409, code: "rc_conflict", rev: 2 } });

    // Invalid config rolls back cleanly and keeps configRev 2
    const invalidCfg = await applyRc(
      { op: "act", name: "workspace.pane.configure", args: { paneId: opsPaneId, mode: "patch", config: { since: "999y" } } },
      store,
      apiWithManifest,
      "p1",
      undefined,
      ws,
    );
    expect(invalidCfg).toMatchObject({ ok: false, error: { status: 400, code: "rc_invalid" } });
    expect(ws.getState().panes[opsPaneId].configRev).toBe(2);

    // Atomic batch rollback when second op fails
    const badBatch = await applyRc(
      {
        op: "act",
        name: "workspace.batch",
        args: {
          atomic: true,
          ops: [
            { op: "pane.close", paneId: docPaneId },
            { op: "pane.close", paneId: "pane_nonexistent" },
          ],
        },
      },
      store,
      apiWithManifest,
      "p1",
      undefined,
      ws,
    );
    expect(badBatch).toMatchObject({ ok: false, error: { status: 400, code: "rc_invalid" } });
    // docPaneId was NOT closed because batch rolled back atomically!
    expect(ws.getState().panes[docPaneId]).toBeDefined();

    // Forged bundled override rejected with 403 rc_denied
    const forged = await applyRc(
      { op: "act", name: "workspace.pane.open", args: { widget: "axe.doc", manifest: "doc:canvas/widgets/ops-pulse.json" } },
      store,
      apiWithManifest,
      "p1",
      undefined,
      ws,
    );
    expect(forged).toMatchObject({ ok: false, error: { status: 403, code: "rc_denied" } });
  });

  it("supports workspace tab lifecycle, four-edge rail placement/collapse, active-tab targeting, batch undo, and inactive-tab screenshot occlusion", async () => {
    const store = createHud({ form: "side" });
    const ws = createWorkspaceStore();
    const api = { updateProfile: vi.fn(async () => ({ ok: true as const, value: {} as never })) };

    // Open a doc in tab 1 (active tab default).
    const open1 = await applyRc(
      { op: "act", name: "workspace.pane.open", args: { widget: "axe.doc", bindings: { path: "docs/a.md" } } },
      store,
      api,
      "p1",
      undefined,
      ws,
    );
    expect(open1.ok).toBe(true);
    const tab1Id = ws.getState().activeTabId;
    const pane1Id = (open1 as { value: { paneId: string } }).value.paneId;

    // Create a second tab via RC, open a task in it, and verify tab identity in workspace.layout readback.
    const createRes = await applyRc(
      { op: "act", name: "workspace.tab.create", args: { title: "Sprint Board", activate: true } },
      store,
      api,
      "p1",
      undefined,
      ws,
    );
    expect(createRes.ok).toBe(true);
    const tab2Id = (createRes as { value: { tabId: string } }).value.tabId;
    expect(tab2Id).not.toBe(tab1Id);

    const open2 = await applyRc(
      { op: "act", name: "workspace.pane.open", args: { widget: "axe.task", bindings: { taskId: 42 } } },
      store,
      api,
      "p1",
      undefined,
      ws,
    );
    expect(open2.ok).toBe(true);
    const pane2Id = (open2 as { value: { paneId: string } }).value.paneId;

    // Set rail placement & collapse via RC `apply`.
    const setRail = await applyRc(
      { op: "apply", patch: { "workspace.tabRail.placement": "left", "workspace.tabRail.collapsed": true } },
      store,
      api,
      "p1",
      undefined,
      ws,
    );
    expect(setRail).toEqual({
      ok: true,
      value: { "workspace.tabRail.placement": "left", "workspace.tabRail.collapsed": true },
    });

    // Layout readback reflects both tabs, activeTabId, tabRail, and active tab's panes.
    const readRes = await applyRc(
      { op: "read", paths: ["workspace.layout", "workspace.tabRail.placement", "workspace.tabRail.collapsed"] },
      store,
      api,
      "p1",
      undefined,
      ws,
    );
    expect(readRes.ok).toBe(true);
    const layout = (readRes as { value: Record<string, unknown> }).value["workspace.layout"] as Record<string, unknown>;
    expect(layout.activeTabId).toBe(tab2Id);
    expect(layout.tabRail).toEqual({ placement: "left", collapsed: true });
    expect((layout.tabs as { tabId: string }[]).map((t) => t.tabId)).toEqual([tab1Id, tab2Id]);
    expect(layout.paneIds).toEqual([pane2Id]);

    // Scoped screenshot for pane in inactive tab returns 409 rc_occluded (respects tab boundaries).
    const prevDoc = globalThis.document;
    // Provide minimal document stub so measureScreenshotTarget reaches tab check in node env.
    Object.defineProperty(globalThis, "document", {
      configurable: true,
      value: { hidden: true, querySelector: () => null },
    });
    try {
      const occluded = await applyRc(
        { op: "screenshot_measure", target: `pane:${pane1Id}`, waitReady: false, timeoutMs: 500 },
        store,
        api,
        "p1",
        undefined,
        ws,
      );
      expect(occluded).toMatchObject({ ok: false, error: { status: 409, code: "rc_occluded" } });
    } finally {
      Object.defineProperty(globalThis, "document", { configurable: true, value: prevDoc });
    }

    // Batch tab.create + pane.open + tabRail.set returns single undoWorkspace that restores prior state cleanly.
    const batch = await applyRc(
      {
        op: "act",
        name: "workspace.batch",
        args: {
          atomic: true,
          ops: [
            { op: "tab.create", title: "Batch Tab", activate: true },
            { op: "pane.open", widget: "axe.doc", bindings: { path: "docs/b.md" } },
            { op: "tabRail.set", placement: "right", collapsed: false },
          ],
        },
      },
      store,
      api,
      "p1",
      undefined,
      ws,
    );
    expect(batch.ok).toBe(true);
    expect(ws.getState().tabs).toHaveLength(3);
    expect(ws.getState().tabRail).toEqual({ placement: "right", collapsed: false });

    const undoSnapshot = (batch as { undoWorkspace?: unknown }).undoWorkspace;
    expect(undoSnapshot).toBeDefined();
    const restored = await applyRc({ op: "restore_workspace", snapshot: undoSnapshot }, store, api, "p1", undefined, ws);
    expect(restored.ok).toBe(true);
    expect(ws.getState().tabs).toHaveLength(2);
    expect(ws.getState().activeTabId).toBe(tab2Id);
    expect(ws.getState().tabRail).toEqual({ placement: "left", collapsed: true });
    expect(ws.getState().tabs.find((t) => t.id === tab1Id)?.panes[pane1Id]).toBeDefined();

    // Rename & select & close tab via RC.
    const renamed = await applyRc(
      { op: "act", name: "workspace.tab.rename", args: { tabId: tab1Id, title: "Docs Hub" } },
      store,
      api,
      "p1",
      undefined,
      ws,
    );
    expect(renamed).toMatchObject({ ok: true, value: { tabId: tab1Id, title: "Docs Hub" } });

    const selected = await applyRc(
      { op: "act", name: "workspace.tab.select", args: { tabId: tab1Id } },
      store,
      api,
      "p1",
      undefined,
      ws,
    );
    expect(selected).toMatchObject({ ok: true, value: { activeTabId: tab1Id } });

    const closed = await applyRc(
      { op: "act", name: "workspace.tab.close", args: { tabId: tab2Id } },
      store,
      api,
      "p1",
      undefined,
      ws,
    );
    expect(closed).toMatchObject({ ok: true, value: { closedTabId: tab2Id, activeTabId: tab1Id } });
    expect(ws.getState().tabs).toHaveLength(1);
  });

  it("workspace.pane.open and workspace.batch default/auto opens split right consistently while preserving explicit positions and focus", async () => {
    const store = createHud({ form: "side" });
    const ws = createWorkspaceStore();
    const api = { updateProfile: vi.fn(async () => ({ ok: true as const, value: {} as never })) };

    // 1. Batch with 3 default (auto) pane.open ops: first fills empty canvas, next two split right.
    const batch = await applyRc(
      {
        op: "act",
        name: "workspace.batch",
        args: {
          atomic: true,
          ops: [
            { op: "pane.open", widget: "axe.doc", bindings: { path: "docs/a.md" } },
            { op: "pane.open", widget: "axe.task", bindings: { taskId: 10 }, targetPaneId: "$0" },
            { op: "pane.open", widget: "axe.browser", bindings: { url: "https://example.com/a" }, targetPaneId: "$1" },
          ],
        },
      },
      store,
      api,
      "p1",
      undefined,
      ws,
    );
    expect(batch.ok).toBe(true);
    const [p0, p1, p2] = (batch as { ok: true; value: { paneIds: string[] } }).value.paneIds;
    // Default focus=false when canvas already has panes: p0 remains focused after background opens.
    expect(ws.getState().focusedPaneId).toBe(p0);
    expect(ws.getState().root).toMatchObject({
      type: "split",
      direction: "horizontal",
      first: { type: "leaf", paneId: p0 },
      second: {
        type: "split",
        direction: "vertical",
        first: { type: "leaf", paneId: p1 },
        second: { type: "leaf", paneId: p2 },
      },
    });

    // 2. Explicit left/top/right positions via RC pane.open retain their exact direction.
    const explicitRight = await applyRc(
      { op: "act", name: "workspace.pane.open", args: { widget: "axe.task", bindings: { taskId: 11 }, targetPaneId: p1, position: "right" } },
      store,
      api,
      "p1",
      undefined,
      ws,
    );
    expect(explicitRight.ok).toBe(true);
    const pRight = (explicitRight as { ok: true; value: { paneId: string } }).value.paneId;
    expect(ws.getState().root).toMatchObject({
      type: "split",
      direction: "horizontal",
      first: { type: "leaf", paneId: p0 },
      second: {
        type: "split",
        direction: "vertical",
        first: {
          type: "split",
          direction: "horizontal",
          first: { type: "leaf", paneId: p1 },
          second: { type: "leaf", paneId: pRight },
        },
        second: { type: "leaf", paneId: p2 },
      },
    });
  });

  it("live dev: a same-semver bundle publish remounts, and inspect returns the sandbox diagnostics", async () => {
    const { store, api } = setup();
    const ws = createWorkspaceStore();
    const ref = "doc:widgets/ops-pulse/manifest.json";
    const firstRef = OPS_PULSE_CONTRACT_FIXTURE.entry.kind === "blob" ? OPS_PULSE_CONTRACT_FIXTURE.entry.ref : "";
    const nextRef = `blob:${"b".repeat(64)}`;
    let published = OPS_PULSE_CONTRACT_FIXTURE;
    const blocked = Array.from({ length: 3 }, (_, i) => ({ kind: "network" as const, detail: `https://x.example/${i}`, at: i }));
    let mounted = true;
    const liveApi = {
      ...api,
      widgetLoadManifest: async (r: string) =>
        r === ref ? { ok: true as const, value: published } : { ok: false as const, status: 404, error: "not found" },
      widgetInspect: async (paneId: string) => ({
        ok: true as const,
        value: mounted
          ? { status: "error" as const, error: `${paneId}: mount is not a function`, entryRef: nextRef, blockedEvents: blocked, activeSubscriptions: 0, dataPaused: null }
          : null,
      }),
    };

    const opened = await applyRc(
      { op: "act", name: "workspace.pane.open", args: { widget: "ops-pulse", manifest: ref } },
      store,
      liveApi,
      "p1",
      undefined,
      ws,
    );
    expect(opened.ok).toBe(true);
    const paneId = (opened as { ok: true; value: { paneId: string } }).value.paneId;
    expect(ws.getState().panes[paneId].entryRef).toBe(firstRef);

    // Republish at the same semver with a new bundle: configure reports a remount.
    published = { ...OPS_PULSE_CONTRACT_FIXTURE, entry: { kind: "blob", ref: nextRef } };
    const configured = await applyRc(
      { op: "act", name: "workspace.pane.configure", args: { paneId, manifest: ref } },
      store,
      liveApi,
      "p1",
      undefined,
      ws,
    );
    expect(configured).toMatchObject({ ok: true, value: { paneId, version: "2.0.0", entryRef: nextRef, applied: "remount" } });
    expect(ws.getState().panes[paneId].entryRef).toBe(nextRef);

    // The same manifest again changes nothing to remount.
    const unchanged = await applyRc(
      { op: "act", name: "workspace.pane.configure", args: { paneId, manifest: ref } },
      store,
      liveApi,
      "p1",
      undefined,
      ws,
    );
    expect(unchanged).toMatchObject({ ok: true, value: { applied: "live" } });

    const inspected = await applyRc({ op: "act", name: "workspace.pane.inspect", args: { paneId } }, store, liveApi, "p1", undefined, ws);
    expect(inspected).toMatchObject({
      ok: true,
      value: { paneId, source: "store", status: "error", error: `${paneId}: mount is not a function`, entryRef: nextRef, blockedEvents: blocked },
    });

    // No sandbox in Main (inactive tab, never mounted): unmounted with the pane's own bundle ref.
    mounted = false;
    const idle = await applyRc({ op: "act", name: "workspace.pane.inspect", args: { paneId } }, store, liveApi, "p1", undefined, ws);
    expect(idle).toMatchObject({ ok: true, value: { status: "unmounted", error: null, entryRef: nextRef, blockedEvents: [], dataPaused: null } });

    // A live sandbox whose data is paused says why.
    const pausedApi = {
      ...liveApi,
      widgetInspect: async () => ({
        ok: true as const,
        value: { status: "loading" as const, error: null, entryRef: nextRef, blockedEvents: [], activeSubscriptions: 1, dataPaused: "window_hidden" as const },
      }),
    };
    const waiting = await applyRc({ op: "act", name: "workspace.pane.inspect", args: { paneId } }, store, pausedApi, "p1", undefined, ws);
    expect(waiting).toMatchObject({ ok: true, value: { status: "loading", dataPaused: "window_hidden" } });

    // Bundled presets report no sandbox fields.
    const doc = await applyRc({ op: "act", name: "workspace.pane.open", args: { widget: "axe.doc", bindings: { path: "a.md" } } }, store, liveApi, "p1", undefined, ws);
    const docPaneId = (doc as { ok: true; value: { paneId: string } }).value.paneId;
    const docInspect = await applyRc({ op: "act", name: "workspace.pane.inspect", args: { paneId: docPaneId } }, store, liveApi, "p1", undefined, ws);
    expect((docInspect as { ok: true; value: Record<string, unknown> }).value).not.toHaveProperty("status");
  });

  describe("workspace.pane.configure version", () => {
    const ref = "doc:widgets/ops-pulse/manifest.json";
    const firstRef = OPS_PULSE_CONTRACT_FIXTURE.entry.kind === "blob" ? OPS_PULSE_CONTRACT_FIXTURE.entry.ref : "";
    const nextRef = `blob:${"c".repeat(64)}`;
    const next: WidgetManifest = { ...OPS_PULSE_CONTRACT_FIXTURE, version: "2.1.0", entry: { kind: "blob", ref: nextRef } };

    async function rig() {
      const { store, api } = setup();
      const ws = createWorkspaceStore();
      const inStore = { manifest: OPS_PULSE_CONTRACT_FIXTURE };
      const liveApi = {
        ...api,
        widgetLoadManifest: async (r: string) =>
          r === ref ? { ok: true as const, value: inStore.manifest } : { ok: false as const, status: 404, error: "not found" },
      };
      const act = (name: string, args: Record<string, unknown>) => applyRc({ op: "act", name, args }, store, liveApi, "p1", undefined, ws);
      const open = async (args: Record<string, unknown>) =>
        ((await act("workspace.pane.open", args)) as { ok: true; value: { paneId: string } }).value.paneId;
      const configure = (args: Record<string, unknown>) => act("workspace.pane.configure", args);
      const registered = () => ws.getState().registry.get("ops-pulse")?.manifest;
      const pane = (id: string) => ws.getState().tabs.flatMap((t) => Object.values(t.panes)).find((p) => p.paneId === id);
      return { act, open, configure, registered, pane, inStore };
    }

    it("mounts the store's manifest when it is the version asked for, in every pane of the widget", async () => {
      const { act, open, configure, registered, pane, inStore } = await rig();
      const other = await open({ widget: "ops-pulse", manifest: ref });
      await act("workspace.tab.create", {});
      const paneId = await open({ widget: "ops-pulse", manifest: ref });
      inStore.manifest = next;
      expect(await configure({ paneId, version: "2.1.0" })).toMatchObject({ ok: true, value: { version: "2.1.0", entryRef: nextRef, applied: "remount" } });
      expect(registered()).toMatchObject({ version: "2.1.0", entry: { ref: nextRef } });
      expect(pane(paneId)).toMatchObject({ version: "2.1.0", entryRef: nextRef });
      // One manifest is registered per widget, so the other pane runs the new bundle too.
      expect(pane(other)).toMatchObject({ version: "2.1.0", entryRef: nextRef, configRev: 1 });
      expect(await configure({ paneId, version: "2.1.0" })).toMatchObject({ ok: true, value: { applied: "live" } });
    });

    it("refuses a version the store does not have, names the one it has, and changes nothing", async () => {
      const { open, configure, registered, pane, inStore } = await rig();
      const paneId = await open({ widget: "ops-pulse", manifest: ref });
      const before = pane(paneId);
      inStore.manifest = next;
      const refused = await configure({ paneId, version: "2.2.0", config: { since: "30d" } });
      expect(refused).toMatchObject({ ok: false, error: { code: "rc_invalid", message: expect.stringContaining("2.1.0") } });
      expect(pane(paneId)).toEqual(before);
      expect(registered()).toMatchObject({ version: "2.0.0", entry: { ref: firstRef } });
    });

    it.each([
      ["a stale configRev", { ifConfigRev: 9 }, "rc_conflict"],
      ["an invalid config", { config: { since: "999y" } }, "rc_invalid"],
    ])("keeps the old manifest on %s", async (_name, args, code) => {
      const { open, configure, registered, pane, inStore } = await rig();
      const paneId = await open({ widget: "ops-pulse", manifest: ref });
      const before = pane(paneId);
      inStore.manifest = next;
      for (const how of [{ version: "2.1.0" }, { manifest: ref }]) {
        expect(await configure({ paneId, ...how, ...args })).toMatchObject({ ok: false, error: { code } });
        expect(pane(paneId)).toEqual(before);
        expect(registered()).toMatchObject({ version: "2.0.0", entry: { ref: firstRef } });
      }
    });

    it("refuses another version where there is no manifest to read: a bundled widget, or a store pane without a manifestRef", async () => {
      const { open, configure, pane } = await rig();
      await open({ widget: "ops-pulse", manifest: ref });
      for (const args of [{ widget: "axe.doc", bindings: { path: "a.md" } }, { widget: "ops-pulse" }]) {
        const paneId = await open(args);
        const before = pane(paneId)!;
        expect(await configure({ paneId, version: "9.9.9" })).toMatchObject({
          ok: false,
          error: { code: "rc_invalid", message: expect.stringContaining(before.version) },
        });
        expect(pane(paneId)).toEqual(before);
        expect(await configure({ paneId, version: before.version })).toMatchObject({ ok: true, value: { applied: "live" } });
      }
    });
  });
});
