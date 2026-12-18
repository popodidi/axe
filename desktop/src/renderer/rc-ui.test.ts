/**
 * The renderer's side of remote control (rc-ui.ts): a validated change is
 * applied with the companion's own store actions, the side and width are
 * saved with the profile as Settings and the drag save them, and a read
 * answers only the paths it was asked for.
 */
import { describe, expect, it } from "vitest";
import { OPS_PULSE_CONTRACT_FIXTURE } from "../shared/canvas/presets";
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

  it("moves the companion as the keys do: switching between full, side and pill updates lastExpanded", async () => {
    const { store, api, saved } = setup({ form: "full" });
    expect(await applyRc({ op: "apply", patch: { "companion.form": "side" } }, store, api, "p1")).toEqual({ ok: true, value: { "companion.form": "side" } });
    expect(store.getState()).toMatchObject({ form: "side", lastExpanded: "side" });
    // ⌘B now toggles to Full, as after a keyboard dock.
    store.getState().toggleDock();
    expect(store.getState()).toMatchObject({ form: "full", lastExpanded: "full" });
    store.getState().setCmdk(true);
    await applyRc({ op: "apply", patch: { "companion.form": "pill" } }, store, api, "p1");
    expect(store.getState()).toMatchObject({ form: "pill", lastExpanded: "full", cmdk: false });
    // Opening from pill returns to the last retained expanded mode (full).
    store.getState().open();
    expect(store.getState()).toMatchObject({ form: "full", lastExpanded: "full" });
    expect(saved).toEqual([]);
  });

  it("saves the side and width with the active profile", async () => {
    const { store, api, saved } = setup();
    const r = await applyRc({ op: "apply", patch: { "companion.side": "left", "companion.width": 500 } }, store, api, "p1");
    expect(r).toEqual({ ok: true, value: { "companion.side": "left", "companion.width": 500 } });
    expect(store.getState()).toMatchObject({ side: "left", width: 500 });
    expect(saved).toEqual([["p1", { companionSide: "left", sideWidth: 500 }]]);
  });

  it("opens search, and refuses an action it does not know", async () => {
    const { store, api } = setup();
    expect(await applyRc({ op: "act", name: "search.open", args: {} }, store, api, "p1")).toEqual({ ok: true, value: {} });
    expect(store.getState().cmdk).toBe(true);
    expect(await applyRc({ op: "act", name: "x.y", args: {} }, store, api, "p1")).toMatchObject({ ok: false, error: { code: "rc_unknown" } });
  });

  it("supports unified workspace.pane.* controls, batch atomic rollback, URL redaction, and config conflicts", async () => {
    const { store, api } = setup();
    const ws = createWorkspaceStore();
    const apiWithManifest = {
      ...api,
      componentLoadManifest: async (ref: string) =>
        ref === "doc:canvas/components/ops-pulse.json"
          ? { ok: true as const, value: OPS_PULSE_CONTRACT_FIXTURE }
          : { ok: false as const, status: 404, error: "not found" },
    };

    // Open a bundled doc preset and a store-hosted ops-pulse component in one atomic batch with $0 back-ref
    const batch = await applyRc(
      {
        op: "act",
        name: "workspace.batch",
        args: {
          atomic: true,
          ops: [
            { op: "pane.open", component: "axe.doc", bindings: { path: "guides/a.md" } },
            {
              op: "pane.open",
              component: "ops-pulse",
              manifest: "doc:canvas/components/ops-pulse.json",
              targetPaneId: "$0",
              position: "right",
              ratio: 0.58,
              config: { since: "7d", breakdown: "model" },
            },
            {
              op: "pane.open",
              component: "axe.browser",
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
      componentId: "ops-pulse",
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
      { op: "act", name: "workspace.pane.open", args: { component: "axe.doc", manifest: "doc:canvas/components/ops-pulse.json" } },
      store,
      apiWithManifest,
      "p1",
      undefined,
      ws,
    );
    expect(forged).toMatchObject({ ok: false, error: { status: 403, code: "rc_denied" } });
  });
});
