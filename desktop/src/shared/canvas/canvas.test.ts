import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { WorkspaceStore } from "../../main/workspace-store";
import { createHud } from "../../renderer/hud-store";
import { dispatchAppLink, parseAppLink } from "../../renderer/link-router";
import { createWorkspaceStore } from "../../renderer/workspace-store";
import { MockApi } from "../../test/mock-api";
import { CANVAS_COMPONENT_SCHEMA_VERSION, validateManifest } from "./contract";
import { AXE_BROWSER_MANIFEST, AXE_DOC_MANIFEST, createDefaultRegistry, OPS_PULSE_CONTRACT_FIXTURE } from "./presets";
import { collectPaneIds, computeMinCanvasSize, findDirectionalNeighbor } from "./split-tree";

describe("canvas.component.v1 unified contract", () => {
  it("validates bundled axe.doc preset and store ops-pulse fixture under one schema", () => {
    const registry = createDefaultRegistry();
    expect(registry.get("axe.doc")?.manifest).toEqual(AXE_DOC_MANIFEST);
    expect(registry.get("axe.doc")?.trustTier).toBe(1);
    expect(registry.get("axe.browser")?.manifest).toEqual(AXE_BROWSER_MANIFEST);
    expect(registry.get("axe.browser")?.trustTier).toBe(3);

    // axe.browser validates oneOf bindings (url OR tunnelId, not both or neither).
    expect(registry.createInstance("b1", "axe.browser", { url: "https://example.com" }).ok).toBe(true);
    expect(registry.createInstance("b2", "axe.browser", { tunnelId: "7a2" }).ok).toBe(true);
    expect(registry.createInstance("b3", "axe.browser", {}).ok).toBe(false);
    expect(registry.createInstance("b4", "axe.browser", { url: "https://example.com", tunnelId: "7a2" }).ok).toBe(false);

    // Store manifest validates under the exact same schema and gets host-assigned Tier 2.
    const reg = registry.registerStore(OPS_PULSE_CONTRACT_FIXTURE);
    expect(reg.ok).toBe(true);
    if (reg.ok) {
      expect(reg.value.trustTier).toBe(2);
    }

    // Store manifests can never claim reserved axe.* IDs or entry.kind === "bundled".
    const hijackId = validateManifest({
      ...OPS_PULSE_CONTRACT_FIXTURE,
      id: "axe.doc",
    });
    expect(hijackId.ok).toBe(false);
    if (!hijackId.ok) expect(hijackId.error.code).toBe("rc_denied");

    const hijackEntry = validateManifest({
      ...OPS_PULSE_CONTRACT_FIXTURE,
      entry: { kind: "bundled", preset: "ops-pulse" },
    });
    expect(hijackEntry.ok).toBe(false);
    if (!hijackEntry.ok) expect(hijackEntry.error.code).toBe("rc_denied");
  });

  it("supports patch/replace, optimistic concurrency, and clean rollback on invalid config or conflict", () => {
    const registry = createDefaultRegistry();
    registry.registerStore(OPS_PULSE_CONTRACT_FIXTURE);

    const created = registry.createInstance("pane_1", "ops-pulse", { taskState: "escalated" }, { since: "7d" });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.value.configRev).toBe(1);
    expect(created.value.config).toEqual({ since: "7d", breakdown: "model", showEscalated: true });

    // Valid live patch increments configRev.
    const patched = registry.configureInstance(created.value, {
      mode: "patch",
      ifConfigRev: 1,
      config: { since: "30d" },
    });
    expect(patched.ok).toBe(true);
    if (!patched.ok) return;
    expect(patched.value.applied).toBe("live");
    expect(patched.value.instance.configRev).toBe(2);
    expect(patched.value.instance.config.since).toBe("30d");

    // Stale ifConfigRev returns 409 rc_conflict and leaves prior state untouched.
    const conflict = registry.configureInstance(patched.value.instance, {
      mode: "patch",
      ifConfigRev: 1,
      config: { since: "24h" },
    });
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) expect(conflict.error.code).toBe("rc_conflict");
    expect(patched.value.instance.config.since).toBe("30d");

    // Invalid enum or extra property returns 400 rc_invalid with field errors.
    const invalid = registry.configureInstance(patched.value.instance, {
      mode: "patch",
      ifConfigRev: 2,
      config: { since: "999d", unknownKey: true },
    });
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) {
      expect(invalid.error.code).toBe("rc_invalid");
      if (invalid.error.code === "rc_invalid") {
        expect(invalid.error.fields?.length).toBeGreaterThanOrEqual(2);
      }
    }
    expect(patched.value.instance.configRev).toBe(2);

    // Version bump reports remount.
    const remounted = registry.configureInstance(patched.value.instance, {
      mode: "patch",
      ifConfigRev: 2,
      version: "2.1.0",
    });
    expect(remounted.ok).toBe(true);
    if (remounted.ok) expect(remounted.value.applied).toBe("remount");
  });

  it("defaults axe.doc readingMode to false, patches live without remount, and rejects non-boolean values", () => {
    const registry = createDefaultRegistry();
    const docPane = registry.createInstance("doc_1", "axe.doc", { path: "guides/a.md" });
    expect(docPane.ok).toBe(true);
    if (!docPane.ok) return;
    expect(docPane.value.config).toEqual({ railTab: "info", tocOpen: true, readingMode: false, codeWrap: false });

    const entered = registry.configureInstance(docPane.value, {
      mode: "patch",
      config: { readingMode: true },
    });
    expect(entered.ok).toBe(true);
    if (!entered.ok) return;
    expect(entered.value.applied).toBe("live");
    expect(entered.value.instance.config).toEqual({ railTab: "info", tocOpen: true, readingMode: true, codeWrap: false });

    const invalid = registry.configureInstance(entered.value.instance, {
      mode: "patch",
      config: { readingMode: "yes" },
    });
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) expect(invalid.error.code).toBe("rc_invalid");
  });
});

