/**
 * The manifests of the built-in widgets under the unified `canvas.widget.v1`
 * contract, made from the shared `WIDGETS` list; only how much room each
 * wants in a split is Desktop's own. Plus the `ops-pulse` generated-widget
 * contract fixture proving shared schema validation without shipping
 * generated execution before Phase 3.
 */
import {
  CANVAS_WIDGET_SCHEMA_VERSION,
  type WidgetId,
  type WidgetManifest,
  WidgetRegistry,
  WIDGETS,
  type WidgetSizing,
} from "@axe-os/client-core";

const OVERVIEW: WidgetSizing = { minWidth: 320, minHeight: 240, preferredRatio: 0.5 };

const SIZING: Record<WidgetId, WidgetSizing> = {
  "axe.doc": { minWidth: 280, minHeight: 200, preferredRatio: 0.62 },
  "axe.blob": { minWidth: 280, minHeight: 200, preferredRatio: 0.5 },
  "axe.task": { minWidth: 280, minHeight: 200, preferredRatio: 0.45 },
  "axe.service": { minWidth: 280, minHeight: 200, preferredRatio: 0.48 },
  "axe.routine": { minWidth: 280, minHeight: 200, preferredRatio: 0.45 },
  "axe.chat": { minWidth: 280, minHeight: 200, preferredRatio: 0.48 },
  "axe.browser": { minWidth: 320, minHeight: 200, preferredRatio: 0.55 },
  "axe.run": { minWidth: 280, minHeight: 200, preferredRatio: 0.5 },
  "axe.terminal": { minWidth: 320, minHeight: 200, preferredRatio: 0.5 },
  "axe.tasks": OVERVIEW,
  "axe.cost": OVERVIEW,
  "axe.runs": OVERVIEW,
  "axe.attention": OVERVIEW,
  "axe.services": OVERVIEW,
  "axe.fleet": OVERVIEW,
  "axe.goals": OVERVIEW,
  "axe.pulse": OVERVIEW,
};

export const BUNDLED_PRESETS: readonly WidgetManifest[] = WIDGETS.map((w) => ({
  schemaVersion: CANVAS_WIDGET_SCHEMA_VERSION,
  id: w.id,
  version: "1.0.0",
  source: "bundled",
  title: w.title,
  entry: { kind: "bundled", preset: w.id },
  sizing: SIZING[w.id],
  requestedCapabilities: w.views.map((view) => ({ view, access: "read" })),
  bindingsSchema: w.inputs,
  configSchema: w.settings,
  defaults: w.defaults,
}));

/** The manifest of the built-in widget `id`. */
export const bundledManifest = (id: WidgetId): WidgetManifest => BUNDLED_PRESETS.find((m) => m.id === id)!;

/**
 * Generated-widget contract fixture (schema validation proof only —
 * generated execution is intentionally not shipped in Phase 1).
 */
export const OPS_PULSE_CONTRACT_FIXTURE: WidgetManifest = {
  schemaVersion: CANVAS_WIDGET_SCHEMA_VERSION,
  id: "ops-pulse",
  version: "2.0.0",
  source: "store",
  title: "Ops Pulse",
  entry: {
    kind: "blob",
    ref: "blob:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
  },
  sizing: { minWidth: 360, minHeight: 260, preferredRatio: 0.58 },
  requestedCapabilities: [
    { view: "stats.cost", access: "read" },
    { view: "stats.history", access: "read" },
    { view: "tasks.list", access: "read" },
  ],
  configSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      since: { type: "string", enum: ["24h", "7d", "30d"] },
      breakdown: { type: "string", enum: ["model", "runtime"] },
      showEscalated: { type: "boolean" },
    },
  },
  bindingsSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      taskState: { type: "string", enum: ["escalated"] },
    },
  },
  defaults: { since: "7d", breakdown: "model", showEscalated: true },
};

export function createDefaultRegistry(): WidgetRegistry {
  const registry = new WidgetRegistry();
  for (const manifest of BUNDLED_PRESETS) {
    registry.registerBundled(manifest, manifest.id === "axe.browser" ? 3 : 1);
  }
  return registry;
}
