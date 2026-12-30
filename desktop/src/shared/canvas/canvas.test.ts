import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { ProfileStateStore } from "../../main/profile-state-store";
import { createHud } from "../../renderer/hud-store";
import { dispatchAppLink, parseAppLink } from "../../renderer/link-router";
import { createWorkspaceStore } from "../../renderer/workspace-store";
import { MockApi } from "../../test/mock-api";
import { CANVAS_WIDGET_SCHEMA_VERSION, isStoreManifestUpdate, storeManifestDocPath, validateManifest } from "@axe-os/client-core";
import { bundledManifest, createDefaultRegistry, OPS_PULSE_CONTRACT_FIXTURE } from "./presets";
import { collectPaneIds, computeMinCanvasSize, findDirectionalNeighbor } from "./split-tree";

describe("canvas.widget.v1 unified contract", () => {
  it("validates bundled axe.doc preset and store ops-pulse fixture under one schema", () => {
    const registry = createDefaultRegistry();
    expect(registry.get("axe.doc")?.manifest).toEqual(bundledManifest("axe.doc"));
    expect(registry.get("axe.doc")?.trustTier).toBe(1);
    expect(registry.get("axe.browser")?.manifest).toEqual(bundledManifest("axe.browser"));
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

describe("Tier-2 live dev: bundle SHA remount and store update detection", () => {
  const NEXT_REF = `blob:${"a".repeat(64)}`;

  it("stamps the pane's entryRef and remounts on a new bundle at the same semver", () => {
    const registry = createDefaultRegistry();
    expect(registry.registerStore(OPS_PULSE_CONTRACT_FIXTURE).ok).toBe(true);
    const created = registry.createInstance("p1", "ops-pulse", {}, {}, "doc:widgets/ops-pulse/manifest.json");
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const pane = created.value;
    expect(pane.entryRef).toBe(OPS_PULSE_CONTRACT_FIXTURE.entry.kind === "blob" ? OPS_PULSE_CONTRACT_FIXTURE.entry.ref : "");

    // Config-only tweak stays live.
    const live = registry.configureInstance(pane, { mode: "patch", config: { since: "7d" } });
    expect(live.ok && live.value.applied).toBe("live");

    // Same semver, new bundle: remount, and the new ref sticks.
    const sameVersion = registry.configureInstance(pane, { mode: "patch", version: pane.version, entryRef: NEXT_REF });
    expect(sameVersion.ok && sameVersion.value.applied).toBe("remount");
    expect(sameVersion.ok && sameVersion.value.instance.entryRef).toBe(NEXT_REF);
    if (!sameVersion.ok) return;

    // Reloading the same manifest again is live (nothing changed).
    const again = registry.configureInstance(sameVersion.value.instance, { mode: "patch", version: pane.version, entryRef: NEXT_REF });
    expect(again.ok && again.value.applied).toBe("live");

    // Bundled presets carry no entryRef.
    const doc = registry.createInstance("d1", "axe.doc", { path: "a.md" });
    expect(doc.ok && doc.value.entryRef).toBeUndefined();
  });

  it("parses doc manifest refs", () => {
    expect(storeManifestDocPath("doc:widgets/x/manifest.json")).toBe("widgets/x/manifest.json");
    expect(storeManifestDocPath(" doc: a.json ")).toBe("a.json");
    expect(storeManifestDocPath("doc:")).toBeNull();
    expect(storeManifestDocPath("blob:abc")).toBeNull();
    expect(storeManifestDocPath(undefined)).toBeNull();
  });

  it("flags an update only for a valid same-id store manifest with a new bundle or version", () => {
    const m = OPS_PULSE_CONTRACT_FIXTURE;
    const doc = (patch: Record<string, unknown>) => JSON.stringify({ ...m, ...patch });
    expect(isStoreManifestUpdate(m, JSON.stringify(m))).toBe(false);
    expect(isStoreManifestUpdate(m, doc({ entry: { kind: "blob", ref: NEXT_REF } }))).toBe(true);
    expect(isStoreManifestUpdate(m, doc({ version: "2.0.1" }))).toBe(true);
    // A different widget, a bundled claim, broken JSON or no doc: no pill.
    expect(isStoreManifestUpdate(m, doc({ id: "other", entry: { kind: "blob", ref: NEXT_REF } }))).toBe(false);
    expect(isStoreManifestUpdate(m, doc({ source: "bundled", entry: { kind: "blob", ref: NEXT_REF } }))).toBe(false);
    expect(isStoreManifestUpdate(m, "{not json")).toBe(false);
    expect(isStoreManifestUpdate(m, undefined)).toBe(false);
  });
});

describe("central link dispatch & BSP alternating split-tree UX", () => {
  it.each(["task", "bot"] as const)("opens a %s run by the click rule: preview, pane, new tab, or its Portal page", async (source) => {
    const api = new MockApi();
    const hud = createHud({ form: "side", chatId: 1 });
    const workspace = createWorkspaceStore();
    const ctx = { api, workspace, hud, serverHost: "axe.example.com" };
    const ref = `run:${source}/7`;
    const run = { widgetId: "axe.run", bindings: { source, runId: 7 } };
    expect(await dispatchAppLink(ref, ctx)).toEqual({ ok: true, action: "preview", kind: "run" });
    expect(hud.getState().preview).toEqual({ kind: "run", source, runId: 7, target: ref });
    expect(Object.keys(workspace.getState().panes)).toHaveLength(0);
    // "Open in pane" from the preview takes the same way.
    expect(await dispatchAppLink(ref, ctx, { pane: true })).toMatchObject({ ok: true, action: "pane", position: "fill" });
    expect(hud.getState().preview).toBeNull();
    expect(Object.values(workspace.getState().panes)).toMatchObject([run]);
    expect(await dispatchAppLink(ref, ctx, { newTab: true })).toMatchObject({ ok: true, action: "pane" });
    expect(workspace.getState().tabs).toHaveLength(2);
    expect(Object.values(workspace.getState().panes)).toMatchObject([run]);
    expect(await dispatchAppLink(ref, ctx, { explicitExternal: true })).toEqual({ ok: true, action: "portal", ref });
    for (const bad of ["run:7", "run:chat/7", `run:${source}/0`, `run:${source}/x`]) expect(await dispatchAppLink(bad, ctx), bad).toEqual({ ok: false, reason: "invalid_target" });
  });

  it("fills empty canvas, then alternates default splits (right -> bottom -> right -> bottom) while preserving explicit directions and target anchors", async () => {
    const api = new MockApi();
    const hud = createHud({ form: "full", chatId: 1 });
    const workspace = createWorkspaceStore();
    const ctx = { api, workspace, hud, serverHost: "axe.example.com" };

    // 1. Empty canvas -> fills canvas, and switches full-area chat -> side mode!
    const r1 = await dispatchAppLink("doc:guides/a.md", ctx, { pane: true });
    expect(r1).toMatchObject({ ok: true, action: "pane", position: "fill" });
    expect(hud.getState().form).toBe("side");
    if (!r1.ok || r1.action !== "pane") return;

    // 2. First split (single root pane, no parent) -> right (horizontal)
    const r2 = await dispatchAppLink("task:4101", ctx, { pane: true });
    expect(r2).toMatchObject({ ok: true, action: "pane", position: "right" });
    if (!r2.ok || r2.action !== "pane") return;

    // 3. Second split (parent split is horizontal) -> bottom (vertical)
    const r3 = await dispatchAppLink("doc:guides/b.md", ctx, { pane: true });
    expect(r3).toMatchObject({ ok: true, action: "pane", position: "bottom" });
    if (!r3.ok || r3.action !== "pane") return;

    // 4. Third split (parent split is vertical) -> right (horizontal)
    const r3b = await dispatchAppLink("doc:guides/b2.md", ctx, { pane: true });
    expect(r3b).toMatchObject({ ok: true, action: "pane", position: "right" });
    if (!r3b.ok || r3b.action !== "pane") return;

    // 5. Fourth split (parent split is horizontal) -> bottom (vertical) — Fibonacci/BSP spiral!
    const r3c = await dispatchAppLink("doc:guides/b3.md", ctx, { pane: true });
    expect(r3c).toMatchObject({ ok: true, action: "pane", position: "bottom" });
    if (!r3c.ok || r3c.action !== "pane") return;

    // Failed open (unsafe protocol + invalid ref) leaves layout unchanged
    const panesBefore = Object.keys(workspace.getState().panes).length;
    const badProto = await dispatchAppLink("javascript:alert(1)", ctx, { pane: true });
    expect(badProto).toEqual({ ok: false, reason: "unsafe_protocol" });
    const badRef = await dispatchAppLink("task:not-a-number", ctx, { pane: true });
    expect(badRef).toEqual({ ok: false, reason: "invalid_target" });
    expect(Object.keys(workspace.getState().panes)).toHaveLength(panesBefore);

    // Explicit manual splits (bottom, left, top) retain their exact chosen direction
    const manualBottom = workspace.getState().splitPaneManual({
      targetPaneId: r2.paneId,
      position: "bottom",
      widgetId: "axe.task",
      bindings: { taskId: 999 },
    });
    expect(manualBottom.ok).toBe(true);
    if (!manualBottom.ok) return;
    expect(findDirectionalNeighbor(workspace.getState().root, r2.paneId, "down")).toBe(manualBottom.value.pane.paneId);

    const manualLeft = workspace.getState().splitPaneManual({
      targetPaneId: r1.paneId,
      position: "left",
      widgetId: "axe.task",
      bindings: { taskId: 998 },
    });
    expect(manualLeft.ok).toBe(true);
    if (!manualLeft.ok) return;
    expect(findDirectionalNeighbor(workspace.getState().root, r1.paneId, "left")).toBe(manualLeft.value.pane.paneId);

    const manualTop = workspace.getState().splitPaneManual({
      targetPaneId: r3.paneId,
      position: "top",
      widgetId: "axe.task",
      bindings: { taskId: 997 },
    });
    expect(manualTop.ok).toBe(true);
    if (!manualTop.ok) return;
    expect(findDirectionalNeighbor(workspace.getState().root, r3.paneId, "up")).toBe(manualTop.value.pane.paneId);

    // Subsequent default opens alternate from their anchor's parent split direction:
    // manualTop split r3 vertically, so focused manualTop has a vertical parent -> splits right.
    const r4 = await dispatchAppLink(`blob:${"a".repeat(64)}`, ctx, { pane: true });
    expect(r4).toMatchObject({ ok: true, action: "pane", position: "right" });

    // Focused r4 now has a horizontal parent -> splits bottom.
    const r5 = await dispatchAppLink("https://axe.example.com/tasks/4102", ctx, { pane: true });
    expect(r5).toMatchObject({ ok: true, action: "pane", position: "bottom" });

    // Targeting r1 (whose parent is the horizontal manualLeft split) -> splits bottom of r1.
    const r6 = await dispatchAppLink("https://axe.example.com/d/guides/c.md", ctx, { pane: true, originPaneId: r1.paneId });
    expect(r6).toMatchObject({ ok: true, action: "pane", position: "bottom" });
    if (r6.ok && r6.action === "pane") {
      expect(findDirectionalNeighbor(workspace.getState().root, r1.paneId, "down")).toBe(r6.paneId);
    }
  });

  it("unzooms zoomed pane on link open, keeps #anchors internal, and supports Phase 2 browser hook", async () => {
    const api = new MockApi();
    const hud = createHud({ form: "side" });
    const workspace = createWorkspaceStore();
    const ctx = { api, workspace, hud };

    const p1 = await dispatchAppLink("doc:guides/a.md", ctx, { pane: true });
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
    const p2 = await dispatchAppLink("task:100", ctx, { pane: true, originPaneId: p1.paneId });
    expect(p2).toMatchObject({ ok: true, action: "pane", position: "right" });
    expect(workspace.getState().zoomedPaneId).toBeNull();

    // Default Phase 2 ordinary http(s) URL alternates to bottom (p2's parent split is horizontal).
    const browserPane = await dispatchAppLink("https://example.com/docs", ctx, { pane: true });
    expect(browserPane).toMatchObject({ ok: true, action: "pane", position: "bottom" });
    if (browserPane.ok && browserPane.action === "pane") {
      expect(workspace.getState().panes[browserPane.paneId]?.widgetId).toBe("axe.browser");
      expect(workspace.getState().panes[browserPane.paneId]?.bindings).toEqual({ url: "https://example.com/docs" });
    }

    // tunnel:<id> ref alternates back to right (browserPane's parent split is vertical).
    const tunnelPane = await dispatchAppLink("tunnel:7a2", ctx, { pane: true });
    expect(tunnelPane).toMatchObject({ ok: true, action: "pane", position: "right" });
    if (tunnelPane.ok && tunnelPane.action === "pane") {
      expect(workspace.getState().panes[tunnelPane.paneId]?.widgetId).toBe("axe.browser");
      expect(workspace.getState().panes[tunnelPane.paneId]?.bindings).toEqual({ tunnelId: "7a2" });
    }

    // Explicit external-open retains openExternal semantics without adding a pane.
    const countBeforeExt = Object.keys(workspace.getState().panes).length;
    const ext = await dispatchAppLink("https://example.com/external", ctx, { explicitExternal: true });
    expect(ext).toEqual({ ok: true, action: "external", url: "https://example.com/external" });
    expect(api.calls.some((c) => c.method === "openExternal" && c.args[0] === "https://example.com/external")).toBe(true);
    expect(Object.keys(workspace.getState().panes)).toHaveLength(countBeforeExt);

    // Custom browserResolver override still works when supplied.
    const browserResolver = vi.fn(() => true);
    const hooked = await dispatchAppLink("https://example.com/preview", { ...ctx, browserResolver }, { pane: true });
    expect(hooked).toEqual({ ok: true, action: "browser_hook", url: "https://example.com/preview" });
    expect(browserResolver).toHaveBeenCalledTimes(1);
  });

  it("computes directional neighbors, minimum narrow size, and persists/hydrates cleanly per profile", () => {
    const dir = mkdtempSync(join(tmpdir(), "axe-ws-test-"));
    try {
      const file = join(dir, "workspaces.json");
      const disk = new ProfileStateStore(file);
      const ws = createWorkspaceStore();
      const p1 = ws.getState().openAutoSplitPane({ widgetId: "axe.doc", bindings: { path: "a.md" } });
      const p2 = ws.getState().openAutoSplitPane({ widgetId: "axe.task", bindings: { taskId: 7 } });
      expect(p1.ok && p2.ok).toBe(true);
      if (!p1.ok || !p2.ok) return;

      expect(findDirectionalNeighbor(ws.getState().root, p1.value.pane.paneId, "right")).toBe(p2.value.pane.paneId);
      expect(findDirectionalNeighbor(ws.getState().root, p2.value.pane.paneId, "left")).toBe(p1.value.pane.paneId);
      const min = computeMinCanvasSize(ws.getState().root, ws.getState().panes, ws.getState().registry);
      expect(min.minWidth).toBeGreaterThanOrEqual(560);

      // Persist to disk and reload in a fresh ProfileStateStore & Zustand store.
      disk.set("profile-a", ws.getState().serialize());
      disk.flush();

      const reloadedDisk = new ProfileStateStore(file);
      const ws2 = createWorkspaceStore();
      ws2.getState().hydrate(reloadedDisk.get("profile-a"));
      expect(collectPaneIds(ws2.getState().root)).toEqual([p1.value.pane.paneId, p2.value.pane.paneId]);
      expect(ws2.getState().root).toEqual(ws.getState().root);
      expect(reloadedDisk.get("profile-b")).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("hydrates legacy persisted v2 workspaces containing autoSplitCount without resetting or rearranging existing vertical trees", () => {
    const legacyV2 = {
      version: 2,
      activeTabId: "tab_legacy",
      tabRail: { placement: "left", collapsed: false },
      tabs: [
        {
          id: "tab_legacy",
          title: "Saved Split",
          root: {
            type: "split",
            id: "split_v",
            direction: "vertical",
            ratio: 0.4,
            first: { type: "leaf", paneId: "pane_top" },
            second: { type: "leaf", paneId: "pane_bottom" },
          },
          panes: {
            pane_top: { paneId: "pane_top", widgetId: "axe.doc", version: "1.0.0", configRev: 1, bindings: { path: "a.md" }, config: {} },
            pane_bottom: { paneId: "pane_bottom", widgetId: "axe.task", version: "1.0.0", configRev: 1, bindings: { taskId: 12 }, config: {} },
          },
          focusedPaneId: "pane_bottom",
          lastActivePaneId: "pane_bottom",
          zoomedPaneId: null,
          autoSplitCount: 3,
        },
      ],
    };

    const ws = createWorkspaceStore();
    ws.getState().hydrate(legacyV2);
    // Existing vertical split tree is preserved verbatim (never rearranged or reset).
    expect(ws.getState().root).toEqual(legacyV2.tabs[0].root);
    expect(ws.getState().focusedPaneId).toBe("pane_bottom");
    // Serialized output drops obsolete autoSplitCount cleanly.
    expect("autoSplitCount" in ws.getState().serialize().tabs[0]).toBe(false);
    // Subsequent default open splits right of focused pane_bottom (not bottom).
    const next = ws.getState().openAutoSplitPane({ widgetId: "axe.doc", bindings: { path: "b.md" } });
    expect(next.ok).toBe(true);
    if (!next.ok) return;
    expect(next.value.position).toBe("right");
    expect(findDirectionalNeighbor(ws.getState().root, "pane_bottom", "right")).toBe(next.value.pane.paneId);
    expect(findDirectionalNeighbor(ws.getState().root, "pane_top", "down")).toBe("pane_bottom");
  });

  it("denies unsafe protocols in parseAppLink", () => {
    expect(parseAppLink("javascript:void(0)")).toEqual({ kind: "denied", reason: "unsafe_protocol" });
    expect(parseAppLink("data:text/html,<script>alert(1)</script>")).toEqual({ kind: "denied", reason: "unsafe_protocol" });
    expect(parseAppLink("file:///etc/passwd")).toEqual({ kind: "denied", reason: "unsafe_protocol" });
    expect(CANVAS_WIDGET_SCHEMA_VERSION).toBe("canvas.widget.v1");
  });

  it("routes active-server blob-host /b/<sha> links to axe.blob while leaving lookalikes external", () => {
    const sha = "a".repeat(64);
    expect(
      parseAppLink(
        `http://b.axe.example/b/${sha}/shot.png?exp=1&sig=2`,
        "axe.example",
        "http://axe.example",
      ),
    ).toEqual({
      kind: "preset",
      widgetId: "axe.blob",
      bindings: { sha256: sha, name: "shot.png" },
    });
    expect(
      parseAppLink(
        `https://b-u123.example.app/b/${sha}/shot.png`,
        "u123.example.app",
        "https://u123.example.app",
      ),
    ).toEqual({
      kind: "preset",
      widgetId: "axe.blob",
      bindings: { sha256: sha, name: "shot.png" },
    });
    // Non-blob paths on the blob host and lookalike/scheme-mismatched hosts stay external.
    expect(
      parseAppLink("http://b.axe.example/tasks/42", "axe.example", "http://axe.example"),
    ).toEqual({ kind: "external", url: "http://b.axe.example/tasks/42" });
    expect(
      parseAppLink(`https://b.axe.example/b/${sha}`, "axe.example", "http://axe.example"),
    ).toEqual({ kind: "external", url: `https://b.axe.example/b/${sha}` });
    expect(
      parseAppLink(`http://b.axe.example.evil.com/b/${sha}`, "axe.example", "http://axe.example"),
    ).toEqual({ kind: "external", url: `http://b.axe.example.evil.com/b/${sha}` });
  });
});