describe("central link dispatch & alternating split-tree UX", () => {
  it("fills empty canvas, then alternates right -> bottom -> right -> bottom across >=5 opens", async () => {
    const api = new MockApi();
    const hud = createHud({ form: "full", chatId: 1 });
    const workspace = createWorkspaceStore();
    const ctx = { api, workspace, hud, serverHost: "axe.example.com" };

    // 1. Empty canvas -> fills canvas, and switches full-area chat -> side mode!
    const r1 = await dispatchAppLink("doc:guides/a.md", ctx);
    expect(r1).toMatchObject({ ok: true, action: "pane", position: "fill" });
    expect(hud.getState().form).toBe("side");
    expect(workspace.getState().autoSplitCount).toBe(0);

    // 2. First split -> right
    const r2 = await dispatchAppLink("task:4101", ctx);
    expect(r2).toMatchObject({ ok: true, action: "pane", position: "right" });
    expect(workspace.getState().autoSplitCount).toBe(1);

    // 3. Second split -> bottom (anchored to focused pane from r2)
    const r3 = await dispatchAppLink("doc:guides/b.md", ctx);
    expect(r3).toMatchObject({ ok: true, action: "pane", position: "bottom" });
    expect(workspace.getState().autoSplitCount).toBe(2);

    // 4. Failed open (unsafe protocol + invalid ref) does NOT advance sequence!
    const badProto = await dispatchAppLink("javascript:alert(1)", ctx);
    expect(badProto).toEqual({ ok: false, reason: "unsafe_protocol" });
    const badRef = await dispatchAppLink("task:not-a-number", ctx);
    expect(badRef).toEqual({ ok: false, reason: "invalid_target" });
    expect(workspace.getState().autoSplitCount).toBe(2);

    // 5. Manual split does NOT advance sequence!
    const manual = workspace.getState().splitPaneManual({
      position: "right",
      componentId: "axe.task",
      bindings: { taskId: 999 },
    });
    expect(manual.ok).toBe(true);
    expect(workspace.getState().autoSplitCount).toBe(2);

    // 6. Next auto split is still right (autoSplitCount === 2), then bottom (3), then right (4)
    const r4 = await dispatchAppLink(`blob:${"a".repeat(64)}`, ctx);
    expect(r4).toMatchObject({ ok: true, action: "pane", position: "right" });
    expect(workspace.getState().autoSplitCount).toBe(3);

    const r5 = await dispatchAppLink("https://axe.example.com/tasks/4102", ctx);
    expect(r5).toMatchObject({ ok: true, action: "pane", position: "bottom" });
    expect(workspace.getState().autoSplitCount).toBe(4);

    const r6 = await dispatchAppLink("https://axe.example.com/d/guides/c.md", ctx);
    expect(r6).toMatchObject({ ok: true, action: "pane", position: "right" });
    expect(workspace.getState().autoSplitCount).toBe(5);
  });

  it("unzooms zoomed pane on link open, keeps #anchors internal, and supports Phase 2 browser hook", async () => {
    const api = new MockApi();
    const hud = createHud({ form: "side" });
    const workspace = createWorkspaceStore();
    const ctx = { api, workspace, hud };

    const p1 = await dispatchAppLink("doc:guides/a.md", ctx);
    expect(p1.ok).toBe(true);
    if (!p1.ok || p1.action !== "pane") return;

    workspace.getState().toggleZoom(p1.paneId);
    expect(workspace.getState().zoomedPaneId).toBe(p1.paneId);

    // #anchor stays internal and does NOT unzoom or open a pane.
    const onAnchor = vi.fn();
    const anchorRes = await dispatchAppLink("#rollback", ctx, { onAnchor });
    expect(anchorRes).toEqual({ ok: true, action: "anchor", hash: "rollback" });
    expect(onAnchor).toHaveBeenCalledWith("rollback");
    expect(workspace.getState().zoomedPaneId).toBe(p1.paneId);

    // Opening a resource link restores split layout from zoom.
    const p2 = await dispatchAppLink("task:100", ctx, { originPaneId: p1.paneId });
    expect(p2).toMatchObject({ ok: true, action: "pane", position: "right" });
    expect(workspace.getState().zoomedPaneId).toBeNull();

    // Default Phase 2 ordinary http(s) URL opens an `axe.browser` canvas sibling and advances autoSplitCount.
    const countBefore = workspace.getState().autoSplitCount;
    const browserPane = await dispatchAppLink("https://example.com/docs", ctx);
    expect(browserPane).toMatchObject({ ok: true, action: "pane", position: "bottom" });
    expect(workspace.getState().autoSplitCount).toBe(countBefore + 1);
    if (browserPane.ok && browserPane.action === "pane") {
      expect(workspace.getState().panes[browserPane.paneId]?.componentId).toBe("axe.browser");
      expect(workspace.getState().panes[browserPane.paneId]?.bindings).toEqual({ url: "https://example.com/docs" });
    }

    // tunnel:<id> ref opens `axe.browser` bound to tunnelId.
    const tunnelPane = await dispatchAppLink("tunnel:7a2", ctx);
    expect(tunnelPane).toMatchObject({ ok: true, action: "pane", position: "right" });
    if (tunnelPane.ok && tunnelPane.action === "pane") {
      expect(workspace.getState().panes[tunnelPane.paneId]?.componentId).toBe("axe.browser");
      expect(workspace.getState().panes[tunnelPane.paneId]?.bindings).toEqual({ tunnelId: "7a2" });
    }

    // Explicit external-open retains openExternal semantics without advancing autoSplitCount.
    const countBeforeExt = workspace.getState().autoSplitCount;
    const ext = await dispatchAppLink("https://example.com/external", ctx, { explicitExternal: true });
    expect(ext).toEqual({ ok: true, action: "external", url: "https://example.com/external" });
    expect(api.calls.some((c) => c.method === "openExternal" && c.args[0] === "https://example.com/external")).toBe(true);
    expect(workspace.getState().autoSplitCount).toBe(countBeforeExt);

    // Custom browserResolver override still works when supplied.
    const browserResolver = vi.fn(() => true);
    const hooked = await dispatchAppLink("https://example.com/preview", { ...ctx, browserResolver });
    expect(hooked).toEqual({ ok: true, action: "browser_hook", url: "https://example.com/preview" });
    expect(browserResolver).toHaveBeenCalledTimes(1);
  });

  it("computes directional neighbors, minimum narrow size, and persists/hydrates cleanly per profile", () => {
    const dir = mkdtempSync(join(tmpdir(), "axe-ws-test-"));
    try {
      const file = join(dir, "workspaces.json");
      const disk = new WorkspaceStore(file);
      const ws = createWorkspaceStore();
      const p1 = ws.getState().openAutoSplitPane({ componentId: "axe.doc", bindings: { path: "a.md" } });
      const p2 = ws.getState().openAutoSplitPane({ componentId: "axe.task", bindings: { taskId: 7 } });
      expect(p1.ok && p2.ok).toBe(true);
      if (!p1.ok || !p2.ok) return;

      expect(findDirectionalNeighbor(ws.getState().root, p1.value.pane.paneId, "right")).toBe(p2.value.pane.paneId);
      expect(findDirectionalNeighbor(ws.getState().root, p2.value.pane.paneId, "left")).toBe(p1.value.pane.paneId);
      const min = computeMinCanvasSize(ws.getState().root, ws.getState().panes, ws.getState().registry);
      expect(min.minWidth).toBeGreaterThanOrEqual(560);

      // Persist to disk and reload in a fresh WorkspaceStore & Zustand store.
      disk.set("profile-a", ws.getState().serialize());
      disk.flush();

      const reloadedDisk = new WorkspaceStore(file);
      const ws2 = createWorkspaceStore();
      ws2.getState().hydrate(reloadedDisk.get("profile-a"));
      expect(collectPaneIds(ws2.getState().root)).toEqual([p1.value.pane.paneId, p2.value.pane.paneId]);
      expect(ws2.getState().autoSplitCount).toBe(1);
      expect(reloadedDisk.get("profile-b")).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("denies unsafe protocols in parseAppLink", () => {
    expect(parseAppLink("javascript:void(0)")).toEqual({ kind: "denied", reason: "unsafe_protocol" });
    expect(parseAppLink("data:text/html,<script>alert(1)</script>")).toEqual({ kind: "denied", reason: "unsafe_protocol" });
    expect(parseAppLink("file:///etc/passwd")).toEqual({ kind: "denied", reason: "unsafe_protocol" });
    expect(CANVAS_COMPONENT_SCHEMA_VERSION).toBe("canvas.component.v1");
  });
});
